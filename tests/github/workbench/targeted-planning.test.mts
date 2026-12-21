import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../../src/audit/store.mts";
import { issueRevision, type IssueDetail, type IssueTracker } from "../../../src/connections/issue-tracker.mts";
import { createConversationFlows, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { loadPlanningCandidates } from "../../../src/workbench/demo-server.mts";
import { declaredDependencies, issueReferences, planningRepositories, requestedIssueNumber } from "../../../src/planning/issue-references.mts";
import type { Selection } from "../../../src/planning/github-selection.mts";
import { createIssueDispatch, type Claim } from "../../../src/workbench/issue/dispatch.mts";
import { createIssueCandidates } from "../../../src/workbench/issue/candidates.mts";
import { passingQualityReview, readyQualityFlow } from "../../fixtures/planning-quality.mts";

const repo = "example/repo";
const issue = (number: number): IssueDetail => ({
  number, state: "OPEN", title: `规划工单 ${number}`, body: "保留原验收", assignees: [], pulls: [],
  url: `https://github.com/${repo}/issues/${number}`,
});

const requestedRepo = "DikkooXie/souflow";
const requestedRows = () => [...Array.from({ length: 8 }, (_, index) => index + 1), 123].map(number => ({
  ...issue(number), url: `https://github.com/${requestedRepo}/issues/${number}`,
  body: number === 123 ? "指定工单正文\n参考 #2\n" + "验收资料".repeat(1000) : `普通工单 ${number}`,
}));

function requestedFixture(rows: IssueDetail[] = requestedRows()) {
  const queries: (number[] | undefined)[] = [];
  const reads: number[] = [];
  const calls = { assign: 0, verify: 0, prepare: 0 };
  const tracker: IssueTracker = {
    repo: requestedRepo,
    async candidates(excluded, allowed) {
      queries.push(allowed && [...allowed]);
      return rows.filter(row => !excluded?.has(row.number) && (!allowed || allowed.has(row.number)));
    },
    async read(number) {
      reads.push(number);
      const row = rows.find(item => item.number === number);
      assert.ok(row);
      return row;
    },
    async account() { return "fixture"; },
    async assign() { calls.assign++; return assert.fail("审批前不得认领"); },
  };
  const audit = openActivityStore();
  const dispatch = createIssueDispatch(tracker, audit.checkpoint<Claim>("github-issues"),
    async () => { calls.verify++; return assert.fail("审批前不得派发"); }, audit.record, 1, new Map(), {
      specs: new Map(), conversation: true, requireQuality: true, executionMode: "local", pollMs: 5000,
      prepare: async () => { calls.prepare++; return assert.fail("审批前不得执行"); },
    });
  return { tracker, audit, dispatch, queries, reads, calls, async close() { await dispatch.close(); audit.close(); } };
}

for (const prompt of ["请开发工单 #123", "继续处理 Issue #123", "请开发 https://github.com/DikkooXie/souflow/issues/123",
  "继续开发 souflow，仅选择并执行已有 GitHub 工单 #123「修复漏选」。不另建或重派其他单。\nAC-1 测试名含 [Issue #123]。运行 npm run check。"]) {
  test(`[AC-1] [Issue #547] 普通受理定向冻结第九张工单并送入选单与复核 ${prompt}`, async () => {
    const fixture = requestedFixture();
    const { tracker, dispatch, audit, queries, reads, calls } = fixture;
    const target = requestedRows().at(-1);
    assert.ok(target);
    const flows = createConversationFlows(async () => "interrupted", 1, audit.record, async flow => {
      const candidates = await loadPlanningCandidates(flow, tracker, dispatch.suggest);
      return { evidence: { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
        github: { status: "read", repo: requestedRepo }, issueCandidates: snapshotIssueCandidates(candidates ?? []) }, planText: "当前计划" };
    }, audit.checkpoint<StoredFlow>("flows"));
    try {
      const requestId = randomUUID();
      const admission = flows.admit(prompt, "member", requestId);
      assert.equal(admission.status, 202);
      assert.deepEqual(flows.admit(prompt, "member", requestId), admission);
      const [admitted] = flows.list();
      assert.ok(admitted);
      assert.equal(admitted.discoveredIssue, undefined);
      assert.equal(audit.readFlowHistory(admitted.id).filter(row => row.kind === "request.submitted").length, 1);
      flows.openQueue(() => true);
      await setImmediate();
      flows.closeQueue();
      await flows.settled();
      assert.deepEqual(queries, []);
      assert.deepEqual(reads, [123]);
      assert.deepEqual(admitted.project?.issueCandidates, snapshotIssueCandidates([target]));
      assert.equal(admitted.project?.issueCandidates?.[0]?.revision, issueRevision(target));
      assert.equal(admitted.discoveredIssue, undefined);
      const flow = await readyQualityFlow(prompt);
      assert.ok(admitted.project);
      flow.project = admitted.project;
      const saved: IssueProposal[] = [];
      const selected: number[][] = [];
      const reviewed: string[][] = [];
      const service = createConversationDelivery(dispatch, {
        load: () => [], save(_id, proposal) { saved.push(structuredClone(proposal)); return true; },
      }, async (_snapshot, _plan, candidates) => {
        selected.push(candidates.map(item => item.number));
        return [{ number: target.number, revision: issueRevision(target), title: target.title, issueText: target.body.slice(0, 3000),
          reason: "明确指定", files: ["src/target.mts"], instructions: "实现指定工单并验证", dependsOn: [],
          criteria: ["AC-1"], validation: [{ criterion: "AC-1", procedure: "运行指定工单检查", expected: "通过检查" }] }];
      }, async (packet, signal) => {
        reviewed.push(packet.tickets.map(ticket => ticket.id));
        return passingQualityReview(packet, signal);
      }, async () => ({ "src/target.mts": "export const target = true;" }), undefined, tracker);
      try {
        assert.equal(service.begin(flow, "当前计划"), true);
        await setImmediate();
        assert.deepEqual(queries, []);
        assert.deepEqual(reads, [123, 123]);
        assert.deepEqual(selected, [[123]]);
        assert.deepEqual(reviewed, [["123"]]);
        assert.deepEqual(saved.find(row => row.status === "reviewing")?.items.map(item => item.number), [123]);
        assert.equal(saved.at(-1)?.status, "pending");
        const [card] = service.cards([flow], "member");
        assert.ok(card);
        assert.equal(card.id, saved.at(-1)?.id);
        assert.match(card.prompt, /^#123 /);
        assert.equal(flow.discoveredIssue, undefined);
        assert.deepEqual(calls, { assign: 0, verify: 0, prepare: 0 });
      } finally { await service.close(); }
    } finally { flows.closeQueue(); await fixture.close(); }
  });
}

test("[AC-2] [Issue #547] 示例、引用、否定、多单、异仓及非法编号均沿用默认八张候选", async () => {
  const fixture = requestedFixture();
  const { tracker, dispatch, queries, reads } = fixture;
  const repositories = planningRepositories(requestedRepo);
  const examples = ["背景资料见 #123", "测试示例：请开发工单 #123", "请开发工单 #123，仅为示例",
    "问题：普通对话可能遗漏目标。\n改动：识别请求。\n不做什么：#123 仅为测试示例。\nAC-1：提交「请开发工单 #123」。",
    "> 请开发工单 #123", "`请开发工单 #123`", "```\n请开发工单 #123\n```", "    请开发工单 #123",
    "\n    请开发工单 #123", " \t请开发工单 #123",
    "请开发工单 #123。仅是测试示例。", "请开发 #123。然后处理 #124", "请开发 #123。请勿执行。",
    "请开发 #123。依赖 other/repo#123", "请开发 #123。参考 Issue 124", "请开发 #123。参考 #0123",
    "请开发工单 #123.5", "请开发 https://github.com/DikkooXie/souflow/issues/123.5",
    "请开发工单 #123，不要实际执行", "请开发工单 #123，这只是测试，不要处理", "请开发工单 #123。参考 #123.5",
    "请开发 #123。\nhttps://github.com/other/repo/issues/123",
    "不要开发 #123", "请勿继续处理 Issue #123", "请开发 #123 和 #2", "请开发 #123、other/repo#2",
    "请开发 #123 https://github.com/other/repo/issues/2", "请开发 https://github.com/other/repo/issues/123",
    "请开发 https://github.com/DikkooXie/souflow/pull/123", "请开发 #0", "请开发 #-1", "请开发 #0123",
    "请开发 #2147483648", "请开发 #123 和 #0", "请开发 #123、#999999999999999999999", "请根据计划开发新功能"];
  try {
    for (const prompt of examples) {
      assert.equal(requestedIssueNumber(prompt, repositories), undefined, prompt);
      const candidates = await loadPlanningCandidates({ prompt }, tracker, dispatch.suggest);
      assert.deepEqual(candidates?.map(item => item.number), [1, 2, 3, 4, 5, 6, 7, 8], prompt);
      assert.equal(queries.at(-1), undefined, prompt);
    }
    assert.equal(reads.includes(123), false);
    assert.deepEqual(declaredDependencies({ ...issue(4), body: "依赖：#2；参考 #3" }), [2]);
    assert.deepEqual(issueReferences("> 依赖：#2", repositories), [{ number: 2, pull: false, dependency: false }]);
  } finally { await fixture.close(); }
});

test("[AC-3] [Issue #547] 定向加载沿用资格检查且读取异常不回退默认清单", async () => {
  const prompt = "请开发工单 #123";
  for (const change of ["missing", "closed", "assigned", "pull", "marked", "foreign", "list-error", "body-error"]) {
    const rows: IssueDetail[] = requestedRows();
    const target = rows.at(-1);
    assert.ok(target);
    if (change === "missing") rows.pop();
    if (change === "closed") target.state = "CLOSED";
    if (change === "assigned") target.assignees = ["someone"];
    if (change === "pull") target.pulls = [{ number: 55, state: "OPEN" } as IssueDetail["pulls"][number]];
    if (change === "marked") target.body = `<!-- souflow-issue:${"a".repeat(64)} -->`;
    if (change === "foreign") target.url = "https://github.com/other/repo/issues/123";
    const fixture = requestedFixture(rows);
    const { tracker, dispatch, queries, calls } = fixture;
    try {
      if (change === "list-error") tracker.candidates = async (_excluded, allowed) => {
        queries.push(allowed && [...allowed]); throw Error("清单不可用");
      };
      if (change === "body-error") tracker.read = async () => { throw Error("正文不可用"); };
      const loading = loadPlanningCandidates({ prompt }, tracker, dispatch.suggest);
      if (change === "missing" || change === "body-error") await assert.rejects(loading, /候选工单正文/);
      else if (change === "list-error") assert.deepEqual((await loading)?.map(row => row.number), [123]);
      else assert.deepEqual(await loading, [], change);
      assert.deepEqual(queries, [], change);
      assert.deepEqual(calls, { assign: 0, verify: 0, prepare: 0 });
    } finally { await fixture.close(); }
  }
});

test("[AC-3] [Issue #547] 自动发现优先且单仓迁移只接受连接提供的仓库映射", async () => {
  const fixture = requestedFixture();
  const { dispatch, tracker, queries } = fixture;
  try {
    const auto = await loadPlanningCandidates({ prompt: "请开发工单 #123", discoveredIssue: { repo: requestedRepo.toLowerCase(), number: 2 } },
      tracker, dispatch.suggest);
    assert.deepEqual(auto?.map(item => item.number), [2]);
    const prompt = "请开发 https://github.com/DikkooXie/souflow/issues/123";
    const mapped = await loadPlanningCandidates({ prompt }, { repo: "previous/souflow", remoteRepo: requestedRepo }, dispatch.suggest);
    assert.deepEqual(mapped?.map(item => item.number), [123]);
    assert.equal(requestedIssueNumber(prompt, planningRepositories("previous/souflow")), undefined);
    assert.deepEqual(queries, []);
    assert.deepEqual(fixture.reads, [2, 123]);
  } finally { await fixture.close(); }
});

test("[AC-3] [Issue #547] 冻结失效或模型越界时禁止换单、建单和进入复核", async () => {
  const target = requestedRows().at(-1);
  assert.ok(target);
  const selection: Selection = { number: 123, title: target.title, revision: issueRevision(target), issueText: target.body,
    reason: "指定工单", instructions: "实施", files: [], dependsOn: [], criteria: [], validation: [] };
  const stale = ["missing", "changed", "wrong-repo", "no-version", "no-body", "body", "title", "truncated"];
  for (const mode of [...stale, "empty", "new", "other", "mixed", "duplicate", "wrong-version"]) {
    const flow = await readyQualityFlow("请开发工单 #123");
    const frozen = snapshotIssueCandidates([target]);
    const [candidate] = frozen;
    assert.ok(candidate);
    if (mode === "no-body") delete candidate.body;
    if (mode === "body") candidate.body = "旧需求";
    if (mode === "title") candidate.title = "其他工单";
    if (mode === "truncated") candidate.truncated = !candidate.truncated;
    flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
      github: { status: "read", repo: mode === "wrong-repo" ? "other/repo" : requestedRepo },
      issueCandidates: mode === "no-version" ? [{ number: 123, title: target.title }] : frozen };
    const saved: IssueProposal[] = [];
    let selections = 0;
    let reviews = 0;
    let claims = 0;
    const service = createConversationDelivery({ permits: () => true,
      async suggest(number) {
        assert.equal(number, 123);
        if (mode === "missing") return [];
        return [mode === "changed" ? { ...target, body: "新版本" } : target];
      },
      async claimApproved() { claims++; return assert.fail("不得认领"); },
    }, { load: () => [], save(_id, proposal) { saved.push(structuredClone(proposal)); return true; } },
    async (_flow, _plan, candidates) => {
      selections++;
      assert.deepEqual(candidates.map(item => item.number), [123]);
      const other = { ...selection, number: 2 };
      if (mode === "new") return "new";
      if (mode === "empty") return [];
      if (mode === "mixed") return [selection, other];
      if (mode === "duplicate") return [selection, selection];
      if (mode === "wrong-version") return [{ ...selection, revision: "过期" }];
      return [other];
    }, async () => { reviews++; return assert.fail("不得复核越界选单"); }, async () => ({}), undefined, { repo: requestedRepo });
    try {
      assert.equal(service.begin(flow, "当前计划"), true);
      await setImmediate();
      assert.equal(saved.at(-1)?.status, "blocked", mode);
      assert.equal(selections, stale.includes(mode) ? 0 : 1, mode);
      assert.equal(reviews, 0, mode);
      assert.equal(claims, 0, mode);
      assert.deepEqual(service.cards([flow], "member"), []);
      assert.ok(service.replanFeedback(flow, "member"));
    } finally { await service.close(); }
  }
});

test("[AC-3] [Issue #547] 重启后重新核实迁移仓库与审批，旧卡不能认领或重复执行", async t => {
  const target = requestedRows().at(-1);
  assert.ok(target);
  const flow = await readyQualityFlow(`请开发 ${target.url}`);
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
    github: { status: "read", repo }, issueCandidates: snapshotIssueCandidates([target]) };
  const saved = new Map<string, IssueProposal>();
  const queries: (number | undefined)[] = [];
  const claimed: number[] = [];
  const open = (mapped: boolean) => {
    const service = createConversationDelivery({
      permits: () => true,
      async suggest(number) { queries.push(number); return [target]; },
      async claimApproved(_id, _actor, specs) { claimed.push(...specs.keys()); },
    }, { load: () => structuredClone([...saved.values()]),
      save(id, proposal) { saved.set(id, structuredClone(proposal)); return true; } },
    async () => [{ number: 123, title: target.title, revision: issueRevision(target), issueText: target.body.slice(0, 3000),
      reason: "指定工单", instructions: "实施原工单", files: ["src/target.mts"], dependsOn: [], criteria: ["AC-1"],
      validation: [{ criterion: "AC-1", procedure: "运行指定工单检查", expected: "通过检查" }] }],
    passingQualityReview, async () => ({ "src/target.mts": "export const target = true;" }), undefined,
    mapped ? { repo, remoteRepo: requestedRepo } : { repo });
    t.after(service.close);
    return service;
  };
  const first = open(true);
  assert.ok(first.begin(flow, "当前计划"));
  await setImmediate();
  const [old] = first.cards([flow], "member");
  assert.ok(old);
  await first.close();
  const approval = { authorization: "授权执行并开草稿 PR" };
  const restored = open(true);
  assert.deepEqual(restored.cards([flow], "member"), []);
  assert.equal(await restored.answer(old.id, "member", approval, [flow]), 409);
  assert.ok(restored.begin(flow, "当前计划"));
  await setImmediate();
  const [second] = restored.cards([flow], "member");
  assert.ok(second);
  assert.notEqual(second.id, old.id);
  await restored.close();
  const lost = open(false);
  assert.deepEqual(lost.cards([flow], "member"), []);
  assert.equal(await lost.answer(second.id, "member", approval, [flow]), 409);
  assert.ok(lost.begin(flow, "当前计划"));
  assert.equal(lost.statuses([flow], "member")[0]?.status, "blocked");
  assert.deepEqual(queries, [123, 123]);
  await lost.close();
  const restart = open(true);
  assert.deepEqual(restart.cards([flow], "member"), []);
  assert.ok(restart.begin(flow, "当前计划", true));
  await setImmediate();
  assert.equal(restart.begin(flow, "当前计划"), false);
  const [fresh] = restart.cards([flow], "member");
  assert.ok(fresh);
  assert.notEqual(fresh.id, old.id);
  assert.deepEqual(queries, [123, 123, 123]);
  assert.equal(await restart.answer(old.id, "member", approval, [flow]), 409);
  assert.deepEqual(claimed, []);
  assert.equal(await restart.answer(fresh.id, "member", approval, [flow]), 200);
  assert.equal(await restart.answer(fresh.id, "member", approval, [flow]), 409);
  assert.deepEqual(claimed, [123]);
});

