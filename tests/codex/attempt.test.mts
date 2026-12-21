import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Console } from "node:console";
import { once, EventEmitter } from "node:events";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  startCodexCommandAttempt,
  startCodexQuestionAttempt,
  startCodexReadOnlyTask,
  startCodexWorkspaceTask,
  startPublicLookup,
  type CodexAttemptEvent,
  type CodexTokenUsage,
} from "../../src/execution/codex/attempt.mts";

const fixture = fileURLToPath(new URL("../fixtures/codex/app-server.mjs", import.meta.url));

async function workspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "souflow-approval-"));
  t.after(() => rm(directory, { recursive: true }));
  return directory;
}

function captureWarnings(t: TestContext, afterWrite?: () => void) {
  let text = "";
  const stderr = new Writable({
    write(chunk: Buffer, _encoding, done) {
      text += chunk.toString("utf8");
      done();
    },
  });
  const logger = new Console({ stdout: stderr, stderr });
  t.mock.method(console, "warn", (message: string) => {
    logger.warn(message);
    afterWrite?.();
  });
  return () => {
    const lines = text.split("\n");
    assert.equal(lines.pop(), "");
    return lines.map(line => JSON.parse(line));
  };
}

function disconnectWarning(reason: string) {
  return { event: "codex.app_server.disconnected", reason };
}

const scriptedModel = "fixture-executor";
const probeHost = "127.0.0.1";

test("[#616 AC-1、AC-2] 拆单仅允许当前轮读取指定路径，拒绝伪造、命令和重放", async t => {
  const calls: string[] = [];
  const command = scriptedServer(`
    if (method === "config/read") send({ id, result: { config: {} } });
    if (method === "thread/start") {
      if (params.sandbox !== "read-only" || params.config.features.shell_tool !== false ||
          params.dynamicTools?.length !== 1 || params.dynamicTools[0].name !== "read_source") process.exit(1);
    }
    if (method === "turn/start") {
      send({ id, result: { turn: { id: "t" } } });
      const call = (id, extra) => send({ id, method: "item/tool/call", params: { threadId: "fixture-thread",
        turnId: "t", tool: "read_source", callId: "id"+id, arguments: { path: "src/a.mts" }, ...extra } });
      call(30, { turnId: "wrong" });
      call(31, { arguments: { path: "src/a.mts", revision: "HEAD" } });
      call(32, { tool: "workspace_shell", arguments: { command: "x" } });
      call(35, { arguments: { path: "in-flight" } });
      call(36, { arguments: { path: "queued" } });
      for (const requestId of [36, 35]) send({ method: "serverRequest/resolved", params: { threadId: "fixture-thread", requestId } });
      call(33, {});
      call(34, { callId: "id33" });
    }
    if (id === 35 || id === 36) process.exit(1);
    if (id === 33 && JSON.parse(line).result?.contentItems?.[0]?.text === "frozen")
      send({ method: "turn/completed", params: { threadId: "fixture-thread", turn: { id: "t", status: "completed" } } });
  `);
  const attempt = startCodexQuestionAttempt({ workspace: await workspace(t), command, prompt: "拆单", model: scriptedModel,
    onEvent() {}, issueUsage: { stage: "drafting", flowId: "trial" },
    readDraftSource: async (path, signal) => { if (path === "in-flight") await delay(50, null, { signal }); calls.push(path); return "frozen"; } });
  t.after(attempt.close);
  assert.equal(await attempt.finished, "completed");
  assert.deepEqual(calls, ["src/a.mts"]);
});

