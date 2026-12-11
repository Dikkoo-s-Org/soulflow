import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { setInterval } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  startCodexCommandAttempt,
  type CodexAttemptEvent,
  type CodexTokenUsage,
} from "../../src/execution/codex/attempt.mts";

const fixture = fileURLToPath(new URL("../fixtures/codex/app-server.mjs", import.meta.url));

async function workspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "souflow-approval-"));
  t.after(() => rm(directory, { recursive: true }));
  return directory;
}

function run(
  t: TestContext,
  directory: string,
  scenario: string | readonly [executable: string, ...args: string[]],
  notify?: (event: CodexAttemptEvent) => void,
  model?: string,
  onTokenUsage?: (usage: CodexTokenUsage) => void,
) {
  const events: CodexAttemptEvent[] = [];
  const updates = new EventEmitter();
  const attempt = startCodexCommandAttempt({
    workspace: directory,
    prompt: "验证本地命令审批",
    command: typeof scenario === "string"
      ? [process.execPath, fixture, scenario, ...(model ? [model] : [])]
      : scenario,
    ...(model ? { model } : {}),
    ...(onTokenUsage ? { onTokenUsage } : {}),
    onEvent(event) {
      events.push(event);
      updates.emit("update");
      notify?.(event);
    },
  });
  t.after(attempt.close);
  async function waitFor<K extends CodexAttemptEvent["kind"]>(kind: K) {
    let ended = false;
    for (;;) {
      const current = events.find(
        (event): event is Extract<CodexAttemptEvent, { kind: K }> => event.kind === kind,
      );
      if (current) return current;
      if (ended) assert.fail(`Attempt ended before ${kind}`);
      ended = await Promise.race([
        once(updates, "update", { signal: t.signal }).then(() => false),
        attempt.finished.then(() => true),
      ]);
    }
  }
  return { attempt, events, waitFor };
}

test("routes two simultaneous requests with identical protocol IDs in reverse order", { timeout: 5_000 }, async t => {
  const root = await workspace(t);
  const firstDirectory = join(root, "ticket-a");
  const secondDirectory = join(root, "ticket-b");
  await Promise.all([mkdir(firstDirectory), mkdir(secondDirectory)]);
  const a = run(t, firstDirectory, "accept");
  const b = run(t, secondDirectory, "decline");
  const [first, second] = await Promise.all([
    a.waitFor("approval-requested"),
    b.waitFor("approval-requested"),
  ]);
  assert.notEqual(first.approval.id, second.approval.id);
  assert.equal(a.attempt.answer(second.approval.id, "accept"), false);
  assert.equal(b.attempt.answer(second.approval.id, "decline"), true);
  assert.equal(b.attempt.answer(second.approval.id, "accept"), false);
  assert.equal(await b.attempt.finished, "completed");
  assert.equal(a.attempt.answer(first.approval.id, "accept"), true);
  assert.equal(await a.attempt.finished, "completed");
  for (const { events } of [a, b]) {
    assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-submitted", "approval-cleared"]);
  }
});

test("requests the configured execution model before routing an approval", { timeout: 5000 }, async t => {
  const { attempt, waitFor } = run(t, await workspace(t), "accept", undefined, "fixture-executor");
  const { approval } = await waitFor("approval-requested");
  assert.equal(attempt.answer(approval.id, "accept"), true);
  assert.equal(await attempt.finished, "completed");
});

test("expires a request when Codex clears it before a decision", { timeout: 5_000 }, async t => {
  const { attempt, waitFor } = run(t, await workspace(t), "expired");
  const { approval } = await waitFor("approval-requested");
  await waitFor("approval-expired");
  assert.equal(attempt.answer(approval.id, "accept"), false);
});

test("AC-2 / AC-3 reports a transport failure and requires reconciliation after an answer", { timeout: 5_000 }, async t => {
  const diagnostics = captureDiagnostics(t);
  const { attempt, events, waitFor } = run(t, await workspace(t), "lost-after-answer");
  const { approval } = await waitFor("approval-requested");
  assert.equal(attempt.answer(approval.id, "accept"), true);
  assert.equal(await attempt.finished, "needs-reconciliation");
  assert.equal(attempt.answer(approval.id, "accept"), false);
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-submitted", "approval-uncertain"]);
  assert.deepEqual(diagnostics, [disconnectWarning("transport-failure")]);
});