test("[AC-3] [Issue #547] 重启后的旧建单草稿重试必须重新定向读取原工单", async () => {
  const target = requestedRows().at(-1);
  assert.ok(target);
  const flow = await readyQualityFlow("继续处理 Issue #123");
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
    github: { status: "read", repo: requestedRepo }, issueCandidates: snapshotIssueCandidates([target]) };
  const plan = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "development-plan");
  assert.ok(plan);
  const prior: IssueProposal = { id: randomUUID(), flowId: flow.id, planId: plan.id, version: plan.version,
    actor: "member", base: flow.project.repository?.revision ?? "", status: "uncertain", createdAt: Date.now(), items: [],
    sourceReviewRequired: true, drafts: [{ id: "old", title: "旧草稿", instructions: "旧计划", paths: ["src/old.mts"],
      dependsOn: [], criteria: [], validation: [] }] };
  const saved: IssueProposal[] = [];
  const queries: (number | undefined)[] = [];
  const service = createConversationDelivery({ permits: () => true,
    async suggest(number) { queries.push(number); return []; },
    async claimApproved() { return assert.fail("旧草稿不得认领"); },
  }, { load: () => [prior], save(_id, proposal) { saved.push(structuredClone(proposal)); return true; } },
  async () => assert.fail("目标不可用不得选单"), async () => assert.fail("不得复核旧草稿"), async () => ({}),
  undefined, { repo: requestedRepo });
  try {
    assert.equal(service.begin(flow, "当前计划", true), true);
    await setImmediate();
    assert.deepEqual(queries, [123]);
    assert.equal(saved.at(-1)?.status, "blocked");
    assert.notEqual(saved.at(-1)?.id, prior.id);
    assert.equal(saved.at(-1)?.drafts, undefined);
    assert.deepEqual(service.cards([flow], "member"), []);
  } finally { await service.close(); }
});

