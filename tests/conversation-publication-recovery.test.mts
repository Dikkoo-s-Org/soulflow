import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, } from "../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, } from "../src/planning/conversation-flow.mts";
import { createConversationDelivery, type IssueProposal } from "../src/workbench/conversation-delivery.mts";
import { type Claim, createIssueDispatch } from "../src/workbench/issue-dispatch.mts";
import { passingQualityReview, readyQualityFlow, validation } from "./fixtures/planning-quality.mts";
import { makeIssue, up } from "./fixtures/conversation-delivery.mts";

test("认领已写入但回读失败时，重启后续办不会重复指派", async () => {
  const item = makeIssue(10);
  const saved = new Map<string, Claim>();
  let assignments = 0;
  let starts = 0;
  let failRead = false;
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => [],
    read: async () => {
      if (failRead) throw Error("GitHub 回读中断。");
      return structuredClone(item);
    },
    assign: async (_number, account) => {
      assignments++;
      item.assignees = [account];
      failRead = true;
    },
    delivery: {
      checkout: async () => assert.fail("由夹具提供工作区"),
      find: async () => undefined,
      publish: async () => ({ number: 110, url: "https://github.com/a/b/pull/110", state: "OPEN" }),
    },
  };
  const dispatcher = () => createIssueDispatch(tracker, {
    load: () => [...saved.values()], save(id, item) { saved.set(id, structuredClone(item)); return true; },
  }, async () => assert.fail("不得进入核验"), () => true, 1, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000,
    prepare: async ({ branch }) => {
      starts++;
      return { workspace: "fixture", branch, base: "main", head: "a".repeat(40) };
    },
  });
  const approved = new Map([[item.number, { instructions: "已确认。", files: up.files, dependsOn: [], issueRevision: issueRevision(item) }]]);
  const authorization = { flowId: "flow", planId: "plan", version: 1 };
  const initial = dispatcher();
  try {
    await assert.rejects(initial.claimApproved("batch", "member", approved, authorization, true), /待核对/);
    assert.equal(saved.get("10")?.claimUncertain, true);
    assert.equal(starts, 0);
  } finally { await initial.close(); }
  failRead = false;
  const resumed = dispatcher();
  try {
    await assert.rejects(resumed.claimApproved("other-batch", "member", approved, authorization, true), /变化/);
    await resumed.claimApproved("batch", "member", approved, authorization, true);
    await setImmediate();
    assert.equal(assignments, 1);
    assert.equal(starts, 1);
    assert.equal(saved.get("10")?.pull?.number, 110);
  } finally { await resumed.close(); }
});

test("Issue 正文超出回读上限时不生成授权卡，原计划仍可修订", async () => {
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => [],
    read: async () => assert.fail("未授权不得回读创建结果"),
    assign: async () => assert.fail("未授权不得认领"),
    creation: { create: async () => assert.fail("未授权不得建单"), findCreated: async () => [] },
    delivery: {
      checkout: async () => assert.fail("不得执行"), find: async () => undefined, publish: async () => assert.fail("不得发布"),
    },
  };
  const saved = new Map<string, IssueProposal>();
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [], claimApproved: async () => assert.fail("不得派发"),
  }, { load: () => [...saved.values()], save(id, proposal) { saved.set(id, structuredClone(proposal)); return true; } },
  async () => "new", async () => assert.fail("无效草稿不得进入复核"), async () => ({}), {
    draft: async () => ({ batchAcceptance: [], tickets: [{ id: "T1", title: "过长工单", instructions: "说明".repeat(1_000),
      paths: up.files, dependsOn: [], criteria: up.criteria,
      delivery: { outcome: "用户完成一次确认", priorityReason: "完成核心流程", prerequisites: [] },
      validation: Array.from({ length: 10 }, (_, i) => ({
        criterion: `AC-${i + 1}`, procedure: "验证".repeat(250), expected: "结果".repeat(150),
      })) }] }),
    publish: async () => assert.fail("未授权不得发布"), connection: () => tracker,
  });
  try {
    assert.equal(service.begin(flow, "首版"), true);
    await setImmediate();
    assert.equal(service.cards([flow], "member").length, 0);
    assert.match(service.statuses([flow], "member")[0]?.error ?? "", /T1.*正文/);
    assert.equal(service.locks(flow.id), false);
    assert.equal(service.begin(flow, "首版", true), true);
  } finally { await service.close(); }
});

test("旧待授权的新建工单续办前需要重新拆单，已授权回执仍可核对", async () => {
  const flow = await readyQualityFlow();
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const previous = { id: "old", flowId: flow.id, actor: "member", planId: plan.id, version: plan.version, base: "a".repeat(40),
    items: [], drafts: [{ id: "T1", title: "旧草稿", instructions: "旧执行范围", paths: up.files,
      dependsOn: [], criteria: up.criteria, validation }], status: "pending" as const, createdAt: 1 };
  const saved = new Map<string, IssueProposal>([[previous.id, previous], ["authorized", {
    ...previous, id: "authorized", status: "authorizing", approvedAt: 2,
  }]]);
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [], claimApproved: async () => assert.fail("旧草稿不能触发重派"),
  }, { load: () => [...saved.values()], save(id, proposal) { saved.set(id, structuredClone(proposal)); return true; } },
  async () => [], passingQualityReview, async () => ({}));
  try {
    assert.deepEqual(service.cards([flow], "member"), []);
    assert.equal(saved.get(previous.id)?.status, "uncertain");
    assert.match(saved.get(previous.id)?.error ?? "", /旧工单缺少逐单拆分依据/);
    assert.equal(saved.get("authorized")?.approvedAt, 2);
    assert.deepEqual(saved.get("authorized")?.drafts, previous.drafts);
    assert.equal(service.publicationNeedsCheck("authorized", "member"), true);
  } finally { await service.close(); }
});

test("已保留到其他批次的 Issue 不会占满选单窗口", async () => {
  const marker = `<!-- souflow-issue:${"a".repeat(64)} -->`;
  const items = Array.from({ length: 10 }, (_, index) => makeIssue(index + 1, index < 8 ? marker : "可认领。"));
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => items,
    read: async number => { const item = items[number - 1]; assert.ok(item); return item; },
    assign: async () => assert.fail("选单不得认领"),
    delivery: {
      checkout: async () => assert.fail("不得执行"), find: async () => undefined, publish: async () => assert.fail("不得发布"),
    },
  };
  const github = createIssueDispatch(tracker, { load: () => [], save: () => true }, async () => assert.fail("不得执行"),
    () => true, 1, new Map(), { conversation: true, specs: new Map(), pollMs: 60_000,
      prepare: async () => assert.fail("不得执行") });
  try { assert.deepEqual((await github.suggest()).map(issue => issue.number), [9, 10]); }
  finally { await github.close(); }
});
