import { readWorkbenchPageScript } from "../fixtures/workbench/page.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import type { CodexAttemptEvent } from "../../src/execution/codex/attempt.mts";
import type { Flow } from "../../src/planning/conversation/flow.mts";
import type { StoredFlow } from "../../src/planning/conversation/state.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import type { DecisionCard } from "../../src/workbench/decisions/demo.mts";
import { start } from "../fixtures/workbench/demo.mts";
import { element } from "../fixtures/workbench/element.mts";

test("[Issue #473] [AC-1] [AC-2] 只调研经工作台受理和重启后仍只有调研记录，不可派发", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-research-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  const owner = `Basic ${Buffer.from(`implementer:${members.implementer}`).toString("base64")}`;
  const calls: string[][] = [];
  const open = () => start(t, [workspace, options => {
    const fields = options.outputSchema?.required as string[];
    calls.push(fields);
    queueMicrotask(() => options.onThread?.(randomUUID()));
    return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(fields.map(key => [key, "已核对公开资料"]))) };
  }], { members }, database);
  let server = await open();
  const message = { prompt: "只调研，不开发。梳理工作台已有的工单列表入口。", requestId: randomUUID() };
  const submit = () => server.post("/api/workflows", message, server.url, owner);
  const response = await submit();
  assert.equal(response.status, 202);
  const { flowId } = await response.json();
  const read = async () => (await server.read(owner)).flows.find(row => row.id === flowId);
  for (let i = 0; i < 100 && (await read())?.status !== "ready"; i++) await delay(20);
  const completed = await read();
  assert.equal(completed?.status, "ready");
  assert.deepEqual(completed?.outputs.flatMap(row => row.artifacts.map(item => item.kind)), ["research"]);
  await server.close();
  server = await open();
  assert.equal((await (await submit()).json()).flowId, flowId);
  assert.deepEqual(await read(), completed);
  for (const kind of ["report", "code"]) {
    const attempt = await server.post(`/api/workflows/${flowId}/local-dispatch/prepare`, { kind }, server.url, owner);
    assert.equal(attempt.status, 409);
  }
  assert.deepEqual((await server.read(owner)).dispatches, []);
  assert.equal(calls.length, 1);
});