test("[AC-1] [Issue #600] 五次同号预读只查一次正文，列表滞后不影响结果，调用者快照独立", async t => {
  const a = requestedFixture(), b = requestedFixture();
  t.after(a.close);
  t.after(b.close);
  a.tracker.candidates = async () => { a.queries.push(undefined); return []; };
  const load = (fixture = a, number = 123) =>
    loadPlanningCandidates({ prompt: `开发 #${number}` }, fixture.tracker, fixture.dispatch.suggest);
  const [group, other, second] = await Promise.all([
    Promise.all(Array.from({ length: 5 }, () => load())), load(a, 2), load(b),
  ]);
  assert.deepEqual(group.map(rows => rows?.[0]?.number), [123, 123, 123, 123, 123]);
  assert.equal(other?.[0]?.number, 2);
  assert.equal(second?.[0]?.number, 123);
  assert.deepEqual(a.reads, [123, 2]);
  assert.deepEqual(b.reads, [123]);
  const first = group[0]?.[0];
  assert.ok(first);
  first.assignees.push("changed");
  assert.deepEqual(group[1]?.[0]?.assignees, []);
  assert.equal((await load())?.[0]?.number, 123);
  assert.deepEqual(a.reads, [123, 2, 123]);
  assert.deepEqual(a.queries, []);
  assert.deepEqual(b.queries, []);
});

