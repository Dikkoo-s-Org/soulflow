import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";
import { defaultAuditThresholds, openActivityStore } from "../../../src/audit/store.mts";
import { createGitHubIssues, verifyGitHubRepositoryTransfer } from "../../../src/connections/github/tracker.mts";
import { issueRevision, type IssueDetail, type IssueTracker } from "../../../src/connections/issue-tracker.mts";
import { createConversationFlows, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { createWorkbenchServer, loadPlanningCandidates } from "../../../src/workbench/demo-server.mts";
import { declaredDependencies, issueReferences, planningRepositories, requestedIssueNumber } from "../../../src/planning/issue-references.mts";
import type { Selection } from "../../../src/planning/github-selection.mts";
import { planDiscoveredIssues, readCandidatePlanningScope } from "../../../src/workbench/issue/discovery.mts";
import { createIssueDispatch, type Claim } from "../../../src/workbench/issue/dispatch.mts";
import type { IssuePublication } from "../../../src/workbench/issue/publication.mts";
import { openWorkbenchStores, readStageBackfillIssue, stageBackfillArea } from "../../../src/workbench/workbench-stores.mts";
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
      assert.deepEqual(queries, [[123]]);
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
        assert.deepEqual(queries, [[123], [123]]);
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
      if (change.endsWith("error")) await assert.rejects(loading, /GitHub 候选工单/);
      else assert.deepEqual(await loading, [], change);
      assert.deepEqual(queries, [[123]], change);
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
    assert.deepEqual(queries, [[2], [123]]);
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

test("发现后使用原持久化受理队列，配置外候选和重复扫描均不会新开对话", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-auto-plan-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const enabled = readCandidatePlanningScope(" 42,42 ");
  assert.ok(enabled && enabled !== "all");
  assert.deepEqual([...enabled], [42]);
  for (const invalid of ["1,,2", "1e3", "2147483648"]) assert.throws(() => readCandidatePlanningScope(invalid));
  const candidates = [issue(41), issue(42)];
  let flowId: string | undefined;
  const actors = [[repo, "personal"], [repo, "personal"], [repo.toUpperCase(), "implementer"]] as const;
  for (const [connectedRepo, actor] of actors) {
    const audit = openActivityStore(database);
    try {
      const flows = createConversationFlows(async () => assert.fail("队列未开启时不得开始执行"), 1, audit.record,
        undefined, audit.checkpoint<StoredFlow>("flows"));
      const plan = planDiscoveredIssues({ repo: connectedRepo, async candidates() { return candidates; } }, actor, enabled, flows);
      const signal = new AbortController().signal;
      await plan(new Map(), signal);
      await plan(new Map(), signal);
      assert.equal(flows.list().length, 1);
      const [flow] = flows.list();
      assert.ok(flow);
      assert.equal(flow.status, "queued");
      assert.deepEqual(flow.discoveredIssue, { repo, number: 42 });
      flowId ??= flow.id;
      assert.equal(flow.id, flowId);
      const admissions = audit.readFlowHistory(flow.id).filter(event => event.kind === "request.submitted");
      assert.equal(admissions.length, 1);
    } finally { audit.close(); }
  }
});

test("仓库级自动规划跳过已认领和已受理工单，下一轮继续发现新工单", async () => {
  const scope = readCandidatePlanningScope(" all ");
  assert.equal(scope, "all");
  const claims = new Map([[21, true]]);
  const candidates = [21, 22, 23].map(issue);
  const reads: number[][] = [];
  const audit = openActivityStore();
  const flows = createConversationFlows(async () => assert.fail("未开启队列"), 1, audit.record,
    undefined, audit.checkpoint<StoredFlow>("flows"));
  const plan = planDiscoveredIssues({ repo, async candidates(exclude, allowed) {
    assert.equal(allowed, undefined);
    reads.push([...(exclude ?? [])]);
    return candidates.filter(item => !exclude?.has(item.number)).slice(0, 1);
  } }, "personal", scope, flows);
  const signal = new AbortController().signal;
  try {
    await plan(claims, signal);
    await plan(claims, signal);
    candidates.push(issue(24));
    await plan(claims, signal);
    assert.deepEqual(reads, [[21], [21, 22], [21, 22, 23]]);
    assert.deepEqual(flows.list().map(flow => flow.discoveredIssue?.number), [22, 23, 24]);
  } finally { audit.close(); }
});