test("工作台从 SQLite 恢复固定计划摘要，兼容旧记录并拒绝不可信摘要", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-plan-digest-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const beginAttempt = () => assert.fail("恢复已完成的对话不应重新规划");
  const valid = { status: "read", path: "docs/plan.md", sha256: "a".repeat(64) } as const;
  const legacy = { status: "read", path: "docs/plan.md" } as const;
  function seed(database: string, id: string, plan: NonNullable<Flow["project"]>["plan"]) {
    const store = openActivityStore(database);
    try {
      assert.ok(store.checkpoint<StoredFlow>("flows").save(id, { flow: {
        id, title: id, prompt: "核对计划版本", status: "ready", outputs: [],
        source: { id: `${id}/request`, kind: "request", version: 1, upstream: [] },
        project: { plan, github: { status: "unconfigured" } },
      } }));
    } finally {
      store.close();
    }
  }
  const database = join(workspace, "valid.sqlite");
  seed(database, "current", valid);
  seed(database, "legacy", legacy);
  const server = createWorkbenchServer(undefined, [workspace, beginAttempt], database);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/decisions`);
    assert.equal(response.status, 200);
    const { flows } = await response.json() as { flows: Flow[] };
    assert.deepEqual(flows.find(flow => flow.id === "current")?.project?.plan, valid);
    assert.deepEqual(flows.find(flow => flow.id === "legacy")?.project?.plan, legacy);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  for (const invalid of [
    { ...valid, sha256: "A".repeat(64) },
    { ...valid, sha256: "abc" },
    { status: "unavailable", path: valid.path, sha256: valid.sha256 } as const,
    { status: "read", sha256: valid.sha256 } as const,
  ]) {
    const corrupt = join(workspace, "invalid.sqlite");
    seed(corrupt, "invalid", invalid);
    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], corrupt), /field=flow\.project\.plan/);
  }
});

test("restores interrupted planning and receipt state without redelivering a stale answer", { timeout: 12000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-recovery-"));
  const database = join(workspace, "existing.sqlite");
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  const beginAttempt: NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]> = options => {
    const clarify = options.prompt.includes("阶段「需求澄清」");
    let finish!: (status: "completed" | "needs-reconciliation") => void;
    const finished = new Promise<"completed" | "needs-reconciliation">(resolve => { finish = resolve; });
    const requestId = randomUUID();
    let sent = false;
    const publish = (kind: "question-cleared" | "question-expired" | "question-uncertain") => options.onEvent({ kind, requestId });
    phases.push(clarify ? "clarify" : "output");
    queueMicrotask(() => {
      if (!clarify) return finish("completed");
      const event: CodexAttemptEvent = { kind: "question-requested", requestId, questions: [
        { id: "scope", title: "范围", prompt: "请选择范围。", allowCustom: true, options: [] },
        { id: "mode", title: "演示模式", prompt: "请选择演示模式。", allowCustom: true, options: [] },
      ] };
      options.onEvent(event);
      disconnect = () => {
        publish(sent ? "question-uncertain" : "question-expired");
        finish("needs-reconciliation");
      };
    });
    return {
      finished,
      close() {
        if (clarify) publish(sent ? "question-uncertain" : "question-expired");
        finish("needs-reconciliation");
      },
      output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, "已核对依据"]))),
      answerQuestions(id, answer) {
        if (id !== requestId) return false;
        sent = true;
        delivered.push(answer);
        if (delivered.length === 2) {
          publish("question-cleared");
          finish("completed");
        }
        return true;
      },
    };
  };
  const phases: string[] = [];
  const delivered: unknown[] = [];
  let disconnect: (() => void) | undefined;
  let server: ReturnType<typeof createWorkbenchServer> | undefined;
  let origin = "";
  async function start() {
    server = createWorkbenchServer(undefined, [workspace, beginAttempt], database, { members });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    origin = `http://127.0.0.1:${address.port}`;
  }
  async function close() {
    if (!server) return;
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  const identity = (role: keyof typeof members) => `Basic ${Buffer.from(`${role}:${members[role]}`).toString("base64")}`;
  const post = (path: string, data?: object, role: keyof typeof members = "implementer") => fetch(origin + path, {
    method: "POST", headers: { origin, authorization: identity(role), ...(data ? { "Content-Type": "application/json" } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const read = async () => {
    const response = await fetch(`${origin}/api/decisions`, { headers: { authorization: identity("implementer") } });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ flows: Flow[]; requests: DecisionCard[] }>;
  };
  async function until<T>(lookup: (snapshot: Awaited<ReturnType<typeof read>>) => T | undefined) {
    for (let index = 0; index < 80; index++) {
      const result = lookup(await read());
      if (result !== undefined) return result;
      await delay(20);
    }
    assert.fail("等待恢复状态超时");
  }
  try {
    await start();
    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], database, { members }), /另一个工作台/);
    const initial = await post("/api/workflows", { prompt: "B4 验收样例" });
    assert.equal(initial.status, 200);
    const { flowId } = await initial.json() as { flowId: string };
    const path = `/api/workflows/${flowId}/resume`;
    const mode = "选择本机演示";
    const answer = (id: string, scope: string) => post(`/api/decisions/${id}/answer`, { scope, mode });
    const first = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    const request = { id: `${flowId}/request`, version: 1 };
    const requirements = { id: `${flowId}/requirements`, version: 1 };
    const source = { phase: "需求澄清", request, requirements };
    assert.deepEqual(first.clarificationOrigin, source);
    const original = (await read()).flows[0]?.outputs[0];
    assert.ok(original);
    const writer = new DatabaseSync(database);
    try {
      writer.exec("BEGIN IMMEDIATE");
      assert.equal((await answer(first.id, "未持久化的答复")).status, 503);
      assert.deepEqual(delivered, []);
    } finally {
      writer.close();
    }
    assert.equal((await answer(first.id, "已发出但无回执")).status, 200);
    await close();

    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], database), /成员登录模式不一致/);
    await start();
    const afterRestart = await read();
    assert.equal(afterRestart.flows[0]?.status, "interrupted");
    assert.deepEqual(afterRestart.flows[0]?.outputs, [original]);
    assert.equal(afterRestart.requests[0]?.status, "uncertain");
    assert.deepEqual(afterRestart.requests[0]?.clarificationOrigin, source);
    assert.equal((await fetch(`${origin}/api/decisions`)).status, 401);
    assert.equal((await post(path, undefined, "reviewer")).status, 403);
    assert.equal((await answer(first.id, "旧答复")).status, 409);
    assert.equal((await post(path)).status, 200);
    assert.equal((await post(path)).status, 409);
    const second = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    assert.notEqual(second.id, first.id);
    assert.ok(disconnect);
    disconnect();
    await until(snapshot => snapshot.flows[0]?.status === "interrupted" ? true : undefined);
    assert.equal((await read()).requests[1]?.status, "expired");
    assert.equal((await answer(second.id, "旧答复")).status, 409);
    assert.equal((await post(path)).status, 200);
    const third = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    assert.notEqual(third.id, second.id);
    assert.equal((await answer(third.id, "新会话的确认")).status, 200);
    const ready = await until(snapshot => snapshot.flows.find(flow => flow.status === "ready"));
    assert.deepEqual(ready.outputs[0], original);
    assert.deepEqual(ready.clarifications, [
      { cardId: third.id, questionId: "scope", question: "请选择范围。", answer: "新会话的确认", origin: source },
      { cardId: third.id, questionId: "mode", question: "请选择演示模式。", answer: mode, origin: source },
    ]);
    for (const artifact of ready.outputs.slice(1).flatMap(output => output.artifacts)) {
      assert.deepEqual(artifact.clarificationInputs, [
        { cardId: third.id, questionId: "scope" }, { cardId: third.id, questionId: "mode" },
      ]);
    }
    assert.deepEqual(phases, ["output", "clarify", "clarify", "clarify", "output", "output", "output"]);
    assert.deepEqual(delivered, [{ scope: "已发出但无回执", mode }, { scope: "新会话的确认", mode }]);

    await t.test("归档只读引用拒绝错误目标和身份变化前的迟到快照", async () => {
      const fetchSnapshot = (role: keyof typeof members) => fetch(`${origin}/api/decisions`, {
        headers: { Authorization: identity(role) },
      });
      const authenticated = await fetchSnapshot("implementer");
      const reviewer = await fetchSnapshot("reviewer");
      assert.equal(authenticated.status, 200);
      assert.equal(reviewer.status, 200);
      const snapshot = await authenticated.clone().json() as Awaited<ReturnType<typeof read>>;
      const reviewed = await reviewer.clone().json() as typeof snapshot;
      const card = snapshot.requests.find(entry => entry.id === third.id);
      assert.equal(card?.status, "closed");
      assert.deepEqual(card?.answers, { scope: "新会话的确认", mode });
      assert.deepEqual(reviewed.requests.find(entry => entry.id === third.id), card);
      const pendingCount = snapshot.requests.filter(entry => entry.status === "pending").length;

      // 使用真实 HTTP 快照驱动前端轮询。这里只替换归档视图及浏览器 DOM。
      const route = (questionId: string, version = requirements.version) => `#reference=${encodeURIComponent(JSON.stringify([
        [flowId, requirements.id, version, 0, 0], ["clarification", third.id, questionId],
      ]))}`;
      const location = { hash: route("mode") };
      let nextRead = () => Promise.resolve(authenticated);
      const browser = createContext({
        location, AbortSignal, fetch: () => nextRead(), setTimeout: () => 0, clearTimeout: () => {},
        document: { ...element(), body: element(), createElement: element }, window: element(), matchMedia: element,
        createArchive: () => ({ show() {} }), createAuditView: () => ({}), createDispatchPanel: () => ({}),
        createMonitorView: () => ({}), createGithubPanel: () => ({ setAvailable() {} }),
        renderQualityDetails() {}, renderDeliveryReviews() {},
      });
      const script = await readWorkbenchPageScript();
      const references = await readFile(new URL("../../src/workbench/public/archive/references.mjs", import.meta.url), "utf8");
      runInContext(references.replace(/^export /, "") + "\n"
        + script.replace(/\nrenderPage\(\);\nvoid refresh\(\);\s*$/, ""), browser);
      runInContext("render = () => archiveReferences.render(archiveReferences.current());", browser);
      const poll = (): Promise<void> => runInContext("refresh()", browser);
      const contents = (): string => runInContext("document.body.children[0].children[1].children.map(node => node.textContent).join('\\n')", browser);
      const renderedMember = (): string | undefined => runInContext("state.member?.id", browser);
      const reroute = (hash: string) => { location.hash = hash; runInContext("render()", browser); };
      function holdPoll() {
        let release!: (response: Response) => void;
        nextRead = () => new Promise(resolve => { release = resolve; });
        const finished = poll();
        return async (response: Response) => { release(response); await finished; };
      }

      await poll();
      assert.match(contents(), /需求说明 v1\n请选择演示模式。\n选择本机演示/);
      assert.doesNotMatch(contents(), /新会话的确认/);
      reroute(route("不存在的问题"));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode", requirements.version + 1));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode"));
      assert.match(contents(), /选择本机演示/);

      const staleOwner = await fetchSnapshot("implementer");
      const switchMember = holdPoll();
      const releaseOwner = holdPoll();
      await switchMember(reviewer);
      assert.equal(renderedMember(), "reviewer");
      assert.match(contents(), /选择本机演示/);
      const confirmReviewer = holdPoll();
      await confirmReviewer(await fetchSnapshot("reviewer"));
      await releaseOwner(staleOwner);
      assert.equal(renderedMember(), "reviewer");
      assert.match(contents(), /选择本机演示/);

      const staleReviewer = await fetchSnapshot("reviewer");
      const unauthorized = await fetch(`${origin}/api/decisions`);
      assert.equal(unauthorized.status, 401);
      const expireMember = holdPoll();
      const releaseReviewer = holdPoll();
      await expireMember(unauthorized);
      assert.equal(contents(), "此引用当前不可查看");
      await releaseReviewer(staleReviewer);
      assert.equal(renderedMember(), undefined);
      assert.equal(contents(), "此引用当前不可查看");
      nextRead = () => fetchSnapshot("implementer");
      await poll();
      assert.match(contents(), /选择本机演示/);
      assert.equal((await read()).requests.filter(entry => entry.status === "pending").length, pendingCount);
    });
  } finally {
    await close();
    await rm(workspace, { recursive: true, force: true });
  }
});
