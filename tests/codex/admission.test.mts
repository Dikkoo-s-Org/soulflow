import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { codexDeadline, createCodexAdmission } from "../../src/execution/codex/admission.mts";
import type { CodexOutcome } from "../../src/execution/codex/attempt.mts";
import { createLocalCodexRuntime } from "../../src/workbench/local-codex-runtime.mts";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";
import { githubExecutionMode } from "../../src/config/workbench.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { phases, type Flow, type PhaseTarget } from "../../src/planning/conversation/flow.mts";
import type { DecisionCard } from "../../src/workbench/decisions/demo.mts";

function controlledAttempt() {
  let finish!: (outcome: CodexOutcome) => void;
  const finished = new Promise<CodexOutcome>(resolve => { finish = resolve; });
  return { finished, finish, close: () => finish("interrupted") };
}

test("同一容量用于规划、执行和复核，另一对话获得下一个空位", async () => {
  const runtime = createLocalCodexRuntime(1);
  const planning = controlledAttempt();
  const issue = controlledAttempt();
  const review = controlledAttempt();
  const starts: string[] = [];
  const questions = runtime.questions(options => {
    starts.push(options.prompt);
    return { ...planning, output: () => "plan", answerQuestions: id => id === "request" };
  });
  const readOnly = runtime.readOnly(options => {
    starts.push(options.prompt);
    return { ...(options.prompt === "issue" ? issue : review), output: () => options.prompt };
  });
  const options = { workspace: ".", onEvent() {} };
  try {
    const plan = questions({ ...options, prompt: "plan", admissionGroup: "A" });
    assert.equal(plan.answerQuestions("request", {}), false);
    assert.equal(await plan.started, true);
    assert.equal(plan.answerQuestions("request", {}), true);
    const check = readOnly({ ...options, prompt: "review", admissionGroup: "A" });
    const work = readOnly({ ...options, prompt: "issue", admissionGroup: "B" });
    await setImmediate();
    assert.deepEqual(runtime.snapshot(), { capacity: 1, active: 1, queued: 2 });
    planning.finish("completed");
    assert.equal(await work.started, true);
    assert.deepEqual(starts, ["plan", "issue"]);
    issue.finish("completed");
    assert.equal(await check.started, true);
    assert.equal(await work.finished, "completed");
    assert.equal(work.output(), "issue");
    review.finish("completed");
    assert.equal(await check.finished, "completed");
    assert.deepEqual(runtime.snapshot(), { capacity: 1, active: 0, queued: 0 });
  } finally { runtime.close(); }
});

test("排队时间不计入执行超时，取消或关停不会启动已撤销的任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = createCodexAdmission(1);
  const old = controlledAttempt();
  const next = controlledAttempt();
  const current = queue.schedule("A", () => old);
  const cancelled = queue.schedule("A", () => assert.fail("撤销后启动"));
  const queued = queue.schedule("B", () => next);
  const cancelDeadline = codexDeadline(queued, 10);
  try {
    await current.started;
    cancelled.close();
    cancelled.close();
    assert.equal(await cancelled.finished, "interrupted");
    t.mock.timers.tick(50);
    assert.deepEqual(queue.snapshot(), { capacity: 1, active: 1, queued: 1 });
    current.close();
    assert.equal(await queued.started, true);
    t.mock.timers.tick(10);
    assert.equal(await queued.finished, "interrupted");
    const unstarted = queue.schedule("B", () => assert.fail("关闭后启动"));
    queue.close();
    assert.equal(await unstarted.started, false);
    assert.equal(await unstarted.finished, "interrupted");
    assert.equal(await queue.schedule(undefined, () => assert.fail()).finished, "interrupted");
  } finally {
    cancelDeadline();
    queue.close();
  }
});

test("启动失败后归还名额，后续任务仍可运行", async () => {
  const queue = createCodexAdmission(1);
  const broken = queue.schedule("A", () => { throw Error("启动失败"); });
  const next = queue.schedule("B", controlledAttempt);
  assert.equal(await broken.started, false);
  assert.equal(await broken.finished, "failed");
  assert.equal(await next.started, true);
  queue.close();
  assert.equal(await next.finished, "interrupted");
});

