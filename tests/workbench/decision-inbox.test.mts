import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { WorkbenchSnapshot } from "../../src/workbench/http/options.mts";
import { createWorkbenchSnapshot } from "../../src/workbench/snapshot/page.mts";
import { start } from "./fixtures/demo.mts";
import { randomUUID } from "node:crypto";
import { createDispatchStatus } from "../../src/workbench/snapshot/dispatch.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";

test("[Issue #612] [AC-2] [AC-6] 共享工作台隔离原卡，只有原成员并发答复一次", async t => {
  const keys = { implementer: "a".repeat(32), second: "b".repeat(32) };
  const login = (name: keyof typeof keys) => "Basic " + Buffer.from(name + ":" + keys[name]).toString("base64");
  const id = randomUUID();
  let delivered = 0;
  let interrupt!: () => void;
  let starts = 0;
  const { read, post, url } = await start(t, [process.cwd(), options => {
    starts++;
    let stop!: () => void;
    const finished = new Promise<"interrupted">(resolve => { stop = () => resolve("interrupted"); });
    interrupt = stop;
    queueMicrotask(() => options.onEvent({ kind: "question-requested", requestId: id,
      questions: [{ id: "scope", title: "范围", prompt: "请选择范围", allowCustom: true, options: [] }] }));
    return { finished, close: stop, answerQuestions() { delivered++; return true; }, output: () => undefined };
  }], { members: { implementer: keys.implementer, reviewer: "c".repeat(32), additionalImplementers: { second: keys.second } } });
  const owner = login("implementer");
  const other = login("second");
  assert.ok((await post("/api/workflows", { prompt: "开发导出功能" }, url, owner)).ok);
  for (let i = 0; i < 100 && !(await read(owner)).requests.length; i++) await delay(10);
  assert.equal((await read(owner)).requests[0]?.id, id);
  assert.deepEqual((await read(other)).requests, []);
  const answer = (auth: string, value = "当前页") => post(`/api/decisions/${id}/answer`, { scope: value }, url, auth);
  assert.equal((await answer(other)).status, 403);
  assert.equal((await answer(owner, "")).status, 422);
  assert.equal(delivered, 0);
  assert.deepEqual((await Promise.all([answer(owner), answer(owner)])).map(response => response.status).sort(), [200, 409]);
  assert.equal(delivered, 1);
  assert.deepEqual((await read(other)).requests, []);
  const flow = (await read(owner)).flows[0];
  assert.ok(flow);
  const route = "/api/workflows/" + flow.id;
  const history = async (path: string, authorization: string) => {
    const response = await fetch(url + path, { headers: { authorization } });
    assert.ok(response.ok);
    return response.text();
  };
  for (const path of [route + "/history", "/api/audit"]) {
    assert.match(await history(path, owner), /当前页/);
    assert.doesNotMatch(await history(path, other), /当前页/);
  }
  interrupt();
  for (let i = 0; i < 100 && (await read(owner)).flows[0]?.status !== "interrupted"; i++) await delay(10);
  assert.equal((await read(owner)).flows[0]?.status, "interrupted");
  assert.equal((await post(route + "/resume", {}, url, other)).status, 409);
  assert.equal(starts, 1);
});

