import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { openActivityStore } from "../src/audit/activity-store.mts";
import { issueRevision, type DeliveryTracker, type IssueDetail, type IssueTracker } from "../src/connections/issue-tracker.mts";
import type { VerifyIssue } from "../src/execution/issue-verification.mts";
import { currentDevelopmentPlan, type StoredFlow } from "../src/planning/conversation-flow.mts";
import { createWorkbenchServer } from "../src/workbench/demo-server.mts";
import type { Claim } from "../src/workbench/issue-dispatch.mts";
import { readyQualityFlow } from "./fixtures/planning-quality.mts";

test("GitHub 工单通过成员权限、并发去重、持久化和刷新保持一致", { timeout: 15_000 }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-http-"));
  const database = join(workspace, "audit.sqlite");
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32), additionalImplementers: { second: "c".repeat(32) } };
  const auth = (name: "implementer" | "reviewer" | "second") => {
    const key = name === "second" ? members.additionalImplementers.second : members[name];
    return `Basic ${Buffer.from(`${name}:${key}`).toString("base64")}`;
  };
  const rows = new Map<number, IssueDetail>([1, 2].map(number => [number, {
    number, title: `工单 ${number}`, body: "核验描述", state: "OPEN", assignees: [], pulls: [],
    url: `https://github.com/example/repo/issues/${number}`,
  }]));
  let releaseAccount!: () => void;
  const accountGate = new Promise<void>(resolve => { releaseAccount = resolve; });
  let accountStarted!: () => void;
  const accountEntered = new Promise<void>(resolve => { accountStarted = resolve; });
  const assignments: string[] = [];
  let firstAccount = true;
  function tracker(account: string): IssueTracker {
    return {
      repo: "example/repo",
      async account() {
        if (firstAccount) { firstAccount = false; accountStarted(); await accountGate; }
        return account;
      },
      async candidates() { return [...rows.values()].filter(row => row.state === "OPEN" && !row.assignees.length).map(row => structuredClone(row)); },
      async read(number) {
        const row = rows.get(number);
        assert.ok(row);
        return structuredClone(row);
      },
      async assign(number, login) {
        const row = rows.get(number);
        assert.ok(row);
        assignments.push(`${number}:${login}`);
        row.assignees = [login];
      },
    };
  }
  const mainTracker = tracker("github-one");
  const secondTracker = tracker("github-two");
  const verifications: number[] = [];
  const finish = new Map<number, () => void>();
  const verifyIssue: VerifyIssue = async (issue, connected, signal) => {
    verifications.push(issue.number);
    connected(`session-${issue.number}`);
    await new Promise<void>((resolve, reject) => {
      finish.set(issue.number, resolve);
      signal.addEventListener("abort", () => reject(Error("已中断")), { once: true });
    });
    return `工单 ${issue.number} 的核验报告`;
  };
  const options = { members, issueTracker: mainTracker, verifyIssue,
    memberTrackers: new Map([["implementer", mainTracker], ["second", secondTracker]]) };
  let current: ReturnType<typeof createWorkbenchServer> | undefined;
  async function start() {
    current = createWorkbenchServer(0, [workspace], database, options);
    current.listen(0, "127.0.0.1");
    await once(current, "listening");
    const address = current.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
  }
  async function close() {
    if (!current) return;
    const closed = once(current, "workbenchClosed");
    current.close();
    current.closeAllConnections();
    await closed;
    current = undefined;
  }
  let url = "";
  const get = (path: string, authorization?: string) => fetch(url + path, { headers: authorization ? { authorization } : {} });
  const post = (path: string, body: object, authorization?: string, origin = url) => fetch(url + path, {
    method: "POST", headers: { origin, "Content-Type": "application/json", ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(body),
  });
  async function snapshot() {
    const response = await get("/api/github/issues", auth("reviewer"));
    assert.equal(response.status, 200);
    return await response.json() as { repo: string; canClaim: boolean; items: Array<{
      number: number; claimedBy?: string; assignees: string[]; sessionId?: string; report?: string; progress: string;
      pulls: { number: number; state: string; url: string }[];
    }> };
  }
  async function waitUntil(predicate: () => Promise<boolean>) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await predicate()) return;
      await delay(20);
    }
    assert.fail("等待工单状态超时");
  }
  try {
    url = await start();
    assert.equal((await get("/api/github/issues")).status, 401);
    assert.equal((await post("/api/github/issues/claim", { requestId: randomUUID() })).status, 401);
    assert.equal((await post("/api/github/issues/claim", { requestId: randomUUID() }, auth("reviewer"))).status, 403);
    assert.equal((await post("/api/github/issues/claim", { requestId: randomUUID() }, auth("implementer"), "https://example.invalid")).status, 403);
    assert.equal((await snapshot()).canClaim, false);
    assert.equal((await (await get("/api/decisions", auth("implementer"))).json()).githubEnabled, true);

    const firstId = randomUUID();
    const secondId = randomUUID();
    const first = post("/api/github/issues/claim", { requestId: firstId }, auth("implementer"));
    await accountEntered;
    assert.equal((await post("/api/github/issues/claim", { requestId: firstId }, auth("second"))).status, 409);
    assert.equal((await post("/api/github/issues/claim", { requestId: secondId }, auth("second"))).status, 409);
    releaseAccount();
    assert.equal((await first).status, 200);
    assert.equal((await post("/api/github/issues/claim", { requestId: firstId }, auth("second"))).status, 409);
    assert.equal((await post("/api/github/issues/claim", { requestId: firstId }, auth("implementer"))).status, 200);
    assert.equal((await post("/api/github/issues/claim", { requestId: secondId }, auth("second"))).status, 200);
    assert.deepEqual(assignments, ["1:github-one", "2:github-two"]);
    assert.deepEqual(verifications, [1, 2]);
    const running = await snapshot();
    assert.equal(running.repo, "example/repo");
    assert.equal(running.items.find(item => item.number === 1)?.claimedBy, "implementer");
    assert.equal(running.items.find(item => item.number === 2)?.claimedBy, "second");
    assert.equal(running.items.find(item => item.number === 1)?.sessionId, "session-1");
    finish.get(1)?.();
    finish.get(2)?.();
    await waitUntil(async () => (await snapshot()).items.every(item => item.progress === "核验完成"));
    const issue = rows.get(1);
    assert.ok(issue);
    // 即使 GitHub 重新显示工单无人负责，本机也不能再次执行已有工单。
    issue.assignees = [];
    assert.equal((await post("/api/github/issues/claim", { requestId: randomUUID() }, auth("implementer"))).status, 409);
    assert.deepEqual(verifications, [1, 2]);

    issue.pulls = [{ number: 7, state: "MERGED", url: "https://github.com/example/repo/pull/7" }];
    assert.equal((await post("/api/github/issues/refresh", {}, auth("reviewer"))).status, 200);
    assert.deepEqual((await snapshot()).items.find(item => item.number === 1)?.pulls, issue.pulls);
    await close();
    url = await start();
    const restored = await snapshot();
    assert.equal(restored.items.length, 2);
    assert.equal(restored.items.find(item => item.number === 1)?.report, "工单 1 的核验报告");
    assert.deepEqual(restored.items.find(item => item.number === 1)?.pulls, issue.pulls);
    assert.equal((await post("/api/github/issues/claim", { requestId: firstId }, auth("implementer"))).status, 200);
    assert.equal((await post("/api/github/issues/claim", { requestId: randomUUID() }, auth("second"))).status, 409);
    assert.deepEqual(verifications, [1, 2]);
  } finally {
    releaseAccount();
    for (const resolve of finish.values()) resolve();
    await close();
    await rm(workspace, { recursive: true, force: true });
  }
});