const reply = { choice: "继续" };

function questionRuntime(capacity: number, sendAnswer = () => true) {
  const runtime = createLocalCodexRuntime(capacity);
  const events: string[] = [];
  const attempts = new Map<string, {
    question(id: string): void;
    clear(id: string): void;
    finish(outcome: CodexOutcome): void;
  }>();
  const blockers = new Map<string, ReturnType<typeof controlledAttempt>>();
  const readOnly = runtime.readOnly(options => {
    const attempt = controlledAttempt();
    blockers.set(options.prompt, attempt);
    return { ...attempt, output: () => undefined };
  });
  const inbox = createCodexInbox(".", {
    limit: 8,
    answerMaxLength: 100,
    store: {
      load: () => [],
      save(id, card) {
        events.push(`save:${id}:${card.status}`);
        return true;
      },
    },
    startAttempt: runtime.questions(options => {
      const { prompt, onEvent } = options;
      const attempt = controlledAttempt();
      attempts.set(prompt, {
        question: id => onEvent({ kind: "question-requested", requestId: id, questions: [{
          id: "choice", title: "确认", prompt: "继续当前阶段？", allowCustom: false,
          options: [{ label: "继续", description: "继续当前阶段" }],
        }] }),
        clear: id => onEvent({ kind: "question-cleared", requestId: id }),
        finish: attempt.finish,
      });
      events.push(`start:${prompt}`);
      return {
        ...attempt,
        close() {
          events.push(`close:${prompt}`);
          attempt.close();
        },
        answerQuestions(id, input) {
          assert.deepEqual(input, reply);
          events.push(`reply:${prompt}:${id}`);
          return sendAnswer();
        },
        output: () => undefined,
      };
    }),
  });
  return {
    runtime, inbox, events,
    occupy: (prompt: string) => readOnly({ workspace: ".", prompt, onEvent() {} }),
    release(prompt: string) {
      const blocker = blockers.get(prompt);
      assert.ok(blocker);
      blocker.finish("completed");
    },
    attempt(prompt: string) {
      const attempt = attempts.get(prompt);
      assert.ok(attempt);
      return attempt;
    },
    async close() {
      runtime.close();
      await inbox.close();
    },
  };
}

test("第三槽让给 B，A 的答复先落库并等待原尝试重新取槽", async () => {
  const h = questionRuntime(3);
  try {
    await Promise.all([h.occupy("one").started, h.occupy("two").started, h.occupy("third").started]);
    assert.equal(h.inbox.begin("A"), 200);
    assert.equal(h.inbox.begin("B"), 200);
    assert.deepEqual(h.runtime.snapshot(), { capacity: 3, active: 3, queued: 2 });
    h.release("third");
    await setImmediate();
    assert.deepEqual(h.events, ["start:A"]);

    const a = h.attempt("A");
    a.question("a");
    assert.deepEqual(h.events, ["start:A", "save:a:pending"]);
    assert.deepEqual(h.runtime.snapshot(), { capacity: 3, active: 2, queued: 1 });
    await setImmediate();
    assert.deepEqual(h.events, ["start:A", "save:a:pending", "start:B"]);
    assert.equal(h.inbox.snapshot().requests[0]?.status, "pending");

    assert.equal(h.inbox.submit("a", reply), 200);
    assert.equal(h.inbox.submit("a", reply), 409);
    await setImmediate();
    assert.deepEqual(h.runtime.snapshot(), { capacity: 3, active: 3, queued: 1 });
    assert.deepEqual(h.events.slice(3), ["save:a:submitted"]);

    h.attempt("B").finish("completed");
    await setImmediate();
    assert.deepEqual(h.runtime.snapshot(), { capacity: 3, active: 3, queued: 0 });
    assert.deepEqual(h.events.slice(3), ["save:a:submitted", "reply:A:a"]);
    assert.equal(h.inbox.snapshot().requests[0]?.status, "submitted");
    a.clear("a");
    a.clear("a");
    a.finish("completed");
    await setImmediate();
    assert.deepEqual(h.events.slice(3), ["save:a:submitted", "reply:A:a", "save:a:closed"]);
    assert.equal(h.inbox.snapshot().active, 0);
    assert.deepEqual(h.runtime.snapshot(), { capacity: 3, active: 2, queued: 0 });
  } finally { await h.close(); }
});