test("[AC-2] [Issue #600] 读取失败清理在途记录，审批取证不复用同时发起的预读", async t => {
  const fixture = requestedFixture();
  t.after(fixture.close);
  const { tracker, dispatch, queries } = fixture;
  let count = 0;
  let started!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  tracker.read = async number => {
    const call = ++count;
    if (call === 2) started();
    await setImmediate();
    if (call === 1) throw Error("暂不可读");
    return { ...issue(number), url: `https://github.com/${requestedRepo}/issues/${number}`, body: String(call) };
  };
  const load = () => loadPlanningCandidates({ prompt: "开发 #123" }, tracker, dispatch.suggest);
  await Promise.all([assert.rejects(load(), /候选工单正文/), assert.rejects(load(), /候选工单正文/)]);
  assert.equal(count, 1);
  const prefetch = load();
  await reading;
  const [early, fresh, another] = await Promise.all([prefetch, dispatch.suggest(123), dispatch.suggest(123)]);
  assert.equal(early?.[0]?.body, "2");
  assert.equal(fresh[0]?.body, "3");
  assert.equal(another[0]?.body, "4");
  assert.deepEqual(queries, []);
});

test("[AC-2] [Issue #600] 读取中途关闭连接后不再交付冻结资料或发起新请求", async t => {
  const fixture = requestedFixture();
  t.after(fixture.close);
  const { tracker, reads } = fixture;
  const controller = new AbortController();
  const { suggest } = createIssueCandidates(tracker, new Map(), controller.signal, { conversation: true });
  const read = tracker.read;
  tracker.read = async number => {
    const response = await read(number);
    controller.abort();
    return response;
  };
  const load = () => suggest(123, "freeze");
  assert.deepEqual(await Promise.all([load(), load(), suggest(123)]), [[], [], []]);
  assert.deepEqual(await load(), []);
  assert.deepEqual(reads, [123, 123]);
});

test("[AC-2] [Issue #600] 共享读取期间工单已被认领，所有等待者都排除该工单", async t => {
  const fixture = requestedFixture();
  t.after(fixture.close);
  const { tracker, reads } = fixture;
  const claims = new Map<number, boolean>();
  const { suggest } = createIssueCandidates(tracker, claims, new AbortController().signal, { conversation: true });
  const read = tracker.read;
  tracker.read = async number => {
    const response = await read(number);
    claims.set(number, true);
    return response;
  };
  const load = () => loadPlanningCandidates({ prompt: "开发 #123" }, tracker, suggest);
  assert.deepEqual(await Promise.all([load(), load()]), [[], []]);
  assert.deepEqual(await suggest(123), []);
  assert.deepEqual(reads, [123]);
});