test("expires pending approvals when a connection closes and rejects them on the next attempt", { timeout: 5_000 }, async t => {
  const directory = await workspace(t);
  const old = run(t, directory, "accept");
  const { approval } = await old.waitFor("approval-requested");
  old.attempt.close();
  assert.equal(await old.attempt.finished, "needs-reconciliation");
  assert.equal(old.events.at(-1)?.kind, "approval-expired");
  const next = run(t, directory, "accept");
  const current = await next.waitFor("approval-requested");
  assert.equal(next.attempt.answer(approval.id, "accept"), false);
  assert.equal(next.attempt.answer(current.approval.id, "accept"), true);
  assert.equal(await next.attempt.finished, "completed");
});

test("rejects unsupported requests before exposing an approval", { timeout: 5_000 }, async t => {
  const cases = [
    "foreign-thread", "early-foreign-turn", "network", "terminal-input",
    "additional-permissions", "outside-workspace", "unknown-type", "accept-only",
  ];
  for (const scenario of cases) {
    const { attempt, events } = run(t, await workspace(t), scenario);
    assert.equal(await attempt.finished, "completed", scenario);
    assert.deepEqual(events, [], scenario);
  }
});

test("exposes cancel separately and rejects a decline the server does not offer", { timeout: 5_000 }, async t => {
  const { attempt, waitFor } = run(t, await workspace(t), "cancel");
  const { approval } = await waitFor("approval-requested");
  assert.deepEqual(approval.availableDecisions, ["accept", "cancel"]);
  assert.equal(attempt.answer(approval.id, "decline"), false);
  assert.equal(attempt.answer(approval.id, "cancel"), true);
  assert.equal(await attempt.finished, "interrupted");
});

test("keeps the original choices for servers that omit available decisions", { timeout: 5_000 }, async t => {
  const { attempt, waitFor } = run(t, await workspace(t), "legacy");
  const { approval } = await waitFor("approval-requested");
  assert.deepEqual(approval.availableDecisions, ["accept", "decline"]);
  assert.equal(attempt.answer(approval.id, "cancel"), false);
  assert.equal(attempt.answer(approval.id, "decline"), true);
  assert.equal(await attempt.finished, "completed");
});

test("checks an early approval against the eventual turn/start response", { timeout: 5_000 }, async t => {
  const { attempt, waitFor } = run(t, await workspace(t), "early-current-turn");
  const { approval } = await waitFor("approval-requested");
  assert.equal(attempt.answer(approval.id, "accept"), true);
  assert.equal(await attempt.finished, "completed");
});

test("ignores foreign notifications and preserves a string request ID", { timeout: 5_000 }, async t => {
  const { attempt, events, waitFor } = run(t, await workspace(t), "foreign-notifications");
  const { approval } = await waitFor("approval-requested");
  assert.equal(attempt.answer(approval.id, "accept"), true);
  assert.equal(await attempt.finished, "completed");
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-submitted", "approval-cleared"]);
});

test("closes the connection on conflicting reuse of a pending request ID", { timeout: 5_000 }, async t => {
  const { attempt, events, waitFor } = run(t, await workspace(t), "conflicting-id");
  const { approval } = await waitFor("approval-requested");
  assert.equal(await attempt.finished, "needs-reconciliation");
  assert.equal(attempt.answer(approval.id, "accept"), false);
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-expired"]);
});

test("AC-1 / AC-3 reports one invalid response for a malformed handshake", { timeout: 5_000 }, async t => {
  const diagnostics = captureDiagnostics(t);
  const { attempt, events } = run(t, await workspace(t), "malformed");
  assert.equal(await attempt.finished, "failed");
  assert.deepEqual(events, []);
  assert.deepEqual(diagnostics, [disconnectWarning("invalid-response")]);
});