test("跨会话倒序答复，各自取槽后投递到原请求", async () => {
  const h = questionRuntime(1);
  try {
    assert.equal(h.inbox.begin("A"), 200);
    assert.equal(h.inbox.begin("B"), 200);
    await setImmediate();
    h.attempt("A").question("a");
    await setImmediate();
    h.attempt("B").question("b");
    assert.equal(await h.occupy("blocker").started, true);

    assert.equal(h.inbox.submit("b", reply), 200);
    assert.equal(h.inbox.submit("a", reply), 200);
    assert.deepEqual(h.runtime.snapshot(), { capacity: 1, active: 1, queued: 2 });
    h.release("blocker");
    await setImmediate();
    assert.deepEqual(h.events.slice(4), ["save:b:submitted", "save:a:submitted", "reply:B:b"]);
    h.attempt("B").clear("b");
    h.attempt("B").finish("completed");
    await setImmediate();
    assert.deepEqual(h.events.slice(7), ["save:b:closed", "reply:A:a"]);
    h.attempt("A").clear("a");
    h.attempt("A").finish("completed");
    await setImmediate();
    assert.deepEqual(h.inbox.snapshot().requests.map(card => [card.id, card.status]), [["a", "closed"], ["b", "closed"]]);
    assert.deepEqual(h.runtime.snapshot(), { capacity: 1, active: 0, queued: 0 });
  } finally { await h.close(); }
});

test("原请求终态与关机撤销待取槽，保留已保存的答复意图", async () => {
  const h = questionRuntime(1);
  try {
    for (const [prompt, id] of [["A", "a"], ["B", "b"], ["C", "c"]] as const) {
      assert.equal(h.inbox.begin(prompt), 200);
      await setImmediate();
      h.attempt(prompt).question(id);
    }
    const blocker = h.occupy("blocker");
    assert.equal(await blocker.started, true);
    assert.equal(h.inbox.submit("a", reply), 200);
    assert.equal(h.inbox.submit("b", reply), 200);
    h.attempt("A").clear("a");
    assert.equal(h.inbox.submit("a", reply), 409);
    assert.deepEqual(h.runtime.snapshot(), { capacity: 1, active: 1, queued: 1 });

    await h.close();
    assert.equal(await blocker.finished, "interrupted");
    assert.deepEqual(h.runtime.snapshot(), { capacity: 1, active: 0, queued: 0 });
    assert.deepEqual(h.inbox.snapshot().requests.map(card => [card.id, card.status]),
      [["a", "expired"], ["b", "uncertain"], ["c", "expired"]]);
    assert.deepEqual(h.events.filter(event => event.startsWith("close:")), ["close:A", "close:B", "close:C"]);
    assert.deepEqual(h.events.slice(6).filter(event => !event.startsWith("close:")),
      ["save:a:submitted", "save:b:submitted", "save:a:expired", "save:b:uncertain", "save:c:expired"]);
  } finally { await h.close(); }
});

test("同一会话确认第一张卡后，再次让位等待下一张原卡", async () => {
  const h = questionRuntime(1);
  try {
    assert.equal(h.inbox.begin("A"), 200);
    await setImmediate();
    const a = h.attempt("A");
    a.question("a1");
    a.question("a2");
    assert.equal(h.inbox.submit("a1", reply), 200);
    await setImmediate();
    assert.equal(h.runtime.snapshot().active, 1);
    const next = h.occupy("next");
    a.clear("a1");
    assert.equal(await next.started, true);
    assert.equal(h.inbox.snapshot().requests[1]?.status, "pending");
    assert.equal(h.inbox.submit("a2", reply), 200);
    assert.equal(h.runtime.snapshot().queued, 1);
    h.release("next");
    await setImmediate();
    a.clear("a2");
    a.finish("completed");
    await setImmediate();
    assert.deepEqual(h.events.filter(event => event.startsWith("reply:")), ["reply:A:a1", "reply:A:a2"]);
    assert.deepEqual(h.runtime.snapshot(), { capacity: 1, active: 0, queued: 0 });
  } finally { await h.close(); }
});