test("[AC-1][AC-2] [Issue #604] 只在已确认的当前轮响应容器命令，重复调用不重放", async t => {
  const calls: string[] = [];
  const command = scriptedServer(`
    if (method === "config/read") send({ id, result: { config: {} } });
    if (method === "thread/start") {
      if (params.sandbox !== "read-only" || params.config.features.shell_tool ||
          params.dynamicTools?.length !== 1 || params.dynamicTools[0].name !== "workspace_shell") process.exit(1);
    }
    if (method === "turn/start") {
      const params = { threadId: "fixture-thread", turnId: "t", callId: "first",
        tool: "workspace_shell", arguments: { command: "test first" } };
      send({ id, result: { turn: { id: "t" } } });
      const call = (id, params) => send({ id, method: "item/tool/call", params });
      call(30, { ...params, turnId: "other" });
      call(31, params);
      call(32, params);
    }
    if (id === 31 && JSON.parse(line).result?.contentItems?.[0]?.text === "failed test") {
      send({ id: 33, method: "item/tool/call", params: { threadId: "fixture-thread", turnId: "t",
        callId: "second", tool: "workspace_shell", arguments: { command: "fix" } } });
    }
    if (id === 33) send({ method: "turn/completed", params: { threadId: "fixture-thread", turn: { id: "t", status: "completed" } } });
  `);
  const attempt = startCodexWorkspaceTask({ workspace: await workspace(t), command, prompt: "修复", model: scriptedModel,
    onEvent() {}, untrustedContext: "work" }, async value => {
    calls.push(value);
    return value === "fix" ? "passed" : "failed test";
  });
  t.after(attempt.close);
  assert.equal(await attempt.finished, "completed");
  assert.deepEqual(calls, ["test first", "fix"]);
});

test("[AC-2] [Issue #604] 终态早于命令回执则取消执行并等清理，不把中断误报为完成", async t => {
  const command = scriptedServer(`
    if (method === "config/read") send({ id, result: { config: {} } });
    if (method === "turn/start") {
      send({ id, result: { turn: { id: "t" } } });
      for (const call of ["first", "second"]) {
        send({ id: call, method: "item/tool/call", params: { threadId: "fixture-thread", turnId: "t",
          callId: call, tool: "workspace_shell", arguments: { command: call } } });
      }
    }
  `);
  const calls: string[] = [];
  let notify!: () => void;
  const started = new Promise<void>(resolve => { notify = resolve; });
  const attempt = startCodexWorkspaceTask({ workspace: await workspace(t), command, prompt: "停止", model: scriptedModel,
    onEvent() {} }, async (value, signal) => {
    calls.push(value);
    notify();
    await once(signal, "abort");
    await delay(1);
    calls.push("cleaned");
    throw Error("中断");
  });
  t.after(attempt.close);
  await started;
  attempt.close();
  assert.equal(await attempt.finished, "needs-reconciliation");
  assert.deepEqual(calls, ["first", "cleaned"]);
});

function scriptedServer(onMessage: string, ...args: string[]) {
  return [process.execPath, "--input-type=module", "--eval", `
    import { connect } from "node:net";
    import { createInterface } from "node:readline";
    const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      ${onMessage}
      if (method === "initialize") send({ id, result: {} });
      if (method === "thread/start") {
        send({ id, result: { thread: { id: "fixture-thread" }, model: ${JSON.stringify(scriptedModel)} } });
      }
    }
  `, ...args] as const;
}

async function startScriptedAttempt(t: TestContext, command: ReturnType<typeof scriptedServer>) {
  const attempt = startCodexCommandAttempt({
    workspace: await workspace(t), prompt: "验证 App Server 收尾", model: scriptedModel, command, onEvent() {},
  });
  t.after(attempt.close);
  return attempt;
}

async function openProbeControl(t: TestContext) {
  const listener = createServer();
  t.after(() => { listener.close(); });
  listener.listen(0, probeHost);
  await once(listener, "listening", { signal: t.signal });
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const connection: Promise<Socket> = once(listener, "connection", { signal: t.signal }).then(([socket]) => {
    t.after(() => { socket.destroy(); });
    return socket;
  });
  return { port: address.port, connection };
}

function gatedHandshake(port: number) {
  return scriptedServer(`
    if (method === "initialize") {
      const control = connect(Number(process.argv[1]), ${JSON.stringify(probeHost)});
      control.once("connect", () => control.write(process.pid + "\\n"));
      control.once("data", () => process.stdout.write("not JSON\\n"));
      continue;
    }
  `, String(port));
}