const discoveryPollMs = 25;

function candidateIssue(number: number): IssueDetail {
  return { number, title: `候选工单 ${number}`, body: "候选描述", state: "OPEN", assignees: [], pulls: [],
    url: `https://github.com/example/repo/issues/${number}` };
}

function scanGate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function waitForDiscovery(predicate: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.fail("等待 GitHub 后台周期超时");
}

async function discoveryWorkbench(t: TestContext, enabled?: boolean,
  readCandidates?: (call: number) => Promise<readonly IssueDetail[]>, olderClaims: IssueDetail[] = []) {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-discovery-"));
  const database = join(workspace, "audit.sqlite");
  const repo = "example/repo";
  const checkpoint = `github-issues:${repo}`;
  const pull = { number: 10, state: "OPEN", head: "a".repeat(40), url: `https://github.com/${repo}/pull/10` };
  const target = { branch: "fixture-discovery", head: pull.head };
  const trackedIssue: IssueDetail = { ...candidateIssue(1), assignees: ["fixture"], pulls: [pull] };
  const baseline: Claim = { ...trackedIssue, pull, syncedAt: 0, requestId: "tracked", claimedBy: "personal", account: "fixture", phase: "submitted" };
  const trackedClaim = { ...baseline, target };
  const store = openActivityStore(database);
  try {
    const claims = store.checkpoint<Claim>(checkpoint);
    assert.equal(claims.save("1", trackedClaim), true);
    for (const issue of olderClaims) {
      const { pull: _pull, ...old } = { ...baseline, ...issue };
      assert.equal(claims.save(String(issue.number), { ...old, phase: "waiting" }), true);
    }
  } finally { store.close(); }

  const rows: IssueDetail[] = [];
  const scans: { repo: string; excluded: number[]; numbers?: number[]; finished?: boolean }[] = [];
  const scanEvents: ("start" | "end")[] = [];
  const calls = { account: 0, writes: 0, verify: 0, checkout: 0, workerPool: 0 };
  let pollReads = 0;
  const tracker: DeliveryTracker = {
    repo,
    async candidates(exclude, allowed) {
      assert.equal(allowed, undefined);
      const scan: (typeof scans)[number] = { repo: tracker.repo, excluded: [...(exclude ?? [])] };
      scans.push(scan);
      scanEvents.push("start");
      try {
        const result = (readCandidates ? await readCandidates(scans.length) : rows).filter(row => !exclude?.has(row.number));
        scan.numbers = result.map(row => row.number);
        return structuredClone(result);
      } finally {
        scan.finished = true;
        scanEvents.push("end");
      }
    },
    async read(number) {
      const issue = number === trackedIssue.number ? trackedIssue : olderClaims.find(item => item.number === number);
      if (!issue) throw Error("夹具读取暂时失败");
      return structuredClone(issue);
    },
    async account() { calls.account++; return "fixture"; },
    async assign() { calls.writes++; assert.fail("发现不得分配工单"); },
    delivery: {
      async checkout() { calls.checkout++; return assert.fail("发现不得准备开发工作区"); },
      async publish() { calls.writes++; return assert.fail("发现不得发布 PR"); },
      async find(branch, head, knownPull) {
        assert.equal(branch, target.branch);
        assert.equal(head, target.head);
        assert.equal(knownPull, pull.number);
        pollReads++;
        return structuredClone(pull);
      },
    },
  };
  const server = createWorkbenchServer(0, [workspace], database, {
    issueTracker: tracker,
    issueDelivery: { specs: new Map(), image: "node:22", pollMs: discoveryPollMs, timeoutMs: 1_000, conversation: true },
    ...(enabled === undefined ? {} : { candidateDiscovery: enabled }),
    verifyIssue: async () => { calls.verify++; return assert.fail("发现不得触发核验"); },
    createWorkers: () => { calls.workerPool++; return assert.fail("发现不得初始化设备执行池"); },
  });
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      closing = once(server, "workbenchClosed").then(() => {});
      server.close();
      server.closeAllConnections();
    }
    return closing;
  }
  t.after(async () => {
    try { await close(); } finally { await rm(workspace, { recursive: true, force: true }); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const snapshot = async () => {
    const response = await fetch(`${url}/api/github/issues`);
    assert.equal(response.status, 200);
    return await response.json() as { repo: string; items: Array<Pick<IssueDetail, "number" | "assignees" | "pulls" | "state">
      & { progress: string; claimedBy?: string }> };
  };
  return {
    repo, database, checkpoint, rows, scans, scanEvents, calls, pollReads: () => pollReads,
    pull, close, snapshot,
    async candidateNumbers() {
      return (await snapshot()).items.filter(item => item.progress === "待认领").map(item => item.number);
    },
    async refresh() {
      const response = await fetch(`${url}/api/github/issues/refresh`, {
        method: "POST", headers: { origin: url, "Content-Type": "application/json" }, body: "{}",
      });
      assert.equal(response.status, 200);
    },
  };
}

test("AC-1 AC-2 AC-4 后台发现默认关闭，启用后首次打开即可只读查看新候选", { timeout: 15_000 }, async t => {
  const disabled = await discoveryWorkbench(t);
  await waitForDiscovery(() => disabled.pollReads() >= 3);
  assert.equal(disabled.scans.length, 0);
  await disabled.close();

  const enabled = await discoveryWorkbench(t, true);
  await waitForDiscovery(() => enabled.scans[0]?.numbers?.length === 0);
  const before = { ...enabled.calls };
  const b = candidateIssue(3);
  const original = structuredClone(b);
  enabled.rows.push(b);
  await waitForDiscovery(() => enabled.scans.some(scan => scan.numbers?.includes(b.number)));
  const scan = enabled.scans.find(row => row.numbers?.includes(b.number));
  assert.deepEqual(scan, { repo: enabled.repo, excluded: [1], numbers: [b.number], finished: true });
  const view = await enabled.snapshot();
  assert.equal(view.repo, scan?.repo);
  const found = view.items.find(item => item.number === b.number);
  assert.ok(found);
  assert.equal(found.progress, "待认领");
  assert.deepEqual(found.assignees, []);
  assert.deepEqual(found.pulls, []);
  assert.equal(found.claimedBy, undefined);
  assert.deepEqual(b, original);
  await enabled.close();
  assert.deepEqual(before, { account: 0, writes: 0, verify: 0, checkout: 0, workerPool: 0 });
  assert.deepEqual(enabled.calls, before);
  const audit = openActivityStore(enabled.database);
  try {
    assert.deepEqual([...audit.checkpoint<Claim>(enabled.checkpoint).load()].map(claim => claim.number), [1]);
  } finally { audit.close(); }
});

test("工单快照仅向认领成员展示同批上游的指定 PR，并保留依赖标识", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-dependency-view-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const repo = "example/repo";
  const flow = await readyQualityFlow();
  flow.requestedBy = "implementer";
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);

  const unrelated = { number: 10, state: "MERGED", url: `https://github.com/${repo}/pull/10`, mergeCommit: "a".repeat(40) };
  const designated = { number: 11, state: "OPEN", url: `https://github.com/${repo}/pull/11`, head: "b".repeat(40) };
  const a = { ...candidateIssue(1), assignees: ["fixture"] };
  const b = { ...candidateIssue(2), assignees: ["fixture"] };
  const rows = new Map<number, IssueDetail>([[a.number, a], [b.number, b]]);
  const target = { branch: "fixture-dependency-view", head: designated.head };
  const handoffPath = "src/shared.mts";
  const membership = { requestId: "approved-batch", claimedBy: "implementer", account: "fixture", syncedAt: 0 };
  const quality = { policy: 1, flowDigest: "a".repeat(64), batchDigest: "b".repeat(64) };
  const approval = (issue: IssueDetail) => ({
    flowId: flow.id, planId: plan.id, version: plan.version, issueRevision: issueRevision(issue), quality,
  });
  const delivery = { instructions: "使用获批的上游源码", files: ["src/downstream.mts"], dependsOn: [a.number],
    sourceFrom: [{ issue: a.number, path: handoffPath }] };
  const release = { id: randomUUID(), releasedAt: Date.now(), planVersion: plan.version,
    upstream: [{ issue: a.number, pull: designated.number, mergeCommit: "c".repeat(40) }], executionRevision: "d".repeat(40) };
  const history: Claim[] = [
    { ...candidateIssue(3), ...membership, approval: approval(candidateIssue(3)), phase: "uncertain", delivery, handoffRelease: release },
    { ...candidateIssue(4), state: "CLOSED", ...membership, approval: approval(candidateIssue(4)), phase: "uncertain", delivery },
    { ...candidateIssue(5), ...membership, approval: { ...approval(candidateIssue(5)), planId: "previous-plan" }, phase: "uncertain", delivery },
    { ...candidateIssue(6), pulls: [unrelated], ...membership, approval: approval(candidateIssue(6)), phase: "uncertain", delivery },
    { ...candidateIssue(7), ...membership, approval: approval(candidateIssue(7)), phase: "uncertain",
      delivery: { instructions: delivery.instructions, files: delivery.files, dependsOn: delivery.dependsOn } },
    { ...candidateIssue(8), ...membership, phase: "uncertain", delivery },
    { ...candidateIssue(9), ...membership, approval: approval(candidateIssue(9)), phase: "uncertain", delivery, handoffReleaseNotRequired: true },
  ];
  for (const { number, state, pulls } of history) rows.set(number, { ...candidateIssue(number), state, pulls });
  const store = openActivityStore(database);
  try {
    assert.equal(store.checkpoint<StoredFlow>("flows").save(flow.id, { flow }), true);
    const claims = store.checkpoint<Claim>(`github-issues:${repo}`);
    assert.equal(claims.save(String(a.number), { ...a, ...membership, phase: "uncertain", approval: approval(a), target,
      delivery: { instructions: "供下游使用", files: [handoffPath], dependsOn: [] } }), true);
    assert.equal(claims.save(String(b.number), { ...b, ...membership, phase: "waiting", approval: approval(b), delivery }), true);
    for (const item of history) assert.equal(claims.save(String(item.number), item), true);
  } finally { store.close(); }

  let confirmed = false;
  let publicationReads = 0;
  const executionCalls: string[] = [];
  function unexpected(operation: string): never {
    executionCalls.push(operation);
    return assert.fail(`查看工单时触发了 ${operation}`);
  }
  const tracker: DeliveryTracker = {
    repo,
    async read(number) {
      const issue = rows.get(number);
      assert.ok(issue);
      return structuredClone(issue);
    },
    async candidates() { return []; },
    async account() { return unexpected("读取执行账号"); },
    async assign() { return unexpected("认领"); },
    delivery: {
      async checkout() { return unexpected("准备开发工作区"); },
      async publish() { return unexpected("发布 PR"); },
      async find(branch, head) {
        assert.equal(branch, target.branch);
        assert.equal(head, target.head);
        publicationReads++;
        return confirmed ? structuredClone(designated) : undefined;
      },
    },
  };
  const keys = { implementer: "a".repeat(32), reviewer: "b".repeat(32), second: "c".repeat(32) };
  const server = createWorkbenchServer(0, [workspace], database, {
    issueTracker: tracker,
    verifyIssue: async () => unexpected("触发核验"),
    members: { implementer: keys.implementer, reviewer: keys.reviewer, additionalImplementers: { second: keys.second } },
    issueDelivery: { specs: new Map(), image: "node:22", pollMs: 60_000, timeoutMs: 1_000, conversation: true },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    async function snapshot(member: keyof typeof keys, refresh = false) {
      const authorization = `Basic ${Buffer.from(`${member}:${keys[member]}`).toString("base64")}`;
      if (refresh) {
        const synced = await fetch(`${url}/api/github/issues/refresh`, {
          method: "POST", headers: { authorization, origin: url, "Content-Type": "application/json" }, body: "{}",
        });
        assert.equal(synced.status, 200);
      }
      const response = await fetch(`${url}/api/github/issues`, { headers: { authorization } });
      assert.equal(response.status, 200);
      return (await response.json()).items as Array<{
        number: number; pulls: IssueDetail["pulls"]; handoffRelease?: Claim["handoffRelease"]; handoffReleasePending?: true;
        dependencyWait?: { phase: string; upstream: Array<{
          id: string; issue: number; paths: string[]; upstreamKnown: boolean; pull?: IssueDetail["pulls"][number];
        }> };
      }>;
    }

    const before = await snapshot("implementer");
    assert.deepEqual(before.find(item => item.number === a.number)?.pulls, []);
    const wait = before.find(item => item.number === b.number)?.dependencyWait;
    assert.equal(wait?.phase, "waiting");
    assert.equal(wait?.upstream.length, 1);
    const dependency = wait?.upstream[0];
    assert.ok(dependency?.id);
    assert.deepEqual(JSON.parse(dependency.id), [flow.id, plan.id, plan.version, b.number, a.number]);
    assert.equal(dependency.issue, a.number);
    assert.deepEqual(dependency.paths, [handoffPath]);
    assert.equal(dependency.upstreamKnown, true);
    assert.equal(dependency.pull, undefined);

    a.pulls = [unrelated];
    const withUnrelated = await snapshot("implementer", true);
    assert.deepEqual(withUnrelated.find(item => item.number === a.number)?.pulls, [unrelated]);
    assert.deepEqual(withUnrelated.find(item => item.number === b.number)?.dependencyWait, wait);

    // 由正常刷新回读目标分支的发布回执，工单已有的关联 PR 仍保留。
    confirmed = true;
    const refreshed = await snapshot("implementer", true);
    assert.deepEqual(refreshed.find(item => item.number === a.number)?.pulls.map(pull => pull.number), [unrelated.number, designated.number]);
    const downstream = refreshed.find(item => item.number === b.number);
    assert.deepEqual(downstream?.dependencyWait?.upstream, [{ ...dependency, pull: {
      number: designated.number, url: designated.url, state: designated.state,
    } }]);
    assert.deepEqual((await snapshot("implementer")).find(item => item.number === b.number)?.dependencyWait, downstream?.dependencyWait);
    for (const refresh of [false, true]) {
      const other = (await snapshot("second", refresh)).find(item => item.number === b.number);
      assert.ok(other);
      assert.equal(Object.hasOwn(other, "dependencyWait"), false);
    }
    for (const snapshotResult of [before, refreshed, await snapshot("implementer")]) {
      const item = snapshotResult.find(issue => issue.number === 3);
      assert.deepEqual(item?.handoffRelease, release);
      assert.equal(item?.handoffReleasePending, undefined);
      assert.deepEqual(snapshotResult.filter(issue => issue.handoffReleasePending).map(issue => issue.number).sort(), [2, 4, 5, 6]);
      assert.deepEqual(snapshotResult.filter(issue => issue.handoffRelease).map(issue => issue.number), [3]);
      assert.equal(Object.hasOwn(snapshotResult.find(issue => issue.number === 9) ?? {}, "handoffReleaseNotRequired"), false);
    }
    for (const item of await snapshot("second")) {
      assert.equal(Object.hasOwn(item, "handoffRelease"), false);
      assert.equal(Object.hasOwn(item, "handoffReleasePending"), false);
    }
    assert.ok(publicationReads >= 2);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  assert.deepEqual(executionCalls, []);
});

test("后台回读缺少发布回执的工单，显示外部关闭并保留原交付绑定", { timeout: 15_000 }, async t => {
  const missing = candidateIssue(2);
  const closed = candidateIssue(3);
  const olderClaims = [missing, closed];
  const workbench = await discoveryWorkbench(t, false, undefined, olderClaims);
  olderClaims.shift();
  closed.state = "CLOSED";
  closed.pulls.push({ number: 12, url: "https://github.com/example/repo/pull/12", state: "MERGED", mergeCommit: "b".repeat(40) });
  await waitForDiscovery(async () => (await workbench.snapshot()).items.some(item => item.number === 3 && item.progress === "已关闭"));
  assert.equal((await workbench.snapshot()).items.find(item => item.number === 2)?.state, "OPEN");
  closed.state = "OPEN";
  await waitForDiscovery(async () => (await workbench.snapshot()).items.some(item => item.number === 3 && item.state === "OPEN"));
  await workbench.close();
  const audit = openActivityStore(workbench.database);
  try {
    const resumed = [...audit.checkpoint<Claim>(workbench.checkpoint).load()].find(claim => claim.number === 3);
    assert.deepEqual(resumed?.pulls, closed.pulls);
    assert.equal(resumed?.pull, undefined);
    assert.equal(resumed?.target, undefined);
    assert.equal(resumed?.phase, "waiting");
  } finally { audit.close(); }
  assert.equal(workbench.calls.writes, 0);
  assert.equal(workbench.scans.length, 0);
});

test("AC-3 扫描与 PR 同步独立，失败保留候选，成功替换列表，关服等待读取", { timeout: 15_000 }, async t => {
  const a = candidateIssue(2);
  const b = candidateIssue(3);
  const gates = [scanGate(), scanGate(), scanGate(), scanGate()] as const;
  const [failed, onlyB, empty, stopping] = gates;
  const workbench = await discoveryWorkbench(t, true, async call => {
    switch (call) {
      case 1: return [a];
      case 2: await failed.ready; throw Error("夹具读取暂时失败");
      case 3: await onlyB.ready; return [b];
      case 4: await empty.ready; return [];
      default: await stopping.ready; return [a];
    }
  });
  try {
    await waitForDiscovery(() => workbench.scans.length >= 2);
    assert.deepEqual(await workbench.candidateNumbers(), [a.number]);
    const reads = workbench.pollReads();
    workbench.pull.state = "CLOSED";
    await waitForDiscovery(() => workbench.pollReads() >= reads + 3);
    const tracked = (await workbench.snapshot()).items.find(item => item.number === 1);
    assert.equal(tracked?.pulls[0]?.state, "CLOSED");
    assert.equal(workbench.scans.length, 2);
    assert.equal(workbench.scans[1]?.finished, undefined);

    failed.release();
    await waitForDiscovery(() => workbench.scans.length >= 3);
    assert.equal(workbench.scans[1]?.finished, true);
    assert.equal(workbench.scans[1]?.numbers, undefined);
    assert.deepEqual(await workbench.candidateNumbers(), [a.number]);
    await workbench.refresh();
    assert.deepEqual(await workbench.candidateNumbers(), [a.number]);

    onlyB.release();
    await waitForDiscovery(() => workbench.scans.length >= 4);
    assert.deepEqual(await workbench.candidateNumbers(), [b.number]);
    empty.release();
    await waitForDiscovery(() => workbench.scans.length >= 5);
    assert.deepEqual(await workbench.candidateNumbers(), []);
    assert.equal(workbench.scans[4]?.finished, undefined);

    const count = workbench.scans.length;
    let closed = false;
    const shutdown = workbench.close().then(() => { closed = true; });
    await delay(discoveryPollMs * 3);
    assert.equal(closed, false);
    assert.equal(workbench.scans.length, count);
    stopping.release();
    await shutdown;
    await delay(discoveryPollMs * 3);
    assert.equal(workbench.scans.length, count);
    let active = 0;
    let peak = 0;
    for (const event of workbench.scanEvents) {
      active += event === "start" ? 1 : -1;
      peak = Math.max(peak, active);
    }
    assert.equal(active, 0);
    assert.equal(peak, 1);
  } finally {
    for (const gate of gates) gate.release();
  }
});

test("验收成员可读共享双维度复核，其他实施成员仍不能读取该回执或替人派发", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-reviews-http-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const flow = await readyQualityFlow();
  flow.requestedBy = "implementer";
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const head = "a".repeat(40);
  const issueRevision = "b".repeat(64);
  const quality = { policy: 1, flowDigest: "c".repeat(64), batchDigest: "d".repeat(64) };
  const pull = { number: 2, url: "https://github.com/example/repo/pull/2", state: "OPEN", head };
  const issue: IssueDetail = { number: 1, title: "交付复核", body: "核对验收", state: "OPEN", assignees: ["member"],
    pulls: [pull], url: "https://github.com/example/repo/issues/1" };
  const store = openActivityStore(database);
  try {
    assert.equal(store.checkpoint<StoredFlow>("flows").save(flow.id, { flow }), true);
    assert.equal(store.checkpoint<Claim>("github-issues:example/repo").save("1", { ...issue, pull, syncedAt: 0,
      requestId: "fixture", claimedBy: "implementer", account: "member", phase: "submitted",
      approval: { flowId: flow.id, planId: plan.id, version: plan.version, issueRevision, quality },
      deliveryReviews: [{ observed: "historical", receipt: { packetId: "example", status: "block",
        key: { repo: "example/repo", issue: 1, issueRevision, pull: 2, head, mergeBase: head, plan: { id: plan.id, version: plan.version, quality } },
        implementation: { status: "pass", summary: "代码核对", evidence: [{ ref: "change:src/main.mts", quote: "代码依据" }] },
        requirements: { criteria: [{ criterion: "AC-1", status: "block", summary: "验收遗漏",
          evidence: [{ ref: "criterion:AC-1", quote: "需求依据" }] }] },
      } }],
    }), true);
  } finally { store.close(); }

  const keys = { implementer: "e".repeat(32), reviewer: "f".repeat(32), second: "g".repeat(32) };
  const auth = (name: keyof typeof keys) => `Basic ${Buffer.from(`${name}:${keys[name]}`).toString("base64")}`;
  const server = createWorkbenchServer(0, [workspace], database, {
    members: { implementer: keys.implementer, reviewer: keys.reviewer, additionalImplementers: { second: keys.second } },
    issueTracker: { repo: "example/repo", account: async () => assert.fail("回读无需 GitHub 身份"), candidates: async () => [],
      read: async () => issue, assign: async () => assert.fail("验收成员不能认领") },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const route = `${url}/api/decisions`;
    const snapshot = async (name: keyof typeof keys) => {
      const response = await fetch(route, { headers: { authorization: auth(name) } });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await fetch(route)).status, 401);
    const reviewer = await snapshot("reviewer");
    const evidence = reviewer.deliveryReviews[0].reviews[0].reviews[0];
    assert.equal(reviewer.deliveryReviews[0].flowId, flow.id);
    assert.deepEqual(evidence.implementation.evidence, [{ ref: "change:src/main.mts", quote: "代码依据" }]);
    assert.deepEqual(evidence.requirements.criteria[0].evidence, [{ ref: "criterion:AC-1", quote: "需求依据" }]);
    assert.deepEqual((await snapshot("implementer")).deliveryReviews, reviewer.deliveryReviews);
    assert.equal((await snapshot("second")).deliveryReviews, undefined);
    assert.equal((await fetch(`${url}/api/github/issues/claim`, { method: "POST", headers: { origin: url,
      "Content-Type": "application/json", authorization: auth("reviewer") }, body: JSON.stringify({ requestId: randomUUID() }) })).status, 403);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test("AC-2 命令行仅在已配置对话交付且显式开启时启用候选发现", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-cli-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const cliUrl = new URL("../src/workbench/workbench-cli.mts", import.meta.url).href;
  const script = `
    const { runWorkbenchCli } = await import(process.argv[1]);
    process.argv.push("--codex");
    await runWorkbenchCli((_port, _roots, _auditPath, options) => {
      process.stdout.write(JSON.stringify({
        candidateDiscovery: options.candidateDiscovery,
        issueDelivery: options.issueDelivery !== undefined,
      }));
      return { listen() {}, close() {} };
    }, "127.0.0.1");
  `;
  const scenarios = [
    { name: "开关缺省", delivery: "1", expectedDiscovery: false },
    { name: "开关为 0", delivery: "1", discovery: "0", expectedDiscovery: false },
    { name: "开关为 1", delivery: "1", discovery: "1", expectedDiscovery: true },
    { name: "关闭对话交付时开关为 1", delivery: "0", discovery: "1", expectedDiscovery: false },
  ];

  for (const { name, delivery, discovery, expectedDiscovery } of scenarios) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, "--", cliUrl], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 10_000,
      env: {
        SOULFLOW_PROJECT_GITHUB_REPO: "example/repo",
        SOULFLOW_PROJECT_PLAN: "fixture-plan.md",
        SOULFLOW_GITHUB_CHECK_IMAGE: "node:22",
        SOULFLOW_GITHUB_CLAIMS: "1",
        SOULFLOW_GITHUB_ACCOUNTS: JSON.stringify({ personal: "fixture" }),
        SOULFLOW_GITHUB_CONVERSATION_DELIVERY: delivery,
        ...(discovery === undefined ? {} : { SOULFLOW_GITHUB_CANDIDATE_DISCOVERY: discovery }),
      },
    });
    assert.equal(result.status, 0, `${name}：${result.error?.message ?? result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), {
      candidateDiscovery: expectedDiscovery,
      issueDelivery: delivery === "1",
    }, name);
  }
});