const firstTokenUsage: CodexTokenUsage = {
  inputTokens: 12, cachedInputTokens: 4, outputTokens: 8, reasoningOutputTokens: 3, totalTokens: 20,
};
const latestTokenUsage: CodexTokenUsage = {
  inputTokens: 30, cachedInputTokens: 8, outputTokens: 12, reasoningOutputTokens: 5, totalTokens: 42,
};

for (const { scenario, expected, outcome = "completed" } of [
  { scenario: "token-usage-single", expected: [firstTokenUsage] },
  { scenario: "token-usage-updates", expected: [latestTokenUsage] },
  { scenario: "token-usage-invalid", expected: [] },
  { scenario: "token-usage-none", expected: [] },
  { scenario: "token-usage-failed", expected: [latestTokenUsage], outcome: "failed" },
  { scenario: "token-usage-unknown-terminal", expected: [], outcome: "needs-reconciliation" },
]) {
  test(`reports only the final valid token usage at turn completion (${scenario})`, { timeout: 5_000 }, async t => {
    const received: CodexTokenUsage[] = [];
    const { attempt, waitFor } = run(t, await workspace(t), scenario, undefined, undefined, usage => {
      received.push(usage);
    });
    const { approval } = await waitFor("approval-requested");
    assert.deepEqual(received, []);
    assert.equal(attempt.answer(approval.id, "accept"), true);
    assert.equal(await attempt.finished, outcome);
    assert.deepEqual(received, expected);
  });
}

test("preserves the turn outcome when the token usage consumer throws", { timeout: 5_000 }, async t => {
  const received: CodexTokenUsage[] = [];
  const { attempt, events, waitFor } = run(t, await workspace(t), "token-usage-single", undefined, undefined, usage => {
    received.push(usage);
    throw new Error("synthetic token usage failure");
  });
  const { approval } = await waitFor("approval-requested");
  assert.equal(attempt.answer(approval.id, "accept"), true);
  assert.equal(await attempt.finished, "completed");
  assert.deepEqual(received, [firstTokenUsage]);
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-submitted", "approval-cleared"]);
});

test("AC-2 / AC-3 reports one internal failure when the approval consumer throws", { timeout: 5_000 }, async t => {
  const diagnostics = captureDiagnostics(t);
  const { attempt, events } = run(t, await workspace(t), "accept", () => { throw new Error("synthetic consumer failure"); });
  assert.equal(await attempt.finished, "needs-reconciliation");
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-expired"]);
  assert.deepEqual(diagnostics, [disconnectWarning("internal-failure")]);
});

function captureDiagnostics(t: TestContext, onWrite?: () => void) {
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (line: string | Uint8Array) => {
    lines.push(String(line));
    onWrite?.();
    return true;
  });
  return lines;
}

function disconnectWarning(reason: string) {
  return `{"event":"codex.app_server.disconnected","reason":"${reason}"}\n`;
}

const controlledServer = String.raw`
  const { closeSync, existsSync, writeFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const [scenario, pidFile, approvalReceived] = process.argv.slice(1);
  const threadId = "fixture-thread";
  const turnId = "fixture-turn";
  const input = createInterface({ input: process.stdin });

  function send(message) {
    process.stdout.write(JSON.stringify(message) + "\n");
  }

  input.on("line", line => {
    const { id, method } = JSON.parse(line);
    if (method === "initialize") {
      if (pidFile) writeFileSync(pidFile, String(process.pid));
      if (scenario !== "silent-handshake") send({ id, result: {} });
      return;
    }
    if (method === "thread/start") {
      send({ id, result: { thread: { id: threadId }, model: "fixture-executor" } });
      return;
    }
    if (method !== "turn/start") return;
    if (scenario === "drop-before-turn-reply") process.exit(0);

    send({ id, result: { turn: { id: turnId } } });
    send({
      id: 1, method: "item/commandExecution/requestApproval",
      params: { threadId, turnId, itemId: "fixture-command", command: "echo fixture", cwd: process.cwd() },
    });
    // 客户端确认收到审批后才关闭输出，定时器让进程在输入关闭后仍保持存活。
    let stdoutClosed = false;
    setInterval(() => {
      if (stdoutClosed || !existsSync(approvalReceived)) return;
      closeSync(1);
      stdoutClosed = true;
    }, 10);
  });
`;