test("重新取槽后投递失败保留原答复意图并释放执行位", async t => {
  for (const throws of [false, true]) await t.test(throws ? "连接异常" : "原请求拒收", async () => {
    const h = questionRuntime(1, () => {
      if (throws) throw Error("模拟原连接断开");
      return false;
    });
    try {
      assert.equal(h.inbox.begin("A"), 200);
      await setImmediate();
      h.attempt("A").question("a");
      const blocker = h.occupy("blocker");
      await blocker.started;
      assert.equal(h.inbox.submit("a", reply), 200);
      const next = h.occupy("next");
      h.release("blocker");
      assert.equal(await next.started, true);
      const [card] = h.inbox.snapshot().requests;
      assert.equal(card?.status, "uncertain");
      assert.deepEqual(card?.answers, reply);
      assert.equal(h.inbox.submit("a", reply), 409);
      assert.deepEqual(h.events, ["start:A", "save:a:pending", "save:a:submitted", "reply:A:a", "save:a:uncertain", "close:A"]);
      assert.deepEqual(h.runtime.snapshot(), { capacity: 1, active: 1, queued: 0 });
    } finally { await h.close(); }
  });
});

test("三条规划占满时，原卡让位唤醒 HTTP 受理队列", { timeout: 12_000 }, async t => {
  for (const early of [true, false]) await t.test(early ? "B 已受理" : "B 尚未提交", async child => {
    const workspace = await mkdtemp(join(tmpdir(), "souflow-parked-workflow-"));
    child.after(() => rm(workspace, { force: true, recursive: true }));
    const inboxKey = randomUUID().replaceAll("-", "");
    const card = randomUUID();
    let requestAnswer: (() => void) | undefined;
    type Start = NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]>;
    const run: Start = options => {
      const attempt = controlledAttempt();
      void setImmediate().then(() => {
        options.onThread?.(randomUUID());
        if (options.prompt.includes("验证原问题 A")) requestAnswer = () => options.onEvent({
          kind: "question-requested", requestId: card, questions: [{
            id: "choice", title: "确认", prompt: "继续当前阶段？", allowCustom: false,
            options: [{ label: "继续", description: "保持同一连接" }],
          }],
        });
      });
      return { ...attempt, answerQuestions: () => false, output: () => undefined };
    };
    const server = createWorkbenchServer(undefined, [workspace, run], join(workspace, "audit.sqlite"), {
      members: { implementer: inboxKey, reviewer: randomUUID().replaceAll("-", "") },
      limits: { codex: 3, demo: 3 }, dispatchConcurrency: 3,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(typeof address === "object" && address);
    const origin = `http://127.0.0.1:${address.port}`;
    const authorization = `Basic ${Buffer.from(`implementer:${inboxKey}`).toString("base64")}`;
    const get = async (path: string) => {
      const response = await fetch(origin + path, { headers: { authorization } });
      assert.equal(response.status, 200);
      return response.json();
    };
    const request = async (prompt: string) => {
      const response = await fetch(origin + "/api/workflows", { method: "POST",
        headers: { authorization, origin, "content-type": "application/json" },
        body: JSON.stringify({ prompt, requestId: randomUUID() }) });
      assert.equal(response.status, 202);
      return response.json() as Promise<{ flowId: string }>;
    };
    async function waitUntil(ok: () => Promise<boolean>) {
      for (let index = 0; index < 100; index++) {
        if (await ok()) return;
        await delay(10);
      }
      assert.fail("需求尚未取得实际开工回执");
    }
    try {
      await request("占第一槽的正常需求");
      await request("占第二槽的正常需求");
      await request("验证原问题 A");
      await waitUntil(async () => !!requestAnswer && (await get("/api/dispatch-status")).localCodex.active === 3);
      let b = early ? await request("独立需求 B") : undefined;
      const started = async () => {
        assert.ok(b);
        return (await get(`/api/workflows/${b.flowId}/history`)).events
          .some((row: { kind: string }) => row.kind === "phase.started");
      };
      if (b) assert.equal(await started(), false);
      assert.ok(requestAnswer);
      requestAnswer();
      b ??= await request("独立需求 B");
      await waitUntil(started);
      assert.deepEqual((await get("/api/dispatch-status")).localCodex, { capacity: 3, active: 3, queued: 0 });
      assert.equal((await get("/api/decisions")).requests.find((row: { id: string }) => row.id === card)?.status, "pending");
    } finally {
      const closed = once(server, "workbenchClosed");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
});

const decision489 = {
  id: "choice", title: "确认范围", prompt: "两项要求不能同时满足，采用哪项？",
  status: "blocking", priority: "unresolved", decision: "none", impact: "scope",
  options: [{ label: "继续", description: "采用第一项" }, { label: "调整", description: "采用第二项" }],
};

function output489(fields: unknown, text: string, blocked = true) {
  assert.ok(Array.isArray(fields));
  return JSON.stringify(Object.fromEntries(fields.map(field => [field,
    field === "阻塞问题" ? JSON.stringify(blocked ? [decision489] : []) : text])));
}

for (const personal of [false, true]) {
  test(`[AC-2] [Issue #489] ${personal ? "个人模式" : "两个实施成员"}通过 HTTP 答复后仅重新准备原阶段一次`,
    { timeout: 15_000 }, async t => {
      const workspace = await mkdtemp(join(tmpdir(), "souflow-489-"));
      t.after(() => rm(workspace, { recursive: true, force: true }));
      const key = () => randomUUID().replaceAll("-", "");
      const users = { alice: key(), bob: key() };
      const prompts: string[] = [];
      const blocker = controlledAttempt();
      let occupied = false;
      const buildServer = () => createWorkbenchServer(undefined, [workspace, options => {
        if (options.prompt.includes("独立占位需求")) {
          occupied = true;
          // 后续阶段复用已释放的占位器时，也必须先确认本次启动再报告完成。
          const finished = setImmediate().then(() => {
            options.onThread?.(randomUUID());
            return blocker.finished;
          });
          return { finished, close: blocker.close, answerQuestions: () => false,
            output: () => output489(options.outputSchema?.required, "独立产物", false) };
        }
        const fields = options.outputSchema?.required;
        const clarify = options.prompt.includes("阶段「需求澄清」");
        if (clarify) prompts.push(options.prompt);
        const text = clarify && prompts.length === 1 ? "不得交付的旧稿" : "重新准备的正文";
        const output = output489(fields, text, clarify);
        return { finished: setImmediate().then(() => { options.onThread?.(randomUUID()); return "completed" as const; }),
          close() {}, answerQuestions: () => false, output: () => output };
      }], join(workspace, "audit.sqlite"), {
        ...(personal ? {} : { members: { implementer: key(), reviewer: key(), additionalImplementers: users } }),
        limits: { codex: 1, demo: 1 }, dispatchConcurrency: 1,
      });
      let server = buildServer();
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const stop = async () => {
        const stopped = once(server, "workbenchClosed");
        server.close();
        server.closeAllConnections();
        await stopped;
      };
      t.after(async () => {
        blocker.close();
        if (server.listening) await stop();
      });
      function serverOrigin() {
        const address = server.address();
        assert.ok(address && typeof address === "object");
        return `http://127.0.0.1:${address.port}`;
      }
      let origin = serverOrigin();
      const request = (actor: keyof typeof users, path: string, body?: object) => fetch(origin + path, {
        method: body ? "POST" : "GET",
        headers: { origin, "content-type": "application/json", ...(personal ? {} : {
          authorization: ["Basic", Buffer.from(`${actor}:${users[actor]}`).toString("base64")].join(" "),
        }) }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const page = async () => {
        const response = await request("alice", "/api/decisions");
        assert.equal(response.status, 200);
        return response.json() as Promise<{ requests: DecisionCard[]; flows: Flow[] }>;
      };
      async function until(check: (snapshot: Awaited<ReturnType<typeof page>>) => boolean) {
        for (let count = 0; count < 300; count++) {
          const snapshot = await page();
          if (check(snapshot)) return snapshot;
          await delay(10);
        }
        return assert.fail("未出现预期的补卡或阶段回执");
      }
      const accepted = await request("alice", "/api/workflows", { prompt: "请深度规划并开发本轮功能。",
        ...(personal ? {} : { requestId: randomUUID() }) });
      assert.equal(accepted.status, personal ? 200 : 202);
      const { flowId } = await accepted.json() as { flowId: string };
      const pending = await until(snapshot => snapshot.requests.some(card => card.flowId === flowId && card.status === "pending"));
      const card = pending.requests.find(item => item.flowId === flowId);
      const flow = pending.flows.find(item => item.id === flowId);
      assert.ok(card && flow);
      assert.equal(flow.requestedBy, personal ? "personal" : "alice");
      assert.equal(flow.status, "running");
      assert.equal(flow.outputs.length, 1);
      assert.equal(card.clarificationOrigin?.phase, "需求澄清");
      assert.deepEqual(card.clarificationOrigin?.request, { id: flow.source.id, version: flow.source.version });
      assert.equal(card.clarificationOrigin?.requirements?.version, 1);
      assert.equal(card.questions[0]?.id, "choice");
      const path = `/api/decisions/${card.id}/answer`;
      if (!personal) {
        assert.equal((await request("bob", path, reply)).status, 403);
        assert.equal((await request("bob", path, { ...reply, githubActor: "alice" })).status, 403);
      }
      assert.equal((await request("alice", path, { wrong: "继续" })).status, 422);
      assert.equal((await request("alice", path, { choice: "密码：模拟输入" })).status, 422);
      const untouched = (await page()).requests.find(item => item.id === card.id);
      assert.equal(untouched?.status, "pending");
      assert.equal(untouched?.answers, undefined);
      assert.equal(prompts.length, 1);
      const other = await request("alice", "/api/workflows", { prompt: "独立占位需求",
        ...(personal ? {} : { requestId: randomUUID() }) });
      assert.equal(other.status, personal ? 200 : 202);
      await until(() => occupied);
      const responses = await Promise.all([request("alice", path, reply), request("alice", path, reply)]);
      assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
      const confirmed = (await page()).requests.find(item => item.id === card.id);
      assert.equal(confirmed?.status, "closed");
      assert.deepEqual(confirmed?.answers, reply);
      assert.equal(prompts.length, 1);
      if (personal) {
        blocker.finish("completed");
      } else {
        // 答复入库时执行位仍被占用。重启后无需再答或新建请求。
        assert.equal((await page()).flows.find(item => item.id === flowId)?.status, "queued");
        await stop();
        server = buildServer();
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        origin = serverOrigin();
      }
      const ready = await until(snapshot => snapshot.flows.some(item => item.id === flowId && item.status === "ready")
        && (!personal || snapshot.flows.every(item => item.status === "ready")));
      assert.equal(ready.flows.length, 2);
      const finished = ready.flows.find(item => item.id === flowId);
      assert.ok(finished);
      assert.equal(prompts.length, 2);
      assert.ok(prompts[1]?.includes(card.id));
      assert.ok(prompts[1]?.includes('"answer":"继续"'));
      assert.ok(!prompts[1]?.includes("不得交付的旧稿"));
      const requirements = finished.outputs.flatMap(output => output.artifacts).find(item => item.kind === "requirements");
      assert.equal(requirements?.sections[0]?.text, "重新准备的正文");
      assert.deepEqual(requirements?.clarificationInputs, [{ cardId: card.id, questionId: "choice" }]);
      assert.equal(ready.requests.filter(item => item.flowId === flowId).length, 1);
      assert.equal((await request("alice", path, reply)).status, 409);
      assert.equal(prompts.length, 2);
      const history = await request("alice", `/api/workflows/${flowId}/history`);
      if (personal) {
        assert.equal(history.status, 401);
        return;
      }
      assert.equal(history.status, 200);
      const { events } = await history.json() as { events: { kind: string; subject?: string }[] };
      assert.equal(events.filter(event => event.kind === "decision.answered" && event.subject === card.id).length, 1);
      assert.equal(events.filter(event => event.kind === "phase.started" && event.subject === "需求澄清").length, 2);
    });
}

function binding489() {
  const phase = phases.find(item => item.artifacts.includes("requirements"));
  assert.ok(phase);
  const flow: Flow = { id: "flow-489", title: "绑定验证", prompt: "核对原委托", requestedBy: "alice",
    source: { id: "request-489", kind: "request", version: 1, upstream: [] }, status: "running", outputs: [] };
  const targets: PhaseTarget[] = [{ kind: "requirements", id: "requirements-489", version: 1, upstream: [] }];
  return { flow, phase, targets };
}

for (const mismatch of ["成员", "委托", "阶段", "版本", "问题", "已结束"] as const) {
  test(`[AC-2] [Issue #489] ${mismatch}绑定变化时拒绝保存和唤醒`, async () => {
    const { flow, phase, targets } = binding489();
    const writes: string[] = [];
    let starts = 0;
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
      store: { load: () => [], save(_id, card) { writes.push(card.status); return true; } },
      startAttempt(options) {
        starts++;
        return { finished: Promise.resolve("completed" as const), close() {}, answerQuestions: () => false,
          output: () => output489(options.outputSchema?.required, "旧稿") };
      },
    });
    const result = inbox.runPhase(flow, phase, targets);
    await setImmediate();
    const card = inbox.snapshot().requests[0];
    assert.ok(card);
    if (mismatch === "成员") flow.requestedBy = "bob";
    if (mismatch === "委托") flow.prompt = "另一轮委托";
    if (mismatch === "阶段") card.session = "另一阶段";
    const target = targets[0];
    const question = card.questions[0];
    assert.ok(target && question);
    if (mismatch === "版本") targets[0] = { ...target, version: 2 };
    if (mismatch === "问题") Object.assign(question, { id: "another" });
    if (mismatch === "已结束") flow.status = "interrupted";
    assert.equal(inbox.submit(card.id, reply, "alice"), 409);
    assert.deepEqual(writes, ["pending"]);
    assert.equal(starts, 1);
    assert.equal(card.answers, undefined);
    await inbox.close();
    assert.equal(await result, "interrupted");
    assert.equal(inbox.submit(card.id, reply, "alice"), 409);
    assert.equal(starts, 1);
  });
}

test("[AC-2] [Issue #489] 补卡确认保存失败可重试，重启后的历史卡不能唤醒原阶段", async () => {
  const { flow, phase, targets } = binding489();
  let persist = false;
  let starts = 0;
  const saved: DecisionCard[] = [];
  const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
    store: { load: () => [], save(_id, card) {
      if (card.status === "closed" && !persist) return false;
      saved.push(structuredClone(card)); return true;
    } },
    startAttempt(options) {
      starts++;
      return { finished: Promise.resolve("completed" as const), close() {}, answerQuestions: () => false,
        output: () => output489(options.outputSchema?.required, starts === 1 ? "旧稿" : "新稿") };
    },
  });
  const result = inbox.runPhase(flow, phase, targets);
  await setImmediate();
  const card = inbox.snapshot().requests[0];
  assert.ok(card);
  assert.equal(inbox.submit(card.id, reply, "alice"), 503);
  await setImmediate();
  assert.equal(starts, 1);
  assert.equal(card.status, "pending");
  assert.equal(card.answers, undefined);
  persist = true;
  assert.equal(inbox.submit(card.id, reply, "alice"), 200);
  assert.deepEqual(await result, phase.fields.map(() => "新稿"));
  assert.equal(starts, 2);
  assert.deepEqual(saved.map(item => item.status), ["pending", "closed"]);
  assert.deepEqual(saved[1]?.answers, reply);
  await inbox.close();
  const previous = saved[0];
  assert.ok(previous);
  const history: DecisionCard[] = [previous, { ...previous, id: randomUUID(), status: "submitted", answers: reply },
    { ...previous, id: randomUUID(), status: "closed" }, { ...previous, id: randomUUID(), status: "expired" },
    { ...previous, id: randomUUID(), status: "uncertain" }];
  const restored = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
    store: { load: () => history, save: () => true }, startAttempt: () => assert.fail("历史卡不得启动模型") });
  assert.deepEqual(restored.snapshot().requests.map(item => item.status), ["expired", "uncertain", "closed", "expired", "uncertain"]);
  for (const item of history) assert.equal(restored.submit(item.id, reply, "alice"), 409);
  assert.equal(restored.snapshot().active, 0);
  await restored.close();
});