function run(
  t: TestContext,
  directory: string,
  scenario: string,
  notify?: (event: CodexAttemptEvent) => void,
  model?: string,
  onTokenUsage?: (usage: CodexTokenUsage) => void,
) {
  const events: CodexAttemptEvent[] = [];
  const updates = new EventEmitter();
  const attempt = startCodexCommandAttempt({
    workspace: directory,
    prompt: "验证本地命令审批",
    command: [process.execPath, fixture, scenario, ...(model ? [model] : [])],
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

test("[AC-1/4] 只有隔离的公开会话可搜索，只采纳同一轮工具实际提供的地址", async t => {
  const command = scriptedServer(`
    if (method === "config/read") send({ id, result: { config: { mcp_servers: { local: {} } } } });
    if (method === "configRequirements/read") send({ id, result: { requirements: null } });
    if (method === "thread/start") {
      globalThis.thread = params;
      send({ id, result: { thread: { id: "public" }, model: params.model || "fixture" } });
      continue;
    }
    if (method === "turn/start") {
      send({ id, result: { turn: { id: "turn" } } });
      const item = (item, threadId = "public", turnId = "turn") =>
        send({ method: "item/completed", params: { threadId, turnId, item } });
      const search = path => ({ type: "webSearch", results: [
        { type: "text_result", url: "https://example.org/" + path }, { type: "text_result", url: "http://example.org/" },
        { type: "text_result", url: "https://example.org/?query=ignored" },
      ] });
      item(search("wrong"), "other");
      item(search("old"), "public", "old");
      item(search("accepted#part"));
      item({ type: "agentMessage", text: JSON.stringify({ thread: globalThis.thread, turn: params }) });
      send({ method: "turn/completed", params: { threadId: "public", turn: { id: "turn", status: "completed" } } });
    }
  `);
  const lookup = startPublicLookup("公开问题", () => {}, command);
  t.after(lookup.close);
  assert.equal(await lookup.finished, "completed");
  const { thread, turn } = JSON.parse(lookup.output() ?? "");
  assert.notEqual(thread.cwd, process.cwd());
  assert.equal(thread.sandbox, "read-only");
  assert.equal(thread.approvalPolicy, "never");
  assert.deepEqual(thread.environments, []);
  assert.equal(thread.config.web_search, "live");
  assert.equal(thread.config.project_doc_max_bytes, 0);
  assert.equal(thread.config.mcp_servers.local.enabled, false);
  for (const tool of ["shell_tool", "apps", "plugins", "hooks", "memories", "multi_agent"]) {
    assert.equal(thread.config.features[tool], false);
  }
  assert.equal(turn.additionalContext, undefined);
  assert.match(turn.input[0].text, /公开问题/u);
  assert.deepEqual([...lookup.hits.keys()], ["https://example.org/accepted"]);
});

test("[AC-4] 禁搜、受管域名或机构策略不可确认时均不启动公开会话", async () => {
  for (const [config, rules] of [
    [{ web_search: "disabled" }, null], [{ tools: { web_search: { allowed_domains: ["github.com"] } } }, null],
    [{}, { network: { allowedDomains: ["github.com"] } }], [{}, { allowedWebSearchModes: ["cached"] }], [{}, undefined],
  ]) {
    const command = scriptedServer(`
      if (method === "config/read") send({ id, result: { config: ${JSON.stringify(config)} } });
      if (method === "configRequirements/read") send({ id, result: { requirements: ${JSON.stringify(rules)} } });
      if (method === "turn/start") {
        send({ id, result: { turn: { id: "unexpected" } } });
        send({ method: "turn/completed", params: { threadId: "fixture-thread", turn: { id: "unexpected", status: "completed" } } });
      }
    `);
    assert.equal(await startPublicLookup("公开问题", () => {}, command).finished, "failed");
  }
});

const researchTurnServer = scriptedServer(`
  if (method === "config/read") send({ id, result: { config: {} } });
  if (method === "thread/start") globalThis.threadConfig = params.config;
  if (method === "turn/start") {
    send({ id, result: { turn: { id: "fixture-turn" } } });
    send({ method: "item/completed", params: {
      threadId: "fixture-thread", turnId: "fixture-turn",
      item: { type: "agentMessage", text: JSON.stringify({ context: params.additionalContext, config: globalThis.threadConfig,
        schema: params.outputSchema, prompt: params.input[0].text }) },
    } });
    send({ method: "turn/completed", params: {
      threadId: "fixture-thread", turn: { id: "fixture-turn", status: "completed" },
    } });
  }
`);

for (const available of [true, false]) {
  test(`[AC-2] [Issue #533] 实际规划请求按补充交接决定资料与回执字段 (${available ? "交接" : "回退"})`, { timeout: 5_000 }, async t => {
    const base = JSON.stringify({ kind: "frozen-planning-sources", files: { "src/base.mts": "base" } });
    const supplement = JSON.stringify({ kind: "authorized-planning-sources", files: { "src/public.mts": "public" } });
    const attempt = startCodexQuestionAttempt({
      workspace: await workspace(t), prompt: "生成开发计划", model: scriptedModel, command: researchTurnServer,
      untrustedContext: base, outputSchema: { type: "object", required: ["开发计划"], properties: { 开发计划: { type: "string" } } },
      onEvent() {}, lateContextPurpose: "planning",
      async lateUntrustedContext(original, signal, send) {
        assert.equal(original, base);
        assert.equal(signal.aborted, false);
        if (!available) throw Error("可选资料读取失败");
        assert.equal(send(supplement), true);
        assert.equal(send(supplement), false);
      },
    });
    t.after(attempt.close);
    assert.equal(await attempt.finished, "completed");
    const { context, config, schema, prompt } = JSON.parse(attempt.output() ?? "null") as {
      context: Record<string, { value: string; kind: string }>; config: { web_search: string };
      schema: { required: string[] }; prompt: string;
    };
    assert.equal(config.web_search, "disabled");
    assert.ok(Object.values(context).every(part => part.kind === "untrusted"));
    assert.equal(Object.values(context).map(part => part.value).join(""), available ? `${base}\n${supplement}` : base);
    assert.deepEqual(schema.required, available ? ["开发计划", "planningSourceUse"] : ["开发计划"]);
    assert.equal(prompt.includes("authorized-planning-sources"), available);
  });
}

for (const mode of ["available", "unavailable", "closed"] as const) {
  test(`[AC-2] [Issue #497] 实际发送前读取临时调研资料 (${mode})`, { timeout: 5_000 }, async t => {
    const base = JSON.stringify({ kind: "frozen-planning-sources", files: { "src/base.mts": "base" } });
    const supplement = JSON.stringify({ kind: "authorized-research-sources", files: { "src/public.mts": "public source" } });
    const gate = new EventEmitter();
    const ready = once(gate, "ready", { signal: t.signal });
    const attempt = startCodexQuestionAttempt({
      workspace: await workspace(t), prompt: "调研固定源码", model: scriptedModel, command: researchTurnServer,
      untrustedContext: base, outputSchema: { type: "object" }, onEvent() {},
      async lateUntrustedContext(original, signal, send) {
        assert.equal(original, base);
        const released = once(gate, "release", { signal: t.signal });
        gate.emit("ready", signal);
        await released;
        if (mode === "unavailable") throw Error("资料已失效");
        send(supplement);
      },
    });
    t.after(attempt.close);
    const [signal] = await ready;
    assert.equal(signal.aborted, false);
    assert.equal(attempt.output(), undefined);
    if (mode === "closed") {
      attempt.close();
      assert.equal(signal.aborted, true);
      gate.emit("release");
      assert.equal(await attempt.finished, "failed");
      assert.equal(attempt.output(), undefined);
      return;
    }
    gate.emit("release");
    assert.equal(await attempt.finished, "completed");
    const { context, config } = JSON.parse(attempt.output() ?? "null") as {
      context: Record<string, { kind: string; value: string }>; config: { features: { untrusted_as_tool_output: boolean } };
    };
    assert.equal(config.features.untrusted_as_tool_output, true);
    assert.ok(Object.values(context).every(part => part.kind === "untrusted"));
    assert.equal(Object.values(context).map(part => part.value).join(""), mode === "available" ? `${base}\n${supplement}` : base);
  });
}

for (const requestedSearch of [undefined, false] as const) {
  test(`[AC-4] [Issue #499] question sessions disable inherited live search (${requestedSearch === undefined ? "default" : "explicit false"})`, { timeout: 5_000 }, async t => {
    const command = scriptedServer(`
      if (method === "config/read") {
        send({ id, result: { config: {
          web_search: "live",
          features: { standalone_web_search: true, in_app_browser: true },
          mcp_servers: { inherited_http: { url: "https://example.invalid/mcp" } },
        } } });
        continue;
      }
      if (method === "thread/start") globalThis.threadRequest = params;
      if (method === "turn/start") {
        send({ id, result: { turn: { id: "fixture-turn" } } });
        send({ method: "item/completed", params: {
          threadId: "fixture-thread", turnId: "fixture-turn",
          item: { type: "agentMessage", text: JSON.stringify(globalThis.threadRequest) },
        } });
        send({ method: "turn/completed", params: {
          threadId: "fixture-thread", turn: { id: "fixture-turn", status: "completed" },
        } });
      }
    `);
    const attempt = startCodexQuestionAttempt({
      workspace: await workspace(t), prompt: "核对已有项目资料", model: scriptedModel,
      command, outputSchema: { type: "object" }, onEvent() {},
      ...(requestedSearch === undefined ? {} : { disableWebSearch: requestedSearch }),
    });
    t.after(attempt.close);
    assert.equal(await attempt.finished, "completed");
    const request = JSON.parse(attempt.output() ?? "null") as {
      approvalPolicy: string;
      sandbox: string;
      config: {
        web_search: string;
        features: Record<string, unknown>;
        mcp_servers: Record<string, { enabled: boolean }>;
      };
    } | null;
    assert.ok(request);
    assert.equal(request.approvalPolicy, "never");
    assert.equal(request.sandbox, "read-only");
    assert.equal(request.config.web_search, "disabled");
    assert.equal(request.config.features.standalone_web_search, false);
    assert.equal(request.config.features.in_app_browser, false);
    assert.equal(request.config.mcp_servers.inherited_http?.enabled, false);
  });
}

test("[AC-4] [Issue #499] read-only tasks keep search and inherited MCP disabled despite an explicit false override", { timeout: 5_000 }, async t => {
  const command = scriptedServer(`
    if (method === "config/read") {
      send({ id, result: { config: {
        web_search: "live",
        mcp_servers: {
          inherited_http: { url: "https://example.invalid/mcp" },
          inherited_stdio: { command: "must-not-run", args: ["private-argument"] },
        },
      } } });
      continue;
    }
    if (method === "thread/start") globalThis.threadRequest = params;
    if (method === "turn/start") {
      send({ id, result: { turn: { id: "fixture-turn" } } });
      send({ method: "item/completed", params: {
        threadId: "fixture-thread", turnId: "fixture-turn",
        item: { type: "agentMessage", text: JSON.stringify(globalThis.threadRequest) },
      } });
      send({ method: "turn/completed", params: {
        threadId: "fixture-thread", turn: { id: "fixture-turn", status: "completed" },
      } });
    }
  `);
  const attempt = startCodexReadOnlyTask({
    workspace: await workspace(t), prompt: "核对只读任务边界", model: scriptedModel,
    command, disableWebSearch: false, outputSchema: { type: "object" }, onEvent() {},
  });
  t.after(attempt.close);
  assert.equal(await attempt.finished, "completed");
  const request = JSON.parse(attempt.output() ?? "null") as {
    approvalPolicy: string;
    sandbox: string;
    config: { web_search: string; mcp_servers: Record<string, unknown> };
  } | null;
  assert.ok(request);
  assert.equal(request.approvalPolicy, "never");
  assert.equal(request.sandbox, "read-only");
  assert.equal(request.config.web_search, "disabled");
  assert.deepEqual(request.config.mcp_servers, {
    inherited_http: { url: "https://example.invalid/mcp", enabled: false },
    inherited_stdio: { command: process.execPath, enabled: false },
  });
});

for (const { label, start } of [
  { label: "question", start: startCodexQuestionAttempt },
  { label: "read-only task", start: startCodexReadOnlyTask },
]) {
  test(`[AC-4] [Issue #499] ${label} sessions reject an invalid inherited MCP configuration before starting a thread`, { timeout: 5_000 }, async t => {
    const readWarnings = captureWarnings(t);
    const command = scriptedServer(`
      if (method === "config/read") {
        send({ id, result: { config: { web_search: "live", mcp_servers: [] } } });
        continue;
      }
      if (method === "thread/start") {
        process.stdout.write("thread must not start\\n");
        continue;
      }
    `);
    let connected = false;
    const attempt = start({
      workspace: await workspace(t), prompt: "拒绝不可核验的继承配置", model: scriptedModel,
      command, onEvent() {}, onThread() { connected = true; },
    });
    t.after(attempt.close);
    assert.equal(await attempt.finished, "failed");
    assert.equal(connected, false);
    assert.deepEqual(readWarnings(), [disconnectWarning("invalid_response")]);
  });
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

test("requires reconciliation when the connection drops after sending an answer", { timeout: 5_000 }, async t => {
  const { attempt, events, waitFor } = run(t, await workspace(t), "lost-after-answer");
  const { approval } = await waitFor("approval-requested");
  assert.equal(attempt.answer(approval.id, "accept"), true);
  assert.equal(await attempt.finished, "needs-reconciliation");
  assert.equal(attempt.answer(approval.id, "accept"), false);
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-submitted", "approval-uncertain"]);
});

test("AC-2 explicitly closes an active turn quietly and expires its pending approval", { timeout: 5_000 }, async t => {
  const readWarnings = captureWarnings(t);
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
  assert.deepEqual(readWarnings(), []);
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

test("AC-1 AC-2 warns and closes on conflicting reuse of a pending request ID", { timeout: 5_000 }, async t => {
  const readWarnings = captureWarnings(t);
  const { attempt, events, waitFor } = run(t, await workspace(t), "conflicting-id");
  const { approval } = await waitFor("approval-requested");
  assert.equal(await attempt.finished, "needs-reconciliation");
  assert.equal(attempt.answer(approval.id, "accept"), false);
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-expired"]);
  assert.deepEqual(readWarnings(), [disconnectWarning("invalid_response")]);
});

test("AC-1 warns once when the startup handshake times out", { timeout: 5_000 }, async t => {
  const readWarnings = captureWarnings(t);
  const { port, connection } = await openProbeControl(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempt = await startScriptedAttempt(t, gatedHandshake(port));
  await connection;
  t.mock.timers.runAll();
  assert.equal(await attempt.finished, "failed");
  assert.deepEqual(readWarnings(), [disconnectWarning("startup_timeout")]);
});

test("AC-1 warns once on the first invalid JSON response", { timeout: 5_000 }, async t => {
  const readWarnings = captureWarnings(t);
  const attempt = await startScriptedAttempt(t, scriptedServer(`
    if (method === "initialize") {
      process.stdout.write("not JSON\\nstill not JSON\\n");
      continue;
    }
  `));
  assert.equal(await attempt.finished, "failed");
  assert.deepEqual(readWarnings(), [disconnectWarning("invalid_response")]);
});

test("AC-1 warns once when thread/start omits the thread ID", { timeout: 5_000 }, async t => {
  const readWarnings = captureWarnings(t);
  const attempt = await startScriptedAttempt(t, scriptedServer(`
    if (method === "thread/start") {
      send({ id, result: { thread: {}, model: ${JSON.stringify(scriptedModel)} } });
      continue;
    }
  `));
  assert.equal(await attempt.finished, "failed");
  assert.deepEqual(readWarnings(), [disconnectWarning("invalid_response")]);
});

for (const { method, outcome } of [
  { method: "thread/start", outcome: "failed" },
  { method: "turn/start", outcome: "needs-reconciliation" },
]) {
  test(`AC-1 AC-2 reports a transport close on receipt of ${method}`, { timeout: 5_000 }, async t => {
    const readWarnings = captureWarnings(t);
    const attempt = await startScriptedAttempt(t, scriptedServer(`
      if (method === ${JSON.stringify(method)}) process.exit(0);
    `));
    assert.equal(await attempt.finished, outcome);
    assert.deepEqual(readWarnings(), [disconnectWarning("transport_closed")]);
  });
}

for (const status of ["completed", "failed", "interrupted"]) {
  test(`AC-2 preserves the valid ${status} outcome without a warning`, { timeout: 5_000 }, async t => {
    const readWarnings = captureWarnings(t);
    const attempt = await startScriptedAttempt(t, scriptedServer(`
      if (method === "turn/start") {
        send({ id, result: { turn: { id: "fixture-turn" } } });
        send({ method: "turn/completed", params: {
          threadId: "fixture-thread", turn: { id: "fixture-turn", status: ${JSON.stringify(status)} },
        } });
      }
    `));
    assert.equal(await attempt.finished, status);
    assert.deepEqual(readWarnings(), []);
  });
}

test("AC-2 explicitly closes before turn/start without a warning", { timeout: 5_000 }, async t => {
  const readWarnings = captureWarnings(t);
  const attempt = await startScriptedAttempt(t, scriptedServer(""));
  attempt.close();
  assert.equal(await attempt.finished, "failed");
  assert.deepEqual(readWarnings(), []);
});

test("AC-3 settles and exits naturally with a broken stderr pipe", { timeout: 5_000 }, async t => {
  const directory = await workspace(t);
  const { port, connection } = await openProbeControl(t);
  const moduleUrl = new URL("../../src/execution/codex/attempt.mts", import.meta.url);
  const command = gatedHandshake(port);
  const host = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { startCodexCommandAttempt } from ${JSON.stringify(moduleUrl.href)};
    const attempt = startCodexCommandAttempt({
      workspace: process.cwd(), prompt: "验证 stderr 断管", onEvent() {},
      model: ${JSON.stringify(scriptedModel)}, command: ${JSON.stringify(command)},
    });
    console.log(await attempt.finished);
    setImmediate(() => console.log("alive"));
  `], { cwd: directory, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { host.kill(); });
  const hostClosed = once(host, "close");
  let stdout = "";
  host.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });

  const control = await connection;
  const readiness = createInterface({ input: control });
  const [pidText] = await once(readiness, "line", { signal: t.signal });
  const servicePid = Number(pidText);
  assert.ok(Number.isSafeInteger(servicePid) && servicePid > 0);
  const serviceClosed = once(control, "close", { signal: t.signal });
  const stderrClosed = once(host.stderr, "close", { signal: t.signal });
  host.stderr.destroy();
  await stderrClosed;
  control.write("respond\n");

  const [[code, signal]] = await Promise.all([hostClosed, serviceClosed]);
  assert.equal(code, 0);
  assert.equal(signal, null);
  assert.equal(stdout, "failed\nalive\n");
  await assert.rejects(async () => {
    // 控制连接先关闭时，允许操作系统随后回收服务进程。
    for (;;) {
      process.kill(servicePid, 0);
      await delay(10, undefined, { signal: t.signal });
    }
  }, { code: "ESRCH" });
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

test("AC-1 AC-3 settles when warning and consumer callbacks throw during shutdown", { timeout: 5_000 }, async t => {
  const readWarnings = captureWarnings(t, () => { throw new Error("synthetic warning failure"); });
  let approvalId: string | undefined;
  const { attempt, events } = run(t, await workspace(t), "accept", event => {
    if (event.kind === "approval-requested") approvalId = event.approval.id;
    throw new Error("synthetic consumer failure");
  });
  assert.equal(await attempt.finished, "needs-reconciliation");
  assert.ok(approvalId);
  assert.equal(attempt.answer(approvalId, "accept"), false);
  assert.deepEqual(events.map(event => event.kind), ["approval-requested", "approval-expired"]);
  assert.deepEqual(readWarnings(), [disconnectWarning("consumer_error")]);
});
