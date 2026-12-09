import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { defaultAuditThresholds, openActivityStore } from "../src/audit/store.mts";
import { issueRevision, type IssueDetail, type IssueTracker } from "../src/connections/issue-tracker.mts";
import { createConversationFlows, type StoredFlow } from "../src/planning/conversation/flow.mts";
import { snapshotIssueCandidates } from "../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../src/workbench/conversation/delivery.mts";
import { createWorkbenchServer } from "../src/workbench/demo-server.mts";
import { planDiscoveredIssues, readCandidatePlanningScope } from "../src/workbench/issue/discovery.mts";
import { createIssueDispatch, type Claim } from "../src/workbench/issue/dispatch.mts";
import type { IssuePublication } from "../src/workbench/issue/publication.mts";
import { openWorkbenchStores, readStageBackfillIssue, stageBackfillArea } from "../src/workbench/workbench-stores.mts";
import { readyQualityFlow } from "./fixtures/planning-quality.mts";

const repo = "example/repo";
const issue = (number: number): IssueDetail => ({
  number, state: "OPEN", title: `规划工单 ${number}`, body: "保留原验收", assignees: [], pulls: [],
  url: `https://github.com/${repo}/issues/${number}`,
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

test("AC-1 AC-2 同仓已确认阶段补单在重启后可选单和受理，其他发布标记继续排除", async t => {
  const repository = `owner/stage-handoff-${randomUUID()}`;
  const stateKey = createHash("sha256").update(repository).digest("hex");
  const statePath = join(homedir(), ".souflow", "stage-backfill", `${stateKey}.sqlite`);
  t.after(async () => {
    for (const suffix of ["", ".workbench-lock", "-shm", "-wal"]) await rm(statePath + suffix, { force: true });
  });
  const confirmedKey = "a".repeat(64);
  const pendingKey = "b".repeat(64);
  const marked = (number: number, key: string) => ({ ...issue(number), body: `<!-- souflow-issue:${key} -->` });
  const rows = [issue(40), marked(42, confirmedKey), marked(43, confirmedKey), marked(44, pendingKey), marked(45, "c".repeat(64))];
  function saveReceipt(key: string, number?: number) {
    const stores = openWorkbenchStores({ database: undefined, auditThresholds: defaultAuditThresholds,
      backfillRepo: repository, mergeRepo: undefined });
    try {
      const store = stores.backfillAudit?.checkpoint<IssuePublication>(stageBackfillArea(repository));
      assert.ok(store?.save(key, { key, batch: "stage-backfill-fixture", ticket: "verification", account: "maintainer",
        preparedAt: Date.now(), digest: "d".repeat(64), ...(number === undefined ? {} : { number }) }));
    } finally { stores.close(); }
  }
  saveReceipt(confirmedKey, 42);
  saveReceipt(pendingKey);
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
    await plan(new Map(), signal);
    assert.deepEqual(flows.list().map(flow => flow.discoveredIssue?.number), [40, 42]);
    assert.equal(readStageBackfillIssue(repo, confirmedKey, 42), false);
    saveReceipt(pendingKey, 44);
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
  } finally {
    await dispatch.close();
    audit.close();
  }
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
