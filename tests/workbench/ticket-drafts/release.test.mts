import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { start } from "../../fixtures/workbench/demo.mts";
import { openActivityStore } from "../../../src/audit/store.mts";
import type { Run } from "../../../src/local-dispatch/state.mts";
import type { StoredFlow } from "../../../src/planning/conversation/state.mts";
import type { IntakeBatch } from "../../../src/local-dispatch/intake.mts";
import { draftRoute, draftFile, draftTicket, draftWorkbench, queryDraft } from "./fixtures.mts";

test("AC-5 放行接口拒绝越权和无效请求时不返回批次状态", async t => {
  const { revision, owner, second, reviewer, open } = await draftWorkbench(t);
  const server = await open();
  const tickets = [draftTicket("BASE"), draftTicket("REVIEW", ["BASE"])];
  const saved = await server.post(draftRoute, { revision, tickets }, server.url, owner);
  assert.equal(saved.status, 200);
  const { batchId }: IntakeBatch = await saved.json();
  const intake = `${draftRoute}/${batchId}/intake`;
  const review = { ticket: "REVIEW", action: "review", evidence: [] };
  const post = (body: object, actor = owner) => server.post(intake, body, server.url, actor);
  const queried = await fetch(new URL(intake, server.url), { headers: { authorization: owner } });
  assert.equal(queried.status, 200);
  assert.deepEqual(await queried.json(), { owner: "implementer", batchId, tickets: [
    { id: "BASE", status: "needs-evidence", waitingOn: [] },
    { id: "REVIEW", status: "needs-evidence", waitingOn: ["BASE"] },
  ] });

  async function assertNoBatchState(response: Response, status: number) {
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /"(?:owner|batchId|tickets)"\s*:/);
  }
  const headers = { origin: server.url, "content-type": "application/json" };
  await assertNoBatchState(await fetch(new URL(intake, server.url), {
    method: "POST", headers, body: JSON.stringify(review),
  }), 401);
  await assertNoBatchState(await post(review, reviewer), 403);
  await assertNoBatchState(await post(review, second), 404);
  await assertNoBatchState(await server.post(`${draftRoute}/${randomUUID()}/intake`, review, server.url, owner), 404);

  const invalidTicket = await post({ ...review, ticket: "UNKNOWN" });
  assert.equal(invalidTicket.status, 422);
  assert.deepEqual(await invalidTicket.json(), { error: "请选择本批次工单。" });
  const invalidAction = await post({ ...review, action: "invalid" });
  assert.equal(invalidAction.status, 422);
  assert.deepEqual(await invalidAction.json(), { error: "请选择有效操作。" });
  await assertNoBatchState(await fetch(new URL(intake, server.url), {
    method: "POST", headers: { ...headers, authorization: owner }, body: "{",
  }), 400);
  const denied = await post({ ticket: "REVIEW", action: "approve" });
  assert.equal(denied.status, 409);
  assert.deepEqual(await denied.json(), { error: "该工单当前无法授权放行。" });
});