async function waitUntil(t: TestContext, condition: () => boolean) {
  if (condition()) return;
  for await (const check of setInterval(10, condition, { signal: t.signal })) {
    if (check()) return;
  }
}

function fixturePid(path: string) {
  const pid = Number(readFileSync(path, "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  return pid;
}

function signalFixture(pid: number, signal: 0 | "SIGKILL") {
  try {
    return process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

test("AC-1 / AC-3 reports one startup timeout while the handshake is silent", { timeout: 5_000 }, async t => {
  const directory = await workspace(t);
  const pidFile = join(directory, "server.pid");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // 测试计时器自身的实验性告警可能异步输出，等下一次事件循环再采集尝试的告警。
  await new Promise<void>(resolve => setImmediate(() => resolve()));
  const diagnostics = captureDiagnostics(t);
  const { attempt } = run(t, directory, [process.execPath, "-e", controlledServer, "silent-handshake", pidFile]);
  await waitUntil(t, () => existsSync(pidFile) && readFileSync(pidFile, "utf8").length > 0);
  assert.equal(signalFixture(fixturePid(pidFile), 0), true);
  t.mock.timers.tick(2 ** 31);
  assert.equal(await attempt.finished, "failed");
  assert.deepEqual(diagnostics, [disconnectWarning("startup-timeout")]);
});

test("AC-2 / AC-3 reports one transport failure before the turn reply even after repeated close", { timeout: 5_000 }, async t => {
  const diagnostics = captureDiagnostics(t);
  const { attempt, events } = run(t, await workspace(t), [
    process.execPath, "-e", controlledServer, "drop-before-turn-reply",
  ], undefined, "fixture-executor");
  assert.equal(await attempt.finished, "needs-reconciliation");
  attempt.close();
  attempt.close();
  assert.deepEqual(events, []);
  assert.deepEqual(diagnostics, [disconnectWarning("transport-failure")]);
});

test("AC-3 keeps protocol completion and explicit closes silent", { timeout: 5_000 }, async t => {
  const diagnostics = captureDiagnostics(t);
  const directory = await workspace(t);
  const completed = run(t, directory, "accept");
  const { approval } = await completed.waitFor("approval-requested");
  assert.equal(completed.attempt.answer(approval.id, "accept"), true);
  assert.equal(await completed.attempt.finished, "completed");

  const beforeTurn = run(t, directory, [process.execPath, "-e", controlledServer, "silent-handshake"]);
  beforeTurn.attempt.close();
  assert.equal(await beforeTurn.attempt.finished, "failed");

  const afterTurn = run(t, directory, "accept");
  await afterTurn.waitFor("approval-requested");
  afterTurn.attempt.close();
  assert.equal(await afterTurn.attempt.finished, "needs-reconciliation");
  assert.deepEqual(diagnostics, []);
});

test("AC-3 terminates the child and expires approval when writing the disconnect warning throws", { timeout: 5_000 }, async t => {
  const directory = await workspace(t);
  const pidFile = join(directory, "server.pid");
  const approvalReceived = join(directory, "approval-received");
  const diagnostics = captureDiagnostics(t, () => { throw new Error("synthetic diagnostic write failure"); });
  const { attempt, events, waitFor } = run(t, directory, [
    process.execPath, "-e", controlledServer, "close-output-with-approval", pidFile, approvalReceived,
  ], undefined, "fixture-executor");
  const { approval } = await waitFor("approval-requested");
  const pid = fixturePid(pidFile);
  let exited = false;
  t.after(() => {
    if (!exited) signalFixture(pid, "SIGKILL");
  });
  assert.equal(signalFixture(pid, 0), true);
  await writeFile(approvalReceived, "");
  await waitUntil(t, () => !signalFixture(pid, 0));
  exited = true;
  assert.deepEqual(diagnostics, [disconnectWarning("transport-failure")]);
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-expired"]);
  assert.equal(attempt.answer(approval.id, "accept"), false);
  assert.equal(await attempt.finished, "needs-reconciliation");
});