test("the decision inbox routes answers to the selected session and records one receipt", async t => {
  const { url, post, read } = await start(t);
  const page = await fetch(url);
  assert.match(await page.text(), /决策收件箱/);
  const [first, second] = (await read()).requests;
  assert.ok(first && second);
  const secondAnswer = ["/api/decisions", second.id, "answer"].join("/");
  const firstAnswer = ["/api/decisions", first.id, "answer"].join("/");
  const answer = { scope: "当前筛选结果" };
  assert.equal((await post(secondAnswer, { language: "TypeScript" })).status, 422);
  assert.equal((await post(secondAnswer, { scope: "所有项目" })).status, 422);
  assert.equal((await post(secondAnswer, answer, "https://example.test")).status, 403);
  const results = await Promise.all([post(secondAnswer, answer), post(secondAnswer, answer)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);

  await delay(130);
  const [unchanged, answered] = (await read()).requests;
  assert.equal(unchanged?.status, "pending");
  assert.equal(answered?.status, "acknowledged");
  assert.deepEqual(answered?.answers, answer);
  assert.deepEqual(answered?.timeline.map(entry => entry.label), [
    "Codex 已发出提问", "已提交回答", "原会话已收到回答",
  ]);
  assert.equal((await post(firstAnswer, { language: " TypeScript ", genre: "" })).status, 422);
  assert.equal((await post(firstAnswer, { language: " TypeScript ", genre: " 经营模拟 " })).status, 200);
  await delay(130);
  assert.deepEqual((await read()).requests[0]?.answers, { language: "TypeScript", genre: "经营模拟" });
});

test("disconnect invalidates question requests and reset prevents stale answers", async t => {
  const { post, read } = await start(t);
  const [first, second] = (await read()).requests;
  assert.ok(first && second);
  const firstPath = ["/api/decisions", first.id].join("/");
  const secondPath = ["/api/decisions", second.id].join("/");
  const scope = { scope: "当前筛选结果" };
  assert.equal((await post(`${firstPath}/disconnect`)).status, 200);
  assert.equal((await post(`${firstPath}/answer`, { language: "Python", genre: "解谜" })).status, 409);
  assert.equal((await post(`${secondPath}/answer`, scope)).status, 200);
  assert.equal((await post(`${secondPath}/disconnect`)).status, 200);
  await delay(130);
  assert.deepEqual((await read()).requests.map(request => request.status), ["expired", "uncertain"]);

  assert.equal((await post("/api/demo/reset")).status, 200);
  assert.equal((await post(`${secondPath}/answer`, scope)).status, 404);
  assert.deepEqual((await read()).requests.map(request => request.status), ["pending", "pending"]);
});

test("advances only the workflow whose clarification was answered", { timeout: 5000 }, async t => {
  const { post, read } = await start(t);
  assert.equal((await post("/api/workflows", { prompt: "项目 A 的游戏" })).status, 200);
  assert.equal((await post("/api/workflows", { prompt: "项目 B 的导出" })).status, 200);
  const { flows, requests } = await read();
  const [a, b] = flows;
  assert.ok(a && b);
  assert.deepEqual(a.outputs.map(output => output.title), ["调研"]);
  const decision = requests.find(card => card.flowId === b.id);
  assert.ok(decision);
  assert.equal((await post(`/api/decisions/${decision.id}/answer`, { scope: "CSV 首版" })).status, 200);
  const deadline = Date.now() + 2000;
  let snapshot = await read();
  while (snapshot.flows[1]?.status !== "ready" && Date.now() < deadline) {
    await delay(30);
    snapshot = await read();
  }
  assert.equal(snapshot.flows[0]?.status, "running");
  assert.equal(snapshot.flows[1]?.status, "ready");
  assert.deepEqual(snapshot.flows[1]?.outputs.map(output => output.title), ["调研", "需求澄清", "技术选型", "开发文档", "拆单"]);
  assert.match(snapshot.flows[1]?.outputs[3]?.artifacts[0]?.sections[0]?.text ?? "", /CSV 首版/);
  assert.equal(snapshot.requests.find(card => card.flowId === a.id)?.status, "pending");
});

test("rejects a new workflow when existing Codex sessions have filled capacity", async t => {
  const { post, read } = await start(t, [process.cwd(), () => {
    let close!: () => void;
    const finished = new Promise<"interrupted">(resolve => { close = () => resolve("interrupted"); });
    return { finished, close, answerQuestions: () => false, output: () => undefined };
  }], { limits: { codex: 2, demo: 24 } });
  for (let session = 0; session < 2; session += 1) {
    assert.equal((await post("/api/sessions", { prompt: `澄清会话 ${session}` })).status, 200);
  }
  assert.equal((await post("/api/workflows", { prompt: "开发一个游戏" })).status, 409);
  const capacity = await post("/api/sessions", { prompt: "超出配置的会话" });
  assert.equal(capacity.status, 409);
  assert.match((await capacity.json()).error, /已有 2 条会话进行中/);
  assert.deepEqual((await read()).flows, []);
});

test("[Issue #483] [AC-2] 只为预期交付的新会话解释计划读取失败", async t => {
  const { initial } = await startPlanningPair(t);
  const { sources, flows } = planningSources(initial);
  const flow = flows[0];
  assert.ok(flow);
  const page = createWorkbenchSnapshot({ ...sources, issuePlanning: { cards: () => [], statuses: () => [] } });
  flow.status = "ready";
  flow.project = { github: { status: "read", repo: "a/b" },
    plan: { status: "unavailable", path: "docs/plan.md", readFailure: "missing" } };
  const problem = () => page().flows[0]?.selectionPlanProblem;
  for (const prompt of ["请实际开发。", "执行 #123", "修复导出按钮", "请推进工单 #1", "请开发一个按钮，按钮名是『只规划』。"]) {
    flow.prompt = prompt;
    assert.equal(problem(), "missing", prompt);
  }
  assert.equal(createWorkbenchSnapshot(sources)().flows[0]?.selectionPlanProblem, undefined);
  for (const prompt of ["只规划，不开发。", "整理会议记录。", "只调研开发工具。", "介绍现有开发计划",
    "请解释「请开发一个按钮」这句话。", "解释『请推进工单 #1』。", "请不要推进工单 #1。"]) {
    flow.prompt = prompt;
    assert.equal(problem(), undefined, prompt);
  }
  flow.prompt = "请实际开发。";
  delete flow.project.plan.readFailure;
  assert.equal(problem(), undefined);
});

async function startPlanningPair(t: TestContext) {
  const { url, post } = await start(t);
  const prompts = ["项目 A 的游戏", "项目 B 的导出"];
  const created = await Promise.all(prompts.map(prompt => post("/api/workflows", { prompt })));
  for (const response of created) assert.equal(response.status, 200);

  async function read(): Promise<WorkbenchSnapshot> {
    const response = await fetch(`${url}/api/decisions`);
    assert.equal(response.status, 200);
    return response.json();
  }

  const initial = await read();
  assert.equal(initial.flows.length, 2);
  const [a, b] = prompts.map(prompt => initial.flows.find(flow => flow.prompt === prompt));
  assert.ok(a && b && a.id !== b.id);
  const cardA = initial.requests.find(card => card.flowId === a.id);
  const cardB = initial.requests.find(card => card.flowId === b.id);
  assert.ok(cardA && cardB && cardA.id !== cardB.id);
  return { initial, a, b, cardA, cardB, read, post };
}

function planningSources(page: WorkbenchSnapshot, requests = page.requests) {
  // 去掉 HTTP 响应中的派生统计，确保再次调用生产入口时必须重新计算。
  const flows = page.flows.map(({ planningQuestions: _counts, ...flow }) => flow);
  let reads = 0;
  const sources = {
    flows: { list: () => flows },
    inbox: { snapshot() {
      reads += 1;
      return { mode: "demo" as const, requests };
    } },
    replanFeedback: () => undefined,
    inputLimits: page.inputLimits,
    acceptanceNoteMaxLength: page.acceptanceNoteMaxLength,
  } satisfies Parameters<typeof createWorkbenchSnapshot>[0];
  return { sources, flows, reads: () => reads };
}

test("[Issue #612] [AC-6] 共享目录不带出其他实施成员的答复副本和历史卡号", async t => {
  const { initial, cardA } = await startPlanningPair(t);
  const { sources, flows } = planningSources(initial);
  const flow = flows.find(item => item.id === cardA.flowId);
  assert.ok(flow);
  flow.requestedBy = "alice";
  flow.clarifications = [{ question: "范围", answer: "原成员答复", cardId: cardA.id, questionId: "scope" }];
  const page = createWorkbenchSnapshot(sources);
  const read = (login: string) => JSON.stringify(page({ id: "implementer", label: login, login }));
  assert.match(read("alice"), /原成员答复/);
  assert.doesNotMatch(read("bob"), /原成员答复/);
  assert.equal(read("bob").includes(cardA.id), false);
  const monitor = createDispatchMonitor("本机");
  const status = createDispatchStatus({ flows: sources.flows, monitor, dispatch: { reviews: () => [], list: () => [] },
    localCodex: { snapshot: () => ({ capacity: 1, queued: 0, active: 0 }) } });
  const session = monitor.begin({ title: "原目标", task: "调研", flowId: flow.id });
  session.connected("private-thread");
  const sessions = (login: string) => JSON.stringify(status({ id: "implementer", label: login, login }));
  assert.match(sessions("alice"), /private-thread/);
  assert.doesNotMatch(sessions("bob"), /原目标|private-thread/);
  session.finish("completed");
  assert.match(sessions("alice"), /private-thread/);
  assert.doesNotMatch(sessions("bob"), /原目标|private-thread/);
});

function assertPlanningCounts(page: WorkbenchSnapshot, flowId: string, cards: number, questions: number, pendingCards: number) {
  const flow = page.flows.find(item => item.id === flowId);
  assert.ok(flow);
  assert.deepEqual(flow.planningQuestions, { cards, questions, pendingCards });
  for (const count of Object.values(flow.planningQuestions)) {
    assert.ok(Number.isInteger(count) && count >= 0);
  }
}

test("[AC-1] [Issue #557] projects planning counts without changing flows, cards or request order", async t => {
  const { initial, a, b } = await startPlanningPair(t);
  const { sources, flows, reads } = planningSources(initial);
  const original = structuredClone({ flows, requests: initial.requests });
  const snapshot = createWorkbenchSnapshot(sources);
  assert.equal(reads(), 0);
  for (let call = 1; call <= 2; call += 1) {
    const page: WorkbenchSnapshot = snapshot();
    assert.equal(reads(), call);
    assertPlanningCounts(page, a.id, 1, 1, 1);
    assertPlanningCounts(page, b.id, 1, 1, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(page.flows)), initial.flows);
    assert.deepEqual(page.requests, original.requests);
    assert.deepEqual({ flows, requests: initial.requests }, original);
  }
});