for (const outcome of ["原生已答", "关闭未答", "过期", "回执不明", "超时"] as const) {
  test(`[AC-2] [Issue #489] ${outcome}按原生回执处理且不重复补卡`, async t => {
    const { flow, phase, targets } = binding489();
    const attempt = controlledAttempt();
    const id = randomUUID();
    let clear!: () => void;
    let starts = 0;
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
      startAttempt(options) {
        starts++;
        clear = () => options.onEvent({ kind: "question-cleared", requestId: id });
        void setImmediate().then(() => options.onEvent({ kind: "question-requested", requestId: id,
          questions: [{ id: "choice", title: decision489.title, prompt: decision489.prompt,
            allowCustom: true, options: decision489.options }] }));
        return { ...attempt, answerQuestions: () => true,
          output: () => output489(options.outputSchema?.required, "原生阶段正文") };
      },
    });
    t.after(() => inbox.close());
    const result = inbox.runPhase(flow, phase, targets);
    await setImmediate();
    await setImmediate();
    assert.equal(inbox.snapshot().requests[0]?.id, id);
    if (outcome === "原生已答" || outcome === "回执不明") {
      assert.equal(inbox.submit(id, reply), 403);
      assert.equal(inbox.submit(id, reply, flow.requestedBy), 200);
    }
    if (outcome === "原生已答" || outcome === "关闭未答") clear();
    if (outcome === "超时") {
      const queue = createCodexAdmission(1);
      const scheduled = queue.schedule("timeout-489", () => attempt);
      assert.equal(await scheduled.started, true);
      const cancel = codexDeadline(scheduled, 1);
      await delay(10);
      assert.equal(await scheduled.finished, "interrupted");
      cancel();
      queue.close();
    } else attempt.finish(outcome === "回执不明" ? "needs-reconciliation" : "completed");
    const values = await result;
    if (outcome === "原生已答") assert.deepEqual(values, phase.fields.map(() => "原生阶段正文"));
    else assert.equal(values, "interrupted");
    const cards = inbox.snapshot().requests;
    assert.equal(cards.length, 1);
    assert.equal(cards[0]?.id, id);
    assert.equal(cards[0]?.status, outcome === "原生已答" || outcome === "关闭未答" ? "closed"
      : outcome === "回执不明" ? "uncertain" : "expired");
    if (outcome === "关闭未答") assert.equal(cards[0]?.answers, undefined);
    assert.equal(inbox.submit(id, reply), 409);
    assert.equal(starts, 1);
    assert.equal(inbox.snapshot().active, 0);
  });
}

test("GitHub 设备执行保持自动选择，本机模式可独立配置", () => {
  assert.equal(githubExecutionMode({}), "auto");
  assert.equal(githubExecutionMode({ SOULFLOW_GITHUB_EXECUTION_MODE: "local" }), "local");
  assert.throws(() => githubExecutionMode({ SOULFLOW_GITHUB_EXECUTION_MODE: "unknown" }), /auto 或 local/);
});