test("AC-5 AC-7 复核拒绝可回读且无法授权派发，已获准工单正常执行", async t => {
  const { revision, repository, owner, second, members, database } = await draftWorkbench(t);
  const flowId = randomUUID();
  const batchId = randomUUID();
  const plan = { id: `${flowId}/development-plan`, kind: "development-plan" as const, version: 1, upstream: [],
    sections: [{ title: "开发计划", text: "可正常启动的核验工单" }] };
  const store = openActivityStore(database);
  try {
    assert.ok(store.checkpoint<StoredFlow>("flows").save(flowId, { flow: {
      id: flowId, title: "合法核验", prompt: "核对已有资料", requestedBy: "implementer", status: "ready",
      source: { id: `${flowId}/request`, kind: "request", version: 1, upstream: [] },
      outputs: [
        { title: "需求澄清", artifacts: [{ id: `${flowId}/requirements`, kind: "requirements", version: 1, upstream: [],
          sections: [{ title: "验收条件", text: "AC-1 引用已有资料" }] }] },
        { title: "开发文档", artifacts: [plan] },
      ],
    } }));
    assert.ok(store.checkpoint<Run>("dispatch").save(batchId, {
      id: batchId, flowId, plan: { id: plan.id, version: plan.version }, revision, kind: "report", status: "ready",
      jobs: [{ id: "T1", title: "核验已有资料", criteria: ["AC-1"], instructions: "检查给定材料",
        sources: [draftFile], dependsOn: [], status: "queued" }],
    }));
  } finally { store.close(); }
  let reviews = 0;
  let executions = 0;
  let githubWrites = 0;
  const open = () => start(t, [repository, () => assert.fail("核验启动不应重新规划")], { members, issueTracker: {
    repo: "fixture/workbench",
    async candidates() { return []; },
    async account() { return "implementer"; },
    async read() { return assert.fail("草稿不应查询远端工单"); },
    async assign() { githubWrites += 1; },
    creation: {
      async create() { githubWrites += 1; return githubWrites; },
      async findCreated() { return []; },
    },
  },
  async ticketSourceReviewer() {
    reviews += 1;
    return JSON.stringify({ status: "pass", summary: "核对指定源码",
      evidence: [{ ref: `repo:${draftFile}`, quote: "此引文不存在于已提交的源码中" }],
    });
  },
  dispatchAdapters: {
    execute() {
      executions += 1;
      return { finished: Promise.resolve("completed" as const), close() {},
        output: () => JSON.stringify({ report: `已检查 ${draftFile}` }) };
    },
  } }, database);
  let server = await open();
  assert.equal((await fetch(new URL("/api/github/issues", server.url), { headers: { authorization: owner } })).status, 200);
  const post = (path: string, body: object) => server.post(path, body, server.url, owner);
  const dispatchRoute = (id: string) => `/api/workflows/${id}/local-dispatch/start`;
  const receiptDb = new DatabaseSync(database, { readOnly: true });
  t.after(() => receiptDb.close());
  const sideEffects = () => receiptDb.prepare(`SELECT kind, COUNT(*) AS total FROM activity_events
    WHERE kind IN ('dispatch.started', 'github.issue', 'github.selection', 'remote.code')
    GROUP BY kind ORDER BY kind`).all();
  const baseline = sideEffects();
  assert.equal(baseline.some(row => row.kind === "dispatch.started"), false);
  const draft = { revision, tickets: [draftTicket("BASE"), draftTicket("DRAFT", ["BASE"])] };
  const saved = await post(draftRoute, draft);
  assert.equal(saved.status, 200);
  const { batchId: draftId, tickets }: IntakeBatch = await saved.json();
  const criterion = tickets.find(ticket => ticket.id === "DRAFT")?.criteria[0];
  assert.ok(criterion);
  const intake = `${draftRoute}/${draftId}/intake`;
  const review = { ticket: "DRAFT", action: "review", evidence: [{
    criterion: criterion.id, procedure: `读取该提交中的 ${draftFile}，核对导出语句`, expected: "源码包含 export {};",
  }] };
  const approve = { ticket: "DRAFT", action: "approve" };

  function assertNoSideEffects() {
    assert.equal(executions, 0);
    assert.equal(githubWrites, 0);
    assert.deepEqual(sideEffects(), baseline);
  }

  async function assertDraftCannotDispatch() {
    assert.equal((await post(dispatchRoute(draftId), { id: draftId })).status, 404);
    assert.equal((await post(dispatchRoute(flowId), { id: draftId })).status, 409);
    assertNoSideEffects();

    const reviewsBefore = reviews;
    const rejected = await post(intake, review);
    assert.equal(rejected.status, 422);
    assert.equal(reviews, reviewsBefore + 2);
    const reason = "工单复核未取得有效结果，可以补齐材料后重试。";
    const receipt = {
      owner: "implementer", batchId: draftId, tickets: [
        { id: "BASE", status: "needs-evidence", waitingOn: [] },
        { id: "DRAFT", status: "needs-evidence", waitingOn: ["BASE"], problem: reason },
      ],
    };
    assert.deepEqual(await rejected.json(), { ...receipt, error: reason });
    const queried = await fetch(new URL(intake, server.url), { headers: new Headers([["authorization", owner]]) });
    assert.equal(queried.status, 200);
    assert.deepEqual(await queried.json(), receipt);
    assertNoSideEffects();

    const denied = await post(intake, approve);
    assert.equal(denied.status, 409);
    assert.deepEqual(await denied.json(), { error: "该工单当前无法授权放行。" });
    assert.equal(reviews, reviewsBefore + 2);
    assertNoSideEffects();

    for (const field of ["owner", "approved", "dispatch", "status"]) {
      assert.equal((await post(draftRoute, { ...draft, [field]: "approved" })).status, 422);
      assertNoSideEffects();
    }
    assert.equal((await server.post(intake, approve, server.url, second)).status, 404);
    assertNoSideEffects();

    const remaining = await queryDraft(server, revision, "DRAFT", owner);
    assert.equal(remaining.status, 200);
    assert.equal((await remaining.json()).ticket.status, "pending-review");
  }
  await assertDraftCannotDispatch();
  await server.close();
  server = await open();
  await assertDraftCannotDispatch();

  assert.equal((await post(dispatchRoute(flowId), { id: batchId })).status, 200);
  for (let attempt = 0; attempt < 100 && executions === 0; attempt++) await delay(15);
  assert.equal(executions, 1);
  assert.equal(githubWrites, 0);
  const recorded = sideEffects();
  assert.equal(recorded.find(row => row.kind === "dispatch.started")?.total, executions);
  assert.deepEqual(recorded.filter(row => row.kind !== "dispatch.started"), baseline);
});

test("AC-8 保存和查询草稿前后仍可提交原对话及重送同一请求标识", async t => {
  const { revision, owner, open } = await draftWorkbench(t);
  const server = await open();
  const workflow = (input: object) => server.post("/api/workflows", input, server.url, owner);
  async function legacy(prompt: string) {
    const response = await workflow({ prompt });
    assert.equal(response.status, 200);
    assert.match((await response.json()).flowId, /^[a-f0-9-]{36}$/);
  }
  await legacy("草稿操作前发送的需求");
  const save = await server.post(draftRoute, { revision, tickets: [draftTicket("ONE")] }, server.url, owner);
  assert.equal(save.status, 200);
  assert.equal((await queryDraft(server, revision, "ONE", owner)).status, 200);
  await legacy("草稿操作后发送的需求");
  const input = { prompt: "可以重送的需求", requestId: randomUUID() };
  const queued = await workflow(input);
  assert.equal(queued.status, 202);
  const receipt = await queued.json();
  assert.match(receipt.flowId, /^[a-f0-9-]{36}$/);
  const replay = await workflow(input);
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).flowId, receipt.flowId);
});