test("[AC-2] [Issue #557] answering B changes only its pending count across consecutive HTTP reads", { timeout: 5000 }, async t => {
  const { initial, a, b, cardA, cardB, post, read } = await startPlanningPair(t);
  assertPlanningCounts(initial, a.id, 1, 1, 1);
  assertPlanningCounts(initial, b.id, 1, 1, 1);
  assert.equal(cardA.status, "pending");
  assert.equal(cardB.status, "pending");
  const answer = { scope: "CSV 首版" };
  assert.equal((await post(`/api/decisions/${cardB.id}/answer`, answer)).status, 200);
  const deadline = Date.now() + 2000;
  let page = await read();
  while (page.requests.find(card => card.id === cardB.id)?.status !== "acknowledged") {
    assert.ok(Date.now() < deadline, "等待 B 的答复回执超时");
    await delay(30);
    page = await read();
  }
  for (const current of [page, await read(), await read()]) {
    assertPlanningCounts(current, a.id, 1, 1, 1);
    assertPlanningCounts(current, b.id, 1, 1, 0);
    assert.equal(current.requests.find(card => card.id === cardA.id)?.status, "pending");
    const answered = current.requests.find(card => card.id === cardB.id);
    assert.equal(answered?.status, "acknowledged");
    assert.deepEqual(answered?.answers, answer);
  }
});

