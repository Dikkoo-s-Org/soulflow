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
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { planDiscoveredIssues, readCandidatePlanningScope } from "../../../src/workbench/issue/discovery.mts";
import { createIssueDispatch, type Claim } from "../../../src/workbench/issue/dispatch.mts";
import type { IssuePublication } from "../../../src/workbench/issue/publication.mts";
import { openWorkbenchStores, readStageBackfillIssue, stageBackfillArea } from "../../../src/workbench/workbench-stores.mts";
import { readyQualityFlow } from "../../fixtures/planning-quality.mts";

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
