import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, } from "../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, } from "../../src/planning/conversation/flow.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { type Claim, createIssueDispatch } from "../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { readGitHubSelection } from "../../src/planning/github-selection.mts";
import { available, makeIssue, readable, up } from "./fixtures/batch.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../../src/workbench/issue/publication.mts";

test("建单响应丢失后，重启只查询原请求，确认编号后直接回读", async () => {
  const batch = { id: "batch", flowId: "flow", actor: "member", planId: "plan", version: 1, base: "a".repeat(40),
    drafts: [{ id: "T1", title: "已审核工单", body: "按原范围实施并验证。", dependsOn: [] }] };
  const receipts = new Map<string, IssuePublication>();
  const reopen = () => createPlannedIssuePublication({
    load: () => structuredClone([...receipts.values()]),
    save(key, receipt) { receipts.set(key, structuredClone(receipt)); return true; },
  });
  const issue = makeIssue(10);
  const signal = new AbortController().signal;
  let account = "login";
  let creates = 0;
  let matches: number[] = [];
  const queries: unknown[][] = [];
  const reads: number[] = [];
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => account, candidates: async () => [],
    read: async number => { reads.push(number); return structuredClone(issue); },
    assign: async () => assert.fail("建单回读不得认领"),
    creation: {
      async create({ title, body }) {
        creates++;
        assert.equal(receipts.size, 1);
        Object.assign(issue, { title, body });
        throw Error("写入后响应丢失");
      },
      async findCreated(marker, login, since) { queries.push([marker, login, since]); return matches; },
    },
    delivery: {
      checkout: async () => assert.fail("不得执行"), find: async () => undefined, publish: async () => assert.fail("不得发布 PR"),
    },
  };
  await assert.rejects(reopen()(batch, tracker, signal), /响应丢失/);
  const [reserved] = receipts.values();
  assert.ok(reserved);
  assert.equal(reserved.number, undefined);
  const marker = `<!-- souflow-issue:${reserved.key} -->`;
  assert.ok(issue.body.endsWith(marker));
  const originalQuery = [marker, account, new Date(reserved.preparedAt - 86_400_000).toISOString()];
  const resume = reopen();
  await assert.rejects(resume({ ...batch, version: 2 }, tracker, signal), /与授权内容不一致/);
  account = "other-login";
  await assert.rejects(resume(batch, tracker, signal), /与授权内容不一致/);
  account = "login";
  assert.deepEqual(queries, []);
  await assert.rejects(resume(batch, tracker, signal), /尚未找到唯一回执/);
  assert.deepEqual(queries, [originalQuery]);
  assert.deepEqual(reads, []);
  matches = [issue.number];
  const recovered = await resume(batch, tracker, signal);
  assert.equal(recovered.get("T1")?.number, issue.number);
  assert.equal(receipts.get(reserved.key)?.number, issue.number);
  await reopen()(batch, tracker, signal);
  assert.deepEqual(queries, [originalQuery, originalQuery]);
  assert.deepEqual(reads, [issue.number, issue.number]);
  assert.equal(creates, 1);
});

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

test("认领成功但提交状态保存失败时可在原进程续办", async t => {
  for (const failHold of [false, true]) await t.test(failHold ? "补偿也写入失败" : "仅最终状态写入失败", async () => {
    const flow = await readyQualityFlow();
    flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read", repo: "a/b" } };
    const issue = makeIssue(up.number);
    let assignments = 0;
    let reads = 0;
    const tracker: DeliveryTracker = {
      repo: "a/b", account: async () => "login", candidates: async () => [issue],
      read: async () => { reads++; return structuredClone(issue); },
      assign: async (_number, account) => { assignments++; issue.assignees = [account]; },
      delivery: { checkout: async () => assert.fail("本用例只核对认领"),
        find: async () => undefined, publish: async () => assert.fail("无意外发布") },
    };
    const claims = new Map<string, Claim>();
    const dispatch = createIssueDispatch(tracker, {
      load: () => [...claims.values()],
      save(key, value) { claims.set(key, structuredClone(value)); return true; },
    }, async () => assert.fail("不改走核验"), () => true, 0, new Map(), {
      specs: new Map(), pollMs: 60_000, conversation: true,
      prepare: async () => assert.fail("本用例只核对认领"),
    });
    const proposals = new Map<string, IssueProposal>();
    let failFinal = true;
    let failCompensation = failHold;
    const service = createConversationDelivery(dispatch, {
      load: () => [...proposals.values()],
      save(key, value) {
        if (value.status === "submitted" && failFinal) { failFinal = false; return false; }
        if (value.status === "uncertain" && failCompensation) { failCompensation = false; return false; }
        proposals.set(key, structuredClone(value));
        return true;
      },
    }, async (_flow, _plan, candidates) =>
      readGitHubSelection(JSON.stringify({ issues: [up] }), candidates, available, up.criteria, readable),
    passingQualityReview, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, "已固定源码"])));
    try {
      assert.equal(service.begin(flow, "首版"), true);
      await setImmediate();
      const card = service.cards([flow], "member")[0];
      const choice = card?.questions[0]?.options[0]?.label;
      assert.ok(card && choice);
      assert.equal(await service.answer(card.id, "member", { authorization: choice }, [flow]), 503);
      assert.equal(assignments, 1);
      assert.equal(proposals.get(card.id)?.status, failHold ? "authorizing" : "uncertain");
      assert.equal(service.publicationNeedsCheck(card.id, "member"), true);
      const approvedAt = proposals.get(card.id)?.approvedAt;
      const existingReads = reads;
      assert.equal(await service.resumePublication(flow, "member"), 200);
      assert.equal(reads, existingReads + 1);
      assert.equal(assignments, 1);
      assert.equal(proposals.get(card.id)?.approvedAt, approvedAt);
      assert.equal(proposals.get(card.id)?.status, "submitted");
      assert.equal(service.publicationNeedsCheck(card.id, "member"), false);
    } finally {
      await service.close();
      await dispatch.close();
    }
  });
});