test("[AC-2] [Issue #557] counts first occurrences per flow and excludes unrelated and appended cards", async t => {
  const { initial, a, b, cardA } = await startPlanningPair(t);
  assert.equal(cardA.clarificationOrigin, undefined);
  const [question] = cardA.questions;
  assert.ok(question);
  const pair = { ...cardA, questions: [question, { ...question, id: "second" }] };
  const { flowId: _flowId, ...unassigned } = cardA;
  const approval = { ...cardA, id: "approval", kind: "github-authorization" as const };
  const review = { ...cardA, id: "review", kind: "code-review" as const };
  const requests: WorkbenchSnapshot["requests"] = [
    pair, structuredClone(pair), { ...cardA, status: "closed" },
    { ...unassigned, id: "unassigned" }, { ...cardA, id: "unknown", flowId: "missing-flow" },
    { ...approval, id: "inbox-approval" }, { ...review, id: "inbox-review" },
  ];
  const { sources, flows, reads } = planningSources(initial, requests);
  const original = structuredClone({ flows, requests });
  const appended = [approval, review];
  const snapshot = createWorkbenchSnapshot({
    ...sources, issueAmendments: { cards: () => appended },
  });
  const first = snapshot();
  assertPlanningCounts(first, a.id, 1, 2, 1);
  assertPlanningCounts(first, b.id, 0, 0, 0);
  assert.deepEqual(first.requests, [...original.requests, ...appended]);
  assert.deepEqual(snapshot(), first);
  assert.equal(reads(), 2);
  assert.deepEqual({ flows, requests }, original);

  requests.push({ ...cardA, id: "same-question-new-card" }, { ...cardA, flowId: b.id });
  const next = snapshot();
  assert.equal(reads(), 3);
  assertPlanningCounts(next, a.id, 2, 3, 2);
  assertPlanningCounts(next, b.id, 1, 1, 1);
  assertPlanningCounts(first, a.id, 1, 2, 1);
  assertPlanningCounts(first, b.id, 0, 0, 0);
  assert.deepEqual(next.requests, [...requests, ...appended]);
});

test("[AC-2] [Issue #557] retains questions in every non-pending state without counting them as pending", async t => {
  const { initial, a, b, cardA } = await startPlanningPair(t);
  const requests: WorkbenchSnapshot["requests"] = [];
  const { sources, reads } = planningSources(initial, requests);
  const snapshot = createWorkbenchSnapshot(sources);
  const empty = snapshot();
  assertPlanningCounts(empty, a.id, 0, 0, 0);
  assertPlanningCounts(empty, b.id, 0, 0, 0);
  const statuses = ["closed", "expired", "submitted", "acknowledged", "uncertain"] as const;
  for (const status of statuses) {
    requests[0] = { ...cardA, status };
    const page = snapshot();
    assertPlanningCounts(page, a.id, 1, 1, 0);
    assertPlanningCounts(page, b.id, 0, 0, 0);
    assert.equal(page.requests[0]?.status, status);
  }
  assert.equal(reads(), statuses.length + 1);
});
