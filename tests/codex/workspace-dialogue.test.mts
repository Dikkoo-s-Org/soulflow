import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";
import { createLocalCodexRuntime } from "../../src/workbench/local-codex-runtime.mts";
import { startCodexWorkspaceTask } from "../../src/execution/codex/attempt.mts";
import type { DecisionCard } from "../../src/decisions/decision-card.mts";

function fixture(scenario: string) {
  const program = `
    import { createInterface } from "node:readline";
    const scenario = process.argv[1];
    const threadId = "thread-" + scenario;
    const base = { threadId, turnId: "turn" };
    const send = message => console.log(JSON.stringify(message));
    const done = () => send({ method: "turn/completed", params: { threadId, turn: { id: "turn", status: "completed" } } });
    const call = command => send({ id: 20, method: "item/tool/call", params: {
      ...base, tool: "workspace_shell", arguments: { command }, callId: "call" } });
    function ask() {
      if (scenario === "async" || scenario === "approval") {
        send({ id: 10, method: scenario === "async" ? "item/tool/requestUserInput" : "item/commandExecution/requestApproval",
          params: { ...base, itemId: "q", isBlocking: false, command: "echo no", cwd: process.cwd(),
            questions: [{ id: "number", header: "数值", question: "选择数值", isOther: true, isSecret: false, options: null }] } });
        return;
      }
      send({ id: 10, method: "item/tool/call", params: { ...base, callId: "number", tool: "ask_coordinator",
        arguments: { question: "选择数值", options: ["7", "9"] } } });
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, id, params, result, error } = JSON.parse(line);
      if (method === "initialize") send({ id, result: {} });
      if (method === "config/read") send({ id, result: { config: {} } });
      if (method === "thread/start") {
        if (params.approvalPolicy !== "never" || params.sandbox !== "read-only" ||
          params.dynamicTools[0].name !== "workspace_shell") process.exit(1);
        if (scenario === "device" ? params.dynamicTools.length !== 1 :
          (!params.isolatedDynamicTools || params.dynamicTools[1].name !== "ask_coordinator")) process.exit(1);
        send({ id, result: { thread: { id: threadId }, model: "fixture" } });
      }
      if (method === "turn/start") {
        if (params.collaborationMode) process.exit(2);
        send({ id, result: { turn: { id: "turn" } } });
        if (scenario === "B") call("B");
        else {
          if (scenario === "busy") call("running");
          ask();
          if (scenario === "parked") call("forbidden");
          if (scenario === "retracted") send({ method: "serverRequest/resolved", params: { threadId, requestId: 10 } });
          if (scenario === "disconnect") process.exit(0);
        }
      }
      if (id === 10 && !method) {
        if (error) { done(); continue; }
        if (scenario === "no-receipt") { done(); continue; }
        send({ method: "item/completed", params: { ...base, item: { type: "dynamicToolCall", id: scenario === "wrong-receipt" ? "other" : "number",
          tool: "ask_coordinator", success: true, status: "completed" } } });
        call(result.contentItems[0].text);
      }
      if (id === 20 && result?.success) {
        send({ method: "item/completed", params: { ...base, item: { type: "agentMessage", text: scenario } } });
        done();
      }
    }
  `;
  return { command: [process.execPath, "--input-type=module", "-e", program, scenario] as const,
    workspace: process.cwd(), prompt: "private instructions" };
}

function setup(t: TestContext) {
  const runtime = createLocalCodexRuntime(1);
  const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100 });
  t.after(async () => { await inbox.close(); runtime.close(); });
  async function question() {
    for (let i = 0; i < 200 && !inbox.snapshot().requests.length; i++) await sleep(10);
    const card = inbox.snapshot().requests[0];
    assert.ok(card);
    return card;
  }
  return { runtime, inbox, question };
}