test("[AC-2] [Issue #547] 无请求编号的 HTTP 入口保留 Markdown 代码缩进", async () => {
  const server = createWorkbenchServer();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const prompt = "\n    请开发工单 #123";
    const response = await fetch(origin + "/api/workflows", { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ prompt }) });
    assert.equal(response.status, 200);
    const result = await response.json() as { flowId: string; flows: { id: string; prompt: string }[] };
    assert.equal(result.flows.find(flow => flow.id === result.flowId)?.prompt, prompt);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test("后台发现经工作台接线把配置内工单写入受理记录", { timeout: 15_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-auto-plan-workbench-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const tracked = issue(42);
  let reads = 0;
  const tracker = {
    repo,
    async candidates(_exclude?: ReadonlySet<number>, allowed?: ReadonlySet<number>) {
      // 工作台列表已满，配置的工单仍能从定向查询入队。
      return allowed?.has(tracked.number) ? [tracked] : Array.from({ length: 30 }, (_, index) => issue(index + 1));
    },
    async read(number: number) {
      if (++reads === 1) throw Error("夹具模拟暂时无法读取工单正文");
      return issue(number);
    },
    async account() { return assert.fail("规划无需读取写入账号"); },
    async assign() { return assert.fail("规划不得认领"); },
  };
  const server = createWorkbenchServer(0, [workspace, () => { throw Error("夹具暂停规划执行"); }], join(workspace, "audit.sqlite"), {
    project: { githubRepo: repo, planPath: "docs/plan.md" }, issueTracker: tracker, memberTrackers: new Map([["personal", tracker]]),
    issueDelivery: { specs: new Map(), image: "node:22", pollMs: 25, timeoutMs: 1_000, conversation: true },
    candidateDiscovery: true, autoPlanIssues: new Set([42]),
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const read = async () => {
      const response = await fetch(`${url}/api/decisions`);
      assert.equal(response.status, 200);
      return (await response.json() as { flows: StoredFlow["flow"][] }).flows;
    };
    let flows: StoredFlow["flow"][] = [];
    for (let attempt = 0; attempt < 100 && !(flows.length && reads >= 2); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 15));
      flows = await read();
    }
    assert.equal(flows.length, 1);
    assert.ok(reads >= 2, "读取错误应在领取前自动重试");
    assert.deepEqual(flows[0]?.discoveredIssue, { repo, number: 42 });
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

function stageBackfillFixturePath(t: TestContext, repository: string) {
  const stateKey = createHash("sha256").update(repository).digest("hex");
  const statePath = join(homedir(), ".souflow", "stage-backfill", `${stateKey}.sqlite`);
  t.after(async () => {
    for (const suffix of ["", ".workbench-lock", "-shm", "-wal"]) await rm(statePath + suffix, { force: true });
  });
  return statePath;
}

function saveStageBackfillReceipt(repository: string, key: string, number?: number) {
  const stores = openWorkbenchStores({ database: undefined, auditThresholds: defaultAuditThresholds,
    backfillRepo: repository, mergeRepo: undefined });
  try {
    const store = stores.backfillAudit?.checkpoint<IssuePublication>(stageBackfillArea(repository));
    assert.ok(store?.save(key, { key, batch: "stage-backfill-fixture", ticket: "verification", account: "maintainer",
      preparedAt: Date.now(), digest: "d".repeat(64), ...(number === undefined ? {} : { number }) }));
  } finally { stores.close(); }
}

test("AC-1 AC-2 同仓已确认阶段补单可选单和受理，两入口均排除无有效回执的标记", async t => {
  const repository = `owner/stage-handoff-${randomUUID()}`;
  const otherRepository = `owner/stage-handoff-${randomUUID()}`;
  const statePath = stageBackfillFixturePath(t, repository);
  stageBackfillFixturePath(t, otherRepository);
  const confirmedKey = "a".repeat(64);
  const pendingKey = "b".repeat(64);
  const conversationKey = "c".repeat(64);
  const otherRepositoryKey = "d".repeat(64);
  const repairKey = "f".repeat(64);
  const marked = (number: number, key: string) => ({ ...issue(number), body: `<!-- souflow-issue:${key} -->` });
  const rows = [issue(40), marked(42, confirmedKey), marked(43, confirmedKey), marked(44, pendingKey),
    marked(45, conversationKey), marked(46, otherRepositoryKey), marked(47, repairKey)];
  saveStageBackfillReceipt(repository, confirmedKey, 42);
  saveStageBackfillReceipt(repository, pendingKey);
  saveStageBackfillReceipt(otherRepository, otherRepositoryKey, 46);
  assert.equal(readStageBackfillIssue(otherRepository, otherRepositoryKey, 46), true);
  const tracker: IssueTracker = {
    repo: repository,
    async candidates() { return rows; },
    async read(number) {
      const row = rows.find(candidate => candidate.number === number);
      assert.ok(row);
      return row;
    },
    async account() { return assert.fail("规划无需读取写入账号"); },
    async assign() { return assert.fail("规划不得认领"); },
  };
  const audit = openActivityStore();
  const flows = createConversationFlows(async () => assert.fail("只验证受理"), 1, audit.record,
    undefined, audit.checkpoint<StoredFlow>("flows"));
  const dispatch = createIssueDispatch(tracker, audit.checkpoint<Claim>("github-issues"),
    async () => assert.fail("规划不得认领"), audit.record, 1, new Map(),
    { specs: new Map(), conversation: true, requireQuality: true, executionMode: "local", pollMs: 5000,
      prepare: async () => assert.fail("规划不得开发"),
      isStageBackfillIssue: (key, number) => readStageBackfillIssue(repository, key, number) });
  const plan = planDiscoveredIssues({ repo: repository, candidates: dispatch.planningCandidates }, "personal", "all", flows);
  const signal = new AbortController().signal;
  try {
    assert.deepEqual((await dispatch.suggest()).map(row => row.number), [40, 42]);
    for (const number of [45, 46, 47]) assert.deepEqual(await dispatch.suggest(number), [], `#${number} 缺少本仓阶段回执`);
    await plan(new Map(), signal);
    assert.deepEqual(flows.list().map(flow => flow.discoveredIssue?.number), [40, 42]);
    assert.equal(readStageBackfillIssue(repository, otherRepositoryKey, 46), false);
    saveStageBackfillReceipt(repository, pendingKey, 44);
    await plan(new Map(), signal);
    await plan(new Map(), signal);
    assert.deepEqual(flows.list().map(flow => flow.discoveredIssue?.number), [40, 42, 44]);
    assert.deepEqual((await dispatch.suggest(44)).map(row => row.number), [44]);
    const later = new DatabaseSync(statePath);
    try {
      later.prepare("UPDATE workbench_checkpoints SET version = 2 WHERE area = ? AND id = ?")
        .run(stageBackfillArea(repository), pendingKey);
    } finally { later.close(); }
    assert.deepEqual(await dispatch.suggest(44), []);
    const original = rows.find(row => row.number === 42);
    assert.ok(original);
    original.body += "\n" + marked(46, "e".repeat(64)).body;
    assert.deepEqual(await dispatch.suggest(42), []);

    const unreadableKey = "1".repeat(64);
    saveStageBackfillReceipt(repository, unreadableKey, 48);
    rows.push(marked(48, unreadableKey));
    assert.deepEqual((await dispatch.suggest(48)).map(row => row.number), [48]);
    // 保留此前可用且尚未受理的候选，只让本用例的阶段账本变得不可读。
    await writeFile(statePath, "fixture: invalid SQLite database");
    assert.deepEqual(await dispatch.suggest(48), []);
    await plan(new Map(), signal);
    assert.deepEqual(flows.list().map(flow => flow.discoveredIssue?.number), [40, 42, 44]);
  } finally {
    await dispatch.close();
    audit.close();
  }
});

test("AC-1 AC-2 迁移后冻结组织仓库补单正文与版本，工作台重启后只受理一次", { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-transferred-backfill-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "checkout");
  const bin = join(directory, "bin");
  const database = join(directory, "audit.sqlite");
  const ghLog = join(directory, "gh.log");
  const name = `stage-handoff-${randomUUID()}`;
  const previousRepo = `fixture-user/${name}`;
  const currentRepo = `fixture-org/${name}`;
  stageBackfillFixturePath(t, previousRepo);
  stageBackfillFixturePath(t, currentRepo);
  const key = createHash("sha256").update(currentRepo).digest("hex");
  saveStageBackfillReceipt(currentRepo, key, 42);
  assert.equal(readStageBackfillIssue(currentRepo, key, 42), true);
  assert.equal(readStageBackfillIssue(previousRepo, key, 42), false);
  const tracked = { ...issue(42), url: `https://github.com/${currentRepo}/issues/42`,
    body: `保留迁移后的验收正文\n\n<!-- souflow-issue:${key} -->` };

  await mkdir(join(workspace, "docs"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(workspace, "docs", "plan.md"), "# 开发计划\n\n核对阶段补单的验收正文。\n");
  const exec = promisify(execFile);
  const git = (...args: string[]) => exec("git", args, { cwd: workspace });
  await git("init", "--quiet");
  await git("add", "docs/plan.md");
  await git("-c", "user.name=Planning Fixture", "-c", "user.email=planning@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Freeze the fixture plan");
  await git("remote", "add", "origin", `https://github.com/${previousRepo}.git`);

  const readCalls = async () => (await readFile(ghLog, "utf8")).trim().split("\n").filter(Boolean);
  await writeFile(ghLog, "");
  await writeFile(join(bin, "gh"), `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const log = ${JSON.stringify(ghLog)};
const name = ${JSON.stringify(name)};
const currentRepo = ${JSON.stringify(currentRepo)};
const item = ${JSON.stringify(tracked)};
const query = args.find(arg => arg.startsWith("query=")) ?? "";
const [command, flag, host, endpoint] = args;
const api = command === "api" && flag === "--hostname" && host === "github.com"
  && !args.includes("--method") && !args.includes("-X");
const graphql = api && endpoint === "graphql" && query.startsWith("query=query(");
const current = args.includes("owner=fixture-org") && args.includes("name=" + name);
function respond(kind, data) {
  appendFileSync(log, kind + "\n");
  process.stdout.write(JSON.stringify(data));
}
if (graphql && query.includes("previous:repository") && query.includes("current:repository")
  && args.includes("owner=fixture-user") && args.includes("name=" + name)
  && args.includes("remoteOwner=fixture-org") && args.includes("remoteName=" + name)) {
  const id = "R_fixture_stage_handoff";
  respond("transfer", { data: { previous: { id }, current: { id, nameWithOwner: currentRepo } } });
} else if (graphql && current && query.includes("issue(number:$number)") && args.includes("number=42")) {
  respond("issue", { data: { repository: { issue: { ...item, assignees: { nodes: [] },
    closedByPullRequestsReferences: { nodes: [] } } } } });
} else if (graphql && current && query.includes("issueOrPullRequest(number:42)")) {
  respond("references", { data: { repository: { ref42: { ...item, __typename: "Issue", assignees: { totalCount: 0 } } } } });
} else if (api && endpoint?.startsWith("repos/" + currentRepo + "/issues?state=open&assignee=none&")) {
  respond("candidates", [{ number: item.number, title: item.title, assignees: [] }]);
} else if (command === "pr" && flag === "list") {
  respond("pulls", []);
} else {
  appendFileSync(log, "unexpected " + JSON.stringify(args) + "\n");
  process.exitCode = 1;
}
`.replaceAll('"\n"', '"\\n"'), { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = previousPath ? `${bin}${delimiter}${previousPath}` : bin;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const remoteRepo = await verifyGitHubRepositoryTransfer(workspace, previousRepo, currentRepo);
  assert.equal(remoteRepo, currentRepo);
  assert.deepEqual(await readCalls(), ["transfer"]);

  async function observeWorkbench(previousScans: number) {
    const tracker = createGitHubIssues(workspace, previousRepo, undefined, { remoteRepo });
    const server = createWorkbenchServer(0, [workspace, () => { throw Error("夹具只验证资料冻结"); }], database, {
      project: { githubRepo: previousRepo, planPath: "docs/plan.md" }, issueTracker: tracker,
      memberTrackers: new Map([["personal", tracker]]),
      issueDelivery: { specs: new Map(), image: "node:22", pollMs: 25, timeoutMs: 1_000, conversation: true },
      candidateDiscovery: true, autoPlanIssues: "all",
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      for (let attempt = 0; attempt < 200; attempt++) {
        const response: Response = await fetch(`http://127.0.0.1:${address.port}/api/decisions`);
        assert.equal(response.status, 200);
        const { flows } = await response.json() as { flows: StoredFlow["flow"][] };
        const calls = await readCalls();
        assert.deepEqual(calls.filter(call => call.startsWith("unexpected ")), []);
        const flow = flows.find(row => row.discoveredIssue?.number === tracked.number);
        const frozen = flow?.project?.issueCandidates;
        const scans = calls.filter(call => call === "candidates").length;
        if (flow && frozen?.length && scans > previousScans) {
          assert.equal(flows.length, 1);
          assert.deepEqual(frozen, snapshotIssueCandidates([tracked]));
          const [candidate] = frozen;
          assert.ok(candidate);
          assert.ok(Object.values(candidate).includes(tracked.body), "冻结候选应保留完整工单正文及发布标记");
          assert.equal(candidate.revision, issueRevision(tracked));
          return flow.id;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail("工作台应完成候选扫描并返回已冻结的 #42 对话");
    } finally {
      const closed = once(server, "workbenchClosed");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  }

  const flowId = await observeWorkbench(0);
  const firstCalls = await readCalls();
  assert.ok(firstCalls.includes("issue"));
  assert.equal(await observeWorkbench(firstCalls.filter(call => call === "candidates").length), flowId);
  assert.deepEqual((await readCalls()).filter(call => call.startsWith("unexpected ")), []);
  const audit = openActivityStore(database);
  try {
    assert.equal(audit.readFlowHistory(flowId).filter(event => event.kind === "request.submitted").length, 1);
  } finally { audit.close(); }
});

test("自动规划的冻结正文过期后，原对话可以重规划且不会重复认领", async () => {
  const flow = await readyQualityFlow("规划工单 #42");
  const tracked = issue(42);
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
    github: { status: "read", repo }, issueCandidates: snapshotIssueCandidates([tracked]) };
  flow.discoveredIssue = { repo, number: 42 };
  const saved: IssueProposal[] = [];
  const service = createConversationDelivery({
    permits: () => true,
    async suggest() { return [{ ...tracked, body: "工单正文已经更新" }]; },
    async claimApproved() { return assert.fail("过期的工单不得认领"); },
  }, { load: () => [], save(_id, proposal) { saved.push(structuredClone(proposal)); return true; } },
  async () => assert.fail("过期的工单不得选单"), async () => assert.fail("过期的工单不得复核"), async () => ({}));
  try {
    assert.equal(service.begin(flow, "当前计划"), true);
    await setImmediate();
    assert.equal(saved.at(-1)?.status, "blocked");
    assert.equal(service.replanFeedback(flow, "member")?.batchId, saved.at(-1)?.id);
    assert.deepEqual(service.cards([flow], "member"), []);
  } finally { await service.close(); }
});

test("自动规划依据冻结的工单编号，拒绝模型选择建单或另一张工单", async () => {
  const flow = await readyQualityFlow("规划工单 #42");
  const tracked = issue(42);
  const candidates = snapshotIssueCandidates([tracked]);
  assert.equal(candidates[0]?.revision, issueRevision(tracked));
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
    github: { status: "read", repo }, issueCandidates: candidates };
  flow.discoveredIssue = { repo, number: 42 };
  for (const createNew of [true, false]) {
    const saved: IssueProposal[] = [];
    const service = createConversationDelivery({
      permits: () => true,
      async suggest(number) { assert.equal(number, 42); return [issue(41), tracked]; },
      async claimApproved() { return assert.fail("越界选单不得认领"); },
    }, { load: () => [], save(_id, proposal) { saved.push(structuredClone(proposal)); return true; } },
    async (_flow, _text, eligible) => {
      assert.deepEqual(eligible.map(item => item.number), [42]);
      return createNew ? "new" : [{ number: 41, title: "其他工单", revision: issueRevision(issue(41)), issueText: "保留原验收",
        reason: "", instructions: "", files: [], dependsOn: [], criteria: [], validation: [] }];
    }, async () => assert.fail("越界选单不得进入复核"), async () => ({}));
    try {
      assert.equal(service.begin(flow, "当前计划"), true);
      await setImmediate();
      assert.equal(saved.at(-1)?.status, "uncertain");
      assert.match(saved.at(-1)?.error ?? "", /绑定的 Issue/);
    } finally { await service.close(); }
  }
});