test("原发起者当前权限撤回时，旧授权卡不能建单或认领", async () => {
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read", repo: "a/b" } };
  const proposals = new Map<string, IssueProposal>();
  let permitted = true;
  let creates = 0;
  let claims = 0;
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => [],
    read: async () => assert.fail("撤权后不能回读发布结果"),
    assign: async () => assert.fail("撤权后不能指派"),
    creation: { create: async () => assert.fail("撤权后不能建单"), findCreated: async () => [] },
    delivery: { checkout: async () => assert.fail("撤权后不能执行"), find: async () => undefined,
      publish: async () => assert.fail("撤权后不能发布 PR") },
  };
  const service = createConversationDelivery({
    permits: () => permitted, suggest: async () => [],
    async claimApproved() { claims++; },
  }, {
    load: () => [...proposals.values()],
    save(key, value) { proposals.set(key, structuredClone(value)); return true; },
  }, async () => "new", passingQualityReview, async (_revision, paths) =>
    Object.fromEntries(paths.map(path => [path, "已固定源码"])), {
    draft: async () => ({ tickets: [{ id: "T1", title: "已审查工单", instructions: "按原计划验证",
      paths: up.files, dependsOn: [], criteria: up.criteria, validation,
      delivery: { outcome: "原场景通过验收", priorityReason: "独立交付", prerequisites: [] } }], batchAcceptance: [] }),
    async publish() { creates++; return new Map(); },
    connection: () => tracker,
  });
  try {
    assert.equal(service.begin(flow, "首版"), true);
    await setImmediate();
    const card = service.cards([flow], "member")[0];
    const choice = card?.questions[0]?.options[0]?.label;
    assert.ok(card && choice);
    const before = proposals.get(card.id);
    assert.equal(before?.status, "pending");
    permitted = false;
    assert.equal(await service.answer(card.id, "member", { authorization: choice }, [flow]), 409);
    assert.deepEqual(proposals.get(card.id), before);
    assert.equal(creates, 0);
    assert.equal(claims, 0);
  } finally { await service.close(); }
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

test("首次批准和重启续办都等待认领结果保存后才结束关闭", async () => {
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read", repo: "a/b" } };
  const saved = new Map<string, IssueProposal>();
  const calls: unknown[][] = [];
  const issue = makeIssue(up.number);
  let selections = 0;
  function open() {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const service = createConversationDelivery({
      permits: actor => actor === "member", suggest: async () => [issue],
      async claimApproved(id, actor, specs, approval, resume) {
        calls.push([id, actor, structuredClone(specs), structuredClone(approval), resume]);
        await gate;
        throw Error("认领回执待核对");
      },
    }, {
      load: () => structuredClone([...saved.values()]),
      save(id, p) { saved.set(id, structuredClone(p)); return true; },
    }, async (_flow, _plan, candidates) => {
      selections++;
      return readGitHubSelection(JSON.stringify({ issues: [up] }), candidates, available, up.criteria, readable);
    }, passingQualityReview, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, `冻结源码 ${path}`])));
    return { service, release };
  }

  async function closeDuringClaim(run: ReturnType<typeof open>, id: string, operation: Promise<number>, expectedCalls: number) {
    let closed = false;
    const closing = run.service.close().then(() => { closed = true; });
    try {
      await setImmediate();
      assert.equal(calls.length, expectedCalls);
      assert.equal(saved.get(id)?.status, "authorizing");
      assert.equal(closed, false);
    } finally { run.release(); }
    await closing;
    assert.equal(saved.get(id)?.status, "uncertain");
    assert.equal(await operation, 409);
    assert.equal(calls.length, expectedCalls);
  }

  const initial = open();
  assert.equal(initial.service.begin(flow, "首版"), true);
  await setImmediate();
  const card = initial.service.cards([flow], "member")[0];
  const choice = card?.questions[0]?.options[0]?.label;
  assert.ok(card && choice);
  const operation = initial.service.answer(card.id, "member", { authorization: choice }, [flow]);
  const approvedAt = saved.get(card.id)?.approvedAt;
  assert.ok(approvedAt !== undefined);
  await closeDuringClaim(initial, card.id, operation, 1);
  const original = structuredClone(saved.get(card.id));
  const firstClaim = calls[0];
  assert.ok(firstClaim);
  assert.equal(original?.approvedAt, approvedAt);
  assert.deepEqual(firstClaim.slice(0, 2), [card.id, "member"]);
  assert.equal(firstClaim[4], false);

  const resumed = open();
  await closeDuringClaim(resumed, card.id, resumed.service.resumePublication(flow, "member"), 2);
  assert.deepEqual(saved.get(card.id), original);
  assert.deepEqual(calls[1], [...firstClaim.slice(0, 4), true]);
  assert.equal(selections, 1);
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
    assert.equal(service.publicationNeedsCheck("authorized", "other"), false);
    assert.equal(await service.resumePublication({ ...flow, requestedBy: "other" }, "other"), 409);
    assert.equal(saved.get("authorized")?.status, "uncertain");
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