test("[Issue #641] [AC-1] [AC-2] 单执行位补位后答复只回原开发线程", { timeout: 8000 }, async t => {
  const { runtime, inbox, question } = setup(t);
  const trace: string[] = [];
  const onThread = (id: string) => { trace.push(id); };
  const a = inbox.startWorkspace(runtime, "alice", "A", { ...fixture("A"), onThread }, async cmd => {
    trace.push("A:" + cmd);
    return "ok";
  });
  const card = await question();
  assert.equal(card.attemptId, a.attemptId);
  assert.equal(card.prompt, "A");
  assert.equal(runtime.snapshot().active, 0);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const b = inbox.startWorkspace(runtime, "bob", "B", { ...fixture("B"), onThread }, async cmd => {
    trace.push("B:" + cmd);
    await gate;
    return "ok";
  });
  try {
    assert.ok(await b.started);
    assert.equal(inbox.submit(card.id, { number: "7" }, "bob"), 403);
    assert.equal(inbox.submit(card.id, { number: "42" }, "alice"), 422);
    assert.equal(inbox.submit(card.id, { number: "7" }, "alice"), 200);
    assert.equal(inbox.submit(card.id, { number: "9" }, "alice"), 409);
    assert.deepEqual(runtime.snapshot(), { capacity: 1, active: 1, queued: 1 });
  } finally { release(); }
  assert.equal(await b.finished, "completed");
  assert.equal(await a.finished, "completed");
  assert.deepEqual(trace, ["thread-A", "thread-B", "B:B", "A:7"]);
  assert.equal(a.output(), "A");
  assert.equal(card.status, "closed");
});

for (const action of ["release", "cancel", "close"]) {
  test("[Issue #643] [AC-1] 收件箱满载时开发等待并在腾位后唤醒规划 " + action, { timeout: 5000 }, async t => {
    const runtime = createLocalCodexRuntime(1);
    let wakes = 0;
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
      onCapacityAvailable() { if (inbox.canBegin()) wakes++; } });
    t.after(async () => { await inbox.close(); runtime.close(); });
    const calls: string[] = [];
    const start = (name: string) => inbox.startWorkspace(runtime, "alice", name, fixture("B"), async () => {
      calls.push(name);
      return "ok";
    });
    const first = start("one");
    const second = start("two");
    assert.equal(inbox.snapshot().active, 1);
    if (action === "close") await inbox.close();
    if (action === "cancel") second.close();
    assert.equal(await second.started, action === "release");
    assert.equal(await second.finished, action === "release" ? "completed" : "interrupted");
    await first.finished;
    assert.deepEqual(calls, action === "release" ? ["one", "two"] : action === "cancel" ? ["one"] : []);
    assert.equal(wakes, action === "close" ? 0 : 1);
    assert.deepEqual(runtime.snapshot(), { capacity: 1, active: 0, queued: 0 });
  });
}

for (const failure of ["request.submitted", "attempt.started", "shutdown"]) {
  test("[Issue #641] [AC-3] 启动时记录失败或关闭不会留下无主任务 " + failure, { timeout: 5000 }, async t => {
    const runtime = createLocalCodexRuntime(1);
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100, record(event) {
      if (failure === event.kind) throw new Error("记录中断");
      if (failure === "shutdown" && event.kind === "request.submitted") void inbox.close();
    } });
    t.after(async () => { await inbox.close(); runtime.close(); });
    let calls = 0;
    const start = () => inbox.startWorkspace(runtime, "alice", "B", fixture("B"), async () => {
      calls++;
      return "unexpected";
    });
    if (failure === "attempt.started") assert.notEqual(await start().finished, "completed");
    else assert.throws(start);
    await inbox.close();
    assert.deepEqual(runtime.snapshot(), { capacity: 1, active: 0, queued: 0 });
    assert.equal(calls, 0);
  });
}

test("[Issue #641] [AC-3] 设备仍拒绝提问，不向上发布", { timeout: 5000 }, async t => {
  const events: unknown[] = [];
  const task = startCodexWorkspaceTask({ ...fixture("device"), onEvent: event => events.push(event) }, async () => "no");
  t.after(task.close);
  assert.equal(await task.finished, "completed");
  assert.deepEqual(events, []);
});

