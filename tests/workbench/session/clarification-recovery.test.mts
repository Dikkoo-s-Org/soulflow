import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import type { CodexAttemptEvent } from "../../../src/execution/codex/attempt.mts";
import type { Flow } from "../../../src/planning/conversation/flow.mts";
import type { DecisionCard } from "../../../src/workbench/decisions/demo.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { element } from "../fixtures/element.mts";
import { readWorkbenchPageScript } from "../fixtures/page.mts";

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
      options.onThread?.(randomUUID());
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

    await t.test("[Issue #618] [AC-1] [AC-2] 归档只读引用拒绝错误目标和身份变化前的迟到快照", async () => {
      const fetchSnapshot = (role: keyof typeof members) => fetch(`${origin}/api/decisions`, {
        headers: { Authorization: identity(role) },
      });
      const authenticated = await fetchSnapshot("implementer");
      const reviewer = await fetchSnapshot("reviewer");
      assert.equal(authenticated.status, 200);
      assert.equal(reviewer.status, 200);

      // 使用真实 HTTP 快照驱动前端轮询。这里只替换归档视图及浏览器 DOM。
      const route = (questionId: string, version = requirements.version) => `#reference=${encodeURIComponent(JSON.stringify([
        [flowId, requirements.id, version, 0, 0], ["clarification", third.id, questionId],
      ]))}`;
      const location = { hash: route("mode") };
      const error = element();
      let nextRead = () => Promise.resolve(authenticated);
      const browser = createContext({
        location, AbortSignal, fetch: () => nextRead(), setTimeout: () => 0, clearTimeout: () => {},
        document: { ...element(), body: element(), createElement: element,
          querySelectorAll: (selector: string) => selector === ".error" ? [error] : [] },
        window: element(), matchMedia: element,
        createArchive: () => ({ show() {} }), createAuditView: () => ({}), createDispatchPanel: () => ({}),
        createMonitorView: () => ({}), createGithubPanel: () => ({ setAvailable() {} }),
        renderQualityDetails() {}, renderDeliveryReviews() {},
      });
      const script = await readWorkbenchPageScript();
      const references = await readFile(new URL("../../../src/workbench/public/archive/references.mjs", import.meta.url), "utf8");
      runInContext(references.replace(/^export /, "") + "\n"
        + script.replace(/\nrenderPage\(\);\nvoid refresh\(\);\s*$/, ""), browser);
      runInContext("render = () => archiveReferences.render(archiveReferences.current());", browser);
      const poll = (): Promise<void> => runInContext("refresh()", browser);
      const contents = (): string => runInContext("document.body.children[0].children[1].children.map(node => node.textContent).join('\\n')", browser);
      const renderedMember = (): string | undefined => runInContext("state.member?.id", browser);
      const requests = (): DecisionCard[] => runInContext("state.requests", browser);
      const reroute = (hash: string) => { location.hash = hash; runInContext("render()", browser); };
      function holdPoll() {
        let release!: (response: Response) => void;
        nextRead = () => new Promise(resolve => { release = resolve; });
        const finished = poll();
        return async (response: Response) => { release(response); await finished; };
      }

      // 响应正文只交给页面读取。提前读取临时副本可能在回收副本时取消原流。
      await poll();
      assert.equal(error.textContent, "");
      assert.equal(renderedMember(), "implementer");
      const card = requests().find(entry => entry.id === third.id);
      assert.equal(card?.status, "closed");
      assert.deepEqual(card?.answers, { scope: "新会话的确认", mode });
      const pendingCount = requests().filter(entry => entry.status === "pending").length;
      assert.match(contents(), /需求说明 v1\n请选择演示模式。\n选择本机演示/);
      assert.doesNotMatch(contents(), /新会话的确认/);
      reroute(route("不存在的问题"));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode", requirements.version + 1));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode"));
      assert.match(contents(), /选择本机演示/);

      await holdPoll()(new Response("{"));
      assert.match(error.textContent, /无法读取/);
      assert.equal(renderedMember(), "implementer");
      assert.match(contents(), /选择本机演示/);

      const staleOwner = await fetchSnapshot("implementer");
      assert.equal(staleOwner.status, 200);
      const switchMember = holdPoll();
      const releaseOwner = holdPoll();
      await switchMember(reviewer);
      assert.equal(error.textContent, "");
      assert.equal(renderedMember(), "reviewer");
      assert.deepEqual(requests().find(entry => entry.id === third.id), card);
      assert.match(contents(), /选择本机演示/);
      const confirmReviewer = holdPoll();
      await confirmReviewer(await fetchSnapshot("reviewer"));
      await releaseOwner(staleOwner);
      assert.equal(renderedMember(), "reviewer");
      assert.match(contents(), /选择本机演示/);

      const staleReviewer = await fetchSnapshot("reviewer");
      assert.equal(staleReviewer.status, 200);
      const unauthorized = await fetch(`${origin}/api/decisions`);
      assert.equal(unauthorized.status, 401);
      const expireMember = holdPoll();
      const releaseReviewer = holdPoll();
      await expireMember(unauthorized);
      assert.equal(renderedMember(), undefined);
      assert.equal(requests().length, 0);
      assert.equal(contents(), "此引用当前不可查看");
      await releaseReviewer(staleReviewer);
      assert.equal(renderedMember(), undefined);
      assert.equal(requests().length, 0);
      assert.equal(runInContext("state.flows.length", browser), 0);
      assert.equal(contents(), "此引用当前不可查看");
      nextRead = () => fetchSnapshot("implementer");
      await poll();
      assert.equal(renderedMember(), "implementer");
      assert.match(contents(), /选择本机演示/);
      assert.equal((await read()).requests.filter(entry => entry.status === "pending").length, pendingCount);
    });
  } finally {
    await close();
    await rm(workspace, { recursive: true, force: true });
  }
});