for (const scenario of ["async", "approval"]) {
  test("[Issue #641] [AC-3] 不能通过开发决定执行 " + scenario, { timeout: 5000 }, async t => {
    const { runtime, inbox } = setup(t);
    const task = inbox.startWorkspace(runtime, "alice", "A", fixture(scenario), async () => assert.fail());
    assert.equal(await task.finished, "completed");
    assert.deepEqual(inbox.snapshot().requests, []);
  });
}

for (const scenario of ["parked", "busy", "disconnect", "cancel", "retracted", "no-receipt", "wrong-receipt"]) {
  test("[Issue #641] [AC-3] 等待、断连或回执缺失时不越位执行 " + scenario, { timeout: 5000 }, async t => {
    const { runtime, inbox, question } = setup(t);
    const calls: string[] = [];
    const task = inbox.startWorkspace(runtime, "alice", "A", fixture(scenario), async (cmd, signal) => {
      if (cmd === "running") {
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        return "stopped";
      }
      calls.push(cmd);
      return "no";
    });
    const reply = scenario === "no-receipt" || scenario === "wrong-receipt";
    if (scenario === "cancel" || reply) {
      const card = await question();
      if (scenario === "cancel") task.close();
      else assert.equal(inbox.submit(card.id, { number: "9" }, "alice"), 200);
    }
    assert.equal(await task.finished, "needs-reconciliation");
    assert.deepEqual(calls, []);
    if (scenario === "busy") assert.equal(inbox.snapshot().requests.length, 0);
    else {
      const card = await question();
      assert.equal(card.status, reply ? "uncertain" : "expired");
      assert.equal(inbox.submit(card.id, { number: "9" }, "alice"), 409);
    }
  });
}

test("[Issue #641] [AC-2] [AC-3] 同名任务同调用号分别路由，取消排队的答复，重启不重放", { timeout: 8000 }, async t => {
  const rows = new Map<string, DecisionCard>();
  const store = { load: () => structuredClone([...rows.values()]), save(id: string, value: DecisionCard) {
    rows.set(id, structuredClone(value));
    return true;
  } };
  const options = { limit: 1, answerMaxLength: 100, store };
  const runtime = createLocalCodexRuntime(1);
  const inbox = createCodexInbox(process.cwd(), options);
  t.after(async () => { await inbox.close(); runtime.close(); });
  const calls: string[] = [];
  const start = async (name: string) => {
    const task = inbox.startWorkspace(runtime, "alice", "同名", fixture(name), async cmd => {
      calls.push(name + cmd);
      return "ok";
    });
    const find = () => inbox.snapshot().requests.find(item => item.attemptId === task.attemptId);
    while (!find()) await sleep(10, undefined, { signal: t.signal });
    const card = find();
    assert.ok(card);
    return { task, card };
  };
  const a = await start("A");
  const b = await start("second");
  const pending = store.load();
  assert.equal(inbox.submit(a.card.id, { number: "9" }, "alice"), 200);
  assert.equal(inbox.submit(b.card.id, { number: "7" }, "alice"), 200);
  const submitted = store.load();
  b.task.close();
  assert.equal(await b.task.finished, "needs-reconciliation");
  assert.equal(await a.task.finished, "completed");
  assert.deepEqual(calls, ["A9"]);
  assert.equal(runtime.snapshot().queued, 0);
  for (const snapshot of [pending, submitted]) {
    const recovered = createCodexInbox(process.cwd(), { ...options, store: { ...store, load: () => snapshot } });
    for (const card of recovered.snapshot().requests) {
      assert.equal(card.status, snapshot === pending ? "expired" : "uncertain");
      assert.equal(recovered.submit(card.id, { number: "7" }, "alice"), 409);
    }
    await recovered.close();
  }
});
