import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { readCandidateProjects } from "../../../src/workbench/issue/discovery.mts";
import { openActivityStore } from "../../../src/audit/store.mts";
import type { IssueSummary } from "../../../src/connections/issue-tracker.mts";
import { createConversationFlows, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { planDiscoveredIssues, readCandidatesByRepository } from "../../../src/workbench/issue/discovery.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { candidateIssue, waitForDiscovery, discoveryWorkbench } from "../../fixtures/github/workbench.mts";

test("AC-5 单仓后台发现默认关闭，启用后排除已认领工单并只读显示新候选", { timeout: 15_000 }, async t => {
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

const repoA = "Example/Repo-A";
const repoB = "Example/Repo-B";
const canonicalA = repoA.toLowerCase();
const canonicalB = repoB.toLowerCase();

function repositoryRows(repo: string, numbers: readonly number[]): IssueSummary[] {
  return numbers.map(number => ({
    ...candidateIssue(number),
    title: `${repo} 工单 #${number}`,
    url: `https://github.com/${repo}/issues/${number}`,
  }));
}

function controlledRead() {
  let resolve!: (rows: IssueSummary[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<IssueSummary[]>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function candidateConnection(repo: string, rows: IssueSummary[], claimedNumbers: readonly number[],
  read?: (excluded: ReadonlySet<number>) => Promise<IssueSummary[]>) {
  const claims = new Map(claimedNumbers.map(number => [number, { number }]));
  const original = structuredClone({ rows, claims });
  const accessed = new Set<PropertyKey>();
  const exclusions: ReadonlySet<number>[] = [];
  const writes = { admit: 0, assign: 0, checkout: 0, execute: 0 };
  const tracker = new Proxy({
    repo,
    candidates(excluded?: ReadonlySet<number>) {
      assert.ok(excluded);
      exclusions.push(excluded);
      if (read) return read(excluded);
      return Promise.resolve(rows.filter(row => !excluded.has(row.number)));
    },
    admit() { writes.admit++; },
    assign() { writes.assign++; },
    delivery: { checkout() { writes.checkout++; } },
    execute() { writes.execute++; },
  }, {
    get(target, property, receiver) {
      accessed.add(property);
      return Reflect.get(target, property, receiver);
    },
  });
  return {
    tracker, claims, exclusions,
    assertReadOnly() {
      assert.deepEqual(accessed, new Set(["repo", "candidates"]));
      assert.equal(exclusions.length, 1);
      assert.deepEqual({ rows, claims }, original);
      assert.deepEqual(writes, { admit: 0, assign: 0, checkout: 0, execute: 0 });
    },
  };
}

test("AC-1 AC-4 两仓逆序完成仍按输入顺序保留完整候选，同号工单可分别读取", { timeout: 5_000 }, async () => {
  const aRows = repositoryRows(repoA, [7, 2]);
  const bRows = repositoryRows(repoB, Array.from({ length: 30 }, (_, index) => 30 - index));
  const aRead = controlledRead();
  const completed: string[] = [];
  const a = candidateConnection(repoA, aRows, [], async () => {
    const rows = await aRead.promise;
    completed.push(repoA);
    return rows;
  });
  const b = candidateConnection(repoB, bRows, [], async () => {
    completed.push(repoB);
    return bRows;
  });

  const pending = readCandidatesByRepository([a, b], 4_000);
  await setImmediate();
  assert.deepEqual(completed, [repoB]);
  aRead.resolve(aRows);
  const results = await pending;
  assert.deepEqual(completed, [repoB, repoA]);

  const aResult = results.find(result => result.repo === canonicalA);
  const bResult = results.find(result => result.repo === canonicalB);
  assert.ok(aResult?.ok && bResult?.ok);
  assert.deepEqual(aResult.candidates.find(row => row.number === 7), aRows[0]);
  assert.deepEqual(bResult.candidates.find(row => row.number === 7), bRows.find(row => row.number === 7));
  assert.equal(bResult.candidates.length, 30);
  assert.deepEqual(results, [
    { repo: canonicalA, ok: true, candidates: aRows },
    { repo: canonicalB, ok: true, candidates: bRows },
  ]);
  a.assertReadOnly();
  b.assertReadOnly();
});

test("AC-2 两仓各自排除已认领工单，保留另一仓的同号候选", { timeout: 5_000 }, async () => {
  const aRows = repositoryRows(repoA, [7, 9]);
  const bRows = repositoryRows(repoB, [7, 8]);
  const a = candidateConnection(repoA, aRows, [7]);
  const b = candidateConnection(repoB, bRows, [8]);

  const results = await readCandidatesByRepository([a, b], 4_000);
  assert.deepEqual(results, [
    { repo: canonicalA, ok: true, candidates: [aRows[1]] },
    { repo: canonicalB, ok: true, candidates: [bRows[0]] },
  ]);
  const [aExcluded] = a.exclusions;
  const [bExcluded] = b.exclusions;
  assert.ok(aExcluded instanceof Set && bExcluded instanceof Set);
  assert.notEqual(aExcluded, bExcluded);
  assert.deepEqual(aExcluded, new Set([7]));
  assert.deepEqual(bExcluded, new Set([8]));
  aExcluded.add(9);
  assert.deepEqual(bExcluded, new Set([8]));
  bExcluded.delete(8);
  assert.deepEqual(aExcluded, new Set([7, 9]));
  a.assertReadOnly();
  b.assertReadOnly();
});

test("AC-3 AC-4 单仓超时、失败或返回空列表时另一仓完整返回，迟到查询已处理", { timeout: 5_000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const scheduled = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", recordUnhandled);
  t.after(() => {
    process.off("unhandledRejection", recordUnhandled);
    scheduled.mock.restore();
    cleared.mock.restore();
    t.mock.timers.reset();
  });

  const timeoutMs = 50;
  const readError = Error("夹具模拟读取失败");
  const aRows = repositoryRows(repoA, [7, 8]);
  const bRows = repositoryRows(repoB, [7, 10, 9]);
  const scenarios = [
    { kind: "pending", error: "timeout" },
    { kind: "throw", error: "read_failed" },
    { kind: "reject", error: "read_failed" },
    { kind: "empty", error: undefined },
    { kind: "lateSuccess", error: "timeout" },
    { kind: "lateReject", error: "timeout" },
  ] as const;

  for (const { kind, error } of scenarios) {
    scheduled.mock.resetCalls();
    cleared.mock.resetCalls();
    const aRead = controlledRead();
    const a = candidateConnection(repoA, aRows, [8], () => {
      switch (kind) {
        case "throw": throw readError;
        case "reject": return Promise.reject(readError);
        case "empty": return Promise.resolve([]);
        default: return aRead.promise;
      }
    });
    const b = candidateConnection(repoB, bRows, [11]);
    const startedAt = Date.now();
    let finishedAt: number | undefined;
    const pending = readCandidatesByRepository([a, b], timeoutMs).then(results => {
      finishedAt = Date.now();
      return results;
    });

    await setImmediate();
    assert.equal(a.exclusions.length, 1, kind);
    assert.equal(b.exclusions.length, 1, kind);
    if (error === "timeout") {
      assert.equal(cleared.mock.callCount(), 1, kind);
      t.mock.timers.tick(timeoutMs - 1);
      await setImmediate();
      assert.equal(finishedAt, undefined, kind);
      t.mock.timers.tick(1);
      await setImmediate();
    }
    assert.equal(finishedAt, startedAt + (error === "timeout" ? timeoutMs : 0), kind);
    const results = await pending;
    assert.deepEqual(results, [
      error ? { repo: canonicalA, ok: false, error } : { repo: canonicalA, ok: true, candidates: [] },
      { repo: canonicalB, ok: true, candidates: bRows },
    ], kind);

    const beforeLate = structuredClone(results);
    if (kind === "lateSuccess") aRead.resolve(aRows.slice(0, 1));
    if (kind === "lateReject") aRead.reject(readError);
    await setImmediate();
    assert.deepEqual(results, beforeLate, kind);
    assert.deepEqual(unhandled, [], kind);
    assert.equal(scheduled.mock.callCount(), 2, kind);
    assert.equal(cleared.mock.callCount(), 2, kind);
    const timerHandles = new Set(scheduled.mock.calls.map(call => call.result));
    assert.equal(timerHandles.size, 2, kind);
    assert.deepEqual(new Set(cleared.mock.calls.map(call => call.arguments[0])), timerHandles, kind);
    a.assertReadOnly();
    b.assertReadOnly();
  }
});

test("AC-5 单仓自动规划按配置和本仓状态受理，返回 202 后再次扫描不重复入队", async () => {
  const audit = openActivityStore();
  const actor = "personal";
  try {
    const flows = createConversationFlows(async () => assert.fail("队列未开启时不得执行规划"), 1, audit.record,
      undefined, audit.checkpoint<StoredFlow>("discovery-planning-regression"));
    assert.equal(flows.admit("同仓已受理工单", actor, randomUUID(), { repo: canonicalA, number: 2 }).status, 202);
    assert.equal(flows.admit("其他仓已受理工单", actor, randomUUID(), { repo: canonicalB, number: 4 }).status, 202);
    const initialFlows = flows.list();
    const reads: { excluded: number[]; allowed: number[] }[] = [];
    const admissions: { issue: unknown; status: number }[] = [];
    const claims = new Map([[3, { number: 3 }]]);
    const plan = planDiscoveredIssues({
      repo: repoA,
      async candidates(excluded, allowed) {
        assert.ok(excluded && allowed);
        reads.push({ excluded: [...excluded].sort((a, b) => a - b), allowed: [...allowed] });
        // #6 尚未发现，使第二轮仍会查询。回传旧候选以检验规划层自身的过滤与去重。
        return repositoryRows(repoA, [1, 2, 3, 4, 5]);
      },
    }, actor, new Set([2, 3, 4, 5, 6]), {
      list: () => initialFlows,
      admit(prompt, member, requestId, discoveredIssue) {
        const result = flows.admit(prompt, member, requestId, discoveredIssue);
        admissions.push({ issue: discoveredIssue, status: result.status });
        return result;
      },
    });

    const signal = new AbortController().signal;
    await plan(claims, signal);
    await plan(claims, signal);
    assert.deepEqual(reads, [
      { excluded: [2, 3], allowed: [4, 5, 6] },
      { excluded: [2, 3, 4, 5], allowed: [6] },
    ]);
    assert.deepEqual(admissions, [
      { issue: { repo: canonicalA, number: 4 }, status: 202 },
      { issue: { repo: canonicalA, number: 5 }, status: 202 },
    ]);
  } finally { audit.close(); }
});

test("AC-1 AC-2 AC-3 AC-5 鉴权入口按配置读取完整候选并隔离仓库与成员", { timeout: 15_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-project-candidates-"));
  const database = join(workspace, "audit.sqlite");
  const secondWorkspace = join(workspace, "repo-b");
  const checkpoint = `github-issues:${canonicalA}`;
  const firstRead = controlledRead();
  const aRows = repositoryRows(repoA, [7, 8]);
  const bRows = repositoryRows(repoB, [7, 8, ...Array.from({ length: 28 }, (_, index) => 100 - index)]);
  const [bFirst, bSecond] = bRows;
  assert.ok(bFirst && bSecond);
  Object.assign(bFirst, { url: "https://example.org/other", body: "夹具正文" });
  const connects: { repo: string; workspace: string; login: string }[] = [];
  const reads: { repo: string; excluded: ReadonlySet<number> }[] = [];
  const returned: string[] = [];
  let holdPrimary = true;
  let mismatchedConnection = false;
  let server: ReturnType<typeof createWorkbenchServer> | undefined;
  t.after(async () => {
    firstRead.resolve(aRows);
    try {
      if (server?.listening) {
        const closed = once(server, "workbenchClosed");
        server.close();
        await closed;
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  const members = ["implementer", "unmapped"];
  const projects = [
    { repo: repoA, workspace, members },
    { repo: repoB, workspace: secondWorkspace, members },
    { repo: "example/restricted", workspace, members: ["reviewer"] },
  ];
  const accounts = { implementer: "gh-implementer", reviewer: "gh-reviewer" };
  assert.throws(() => readCandidateProjects(JSON.stringify([...projects, { repo: canonicalA, workspace, members }]), accounts), /重复/);
  const configured = readCandidateProjects(JSON.stringify(projects), accounts);
  assert.ok(configured);
  const implementerKey = randomUUID();
  const reviewerKey = randomUUID();
  const unmappedKey = randomUUID();
  server = createWorkbenchServer(undefined, [workspace], database, {
    project: { githubRepo: repoA },
    members: { implementer: implementerKey, reviewer: reviewerKey, additionalImplementers: { unmapped: unmappedKey } },
    candidateProjects: {
      ...configured,
      timeoutMs: 5000,
      connect(projectWorkspace, repo, login) {
        connects.push({ repo, workspace: projectWorkspace, login });
        return {
          repo: mismatchedConnection && repo === canonicalA ? canonicalB : repo,
          async candidates(excluded?: ReadonlySet<number>) {
            assert.ok(excluded);
            reads.push({ repo, excluded });
            let rows = repo === canonicalA ? aRows : bRows;
            if (repo === canonicalA && holdPrimary) {
              holdPrimary = false;
              rows = await firstRead.promise;
            }
            returned.push(repo);
            return rows.filter(row => !excluded.has(row.number) && !row.assignees.length);
          },
        };
      },
    },
  });
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const root = `http://127.0.0.1:${address.port}`;
  const url = `${root}/api/github/project-candidates`;
  const authorization = (login: string, key: string) => ({ Authorization: `Basic ${Buffer.from(`${login}:${key}`).toString("base64")}` });
  const headers = authorization("implementer", implementerKey);
  const reviewerHeaders = authorization("reviewer", reviewerKey);
  const read = async (auth = headers) => {
    const response = await fetch(url, { headers: auth });
    assert.equal(response.status, 200);
    return response.json();
  };

  assert.equal((await fetch(url)).status, 401);
  assert.deepEqual(await read(reviewerHeaders), { projects: [] });
  assert.deepEqual(await read(authorization("unmapped", unmappedKey)), { projects: [] });
  const identity = await fetch(url, { method: "HEAD", headers });
  assert.equal(identity.status, 204);
  assert.ok(identity.headers.get("X-Souflow-Member"));
  const reviewerIdentity = await fetch(url, { method: "HEAD", headers: reviewerHeaders });
  assert.equal(reviewerIdentity.status, 204);
  assert.notEqual(reviewerIdentity.headers.get("X-Souflow-Member"), identity.headers.get("X-Souflow-Member"));
  const state = await fetch(`${root}/api/decisions`, { headers });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).githubEnabled, true);
  assert.equal(connects.length, 0);
  assert.equal(reads.length, 0);

  const opening = read();
  await waitForDiscovery(() => returned.includes(canonicalB));
  assert.deepEqual(returned, [canonicalB]);
  firstRead.resolve(aRows);
  const expected = (repo: string, rows: IssueSummary[]) => ({ repo, ok: true, candidates: rows.map(({ number, title }) => ({
    number, title, url: `https://github.com/${repo}/issues/${number}`,
  })) });
  assert.equal(bRows.length, 30);
  assert.deepEqual(await opening, { projects: [expected(canonicalA, aRows), expected(canonicalB, bRows)] });
  assert.deepEqual(reads.map(({ repo, excluded }) => [repo, [...excluded]]), [[canonicalA, []], [canonicalB, []]]);

  const audit = openActivityStore(database);
  try {
    const claims = audit.checkpoint<{ number: number }>(checkpoint);
    assert.equal(claims.save("7", { number: 7 }), true);
    bSecond.assignees.push("another-member");
    const remainingB = bRows.filter(row => row.number !== 8);
    assert.deepEqual(await read(), { projects: [expected(canonicalA, aRows.slice(1)), expected(canonicalB, remainingB)] });
    const refreshedReads = reads.slice(2);
    assert.deepEqual(refreshedReads.map(({ repo, excluded }) => [repo, [...excluded]]), [[canonicalA, [7]], [canonicalB, []]]);
    const [mainRead, extraRead] = refreshedReads;
    assert.ok(mainRead && extraRead);
    assert.notEqual(mainRead.excluded, extraRead.excluded);
    mismatchedConnection = true;
    assert.deepEqual(await read(), { projects: [{ repo: canonicalA, ok: false, error: "read_failed" }, expected(canonicalB, remainingB)] });
    assert.deepEqual(reads.slice(4).map(row => row.repo), [canonicalB]);
    assert.deepEqual([...claims.load()], [{ number: 7 }]);
    assert.deepEqual([...audit.checkpoint(`github-issues:${canonicalB}`).load()], []);
  } finally { audit.close(); }
  const expectedConnections = [
    { repo: canonicalA, workspace, login: "gh-implementer" },
    { repo: canonicalB, workspace: secondWorkspace, login: "gh-implementer" },
  ];
  assert.deepEqual(connects, [...expectedConnections, ...expectedConnections, ...expectedConnections]);
});

test("AC-4 连接准备与查询共享截止时间，旧准备到期后不会发起读取", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const scheduled = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  const aRows = repositoryRows(repoA, [7]);
  const bRows = repositoryRows(repoB, [7, 8]);
  for (const prepareBeforeDeadline of [false, true]) {
    scheduled.mock.resetCalls();
    cleared.mock.resetCalls();
    const prepared = controlledRead();
    const querying = controlledRead();
    const startedAt = Date.now();
    const starts: number[] = [];
    let completedAt: number | undefined;
    const response = readCandidatesByRepository([
      { repo: repoA, async prepare() {
        await prepared.promise;
        return { claims: new Map<number, unknown>(), tracker: { repo: repoA, candidates() {
          starts.push(Date.now() - startedAt);
          return querying.promise;
        } } };
      } },
      { repo: repoB, async prepare() {
        return { claims: new Map<number, unknown>(), tracker: { repo: repoB, async candidates() { return bRows; } } };
      } },
    ], 50).then(result => {
      completedAt = Date.now();
      return result;
    });
    await setImmediate();
    assert.equal(cleared.mock.callCount(), 1);
    t.mock.timers.tick(30);
    if (prepareBeforeDeadline) prepared.resolve([]);
    await setImmediate();
    assert.deepEqual(starts, prepareBeforeDeadline ? [30] : []);
    t.mock.timers.tick(19);
    await setImmediate();
    assert.equal(completedAt, undefined);
    t.mock.timers.tick(1);
    const result = await response;
    assert.equal(completedAt, startedAt + 50);
    assert.deepEqual(result, [
      { repo: canonicalA, ok: false, error: "timeout" },
      { repo: canonicalB, ok: true, candidates: bRows },
    ]);
    const timerHandles = new Set(scheduled.mock.calls.map(call => call.result));
    assert.equal(timerHandles.size, 2);
    assert.equal(cleared.mock.callCount(), 2);
    assert.deepEqual(new Set(cleared.mock.calls.map(call => call.arguments[0])), timerHandles);

    const fresh = await readCandidatesByRepository([
      { tracker: { repo: repoA, async candidates() { return aRows; } }, claims: new Map() },
    ], 50);
    if (prepareBeforeDeadline) querying.reject(Error("夹具模拟迟到拒绝"));
    else prepared.resolve([]);
    await setImmediate();
    assert.deepEqual(starts, prepareBeforeDeadline ? [30] : []);
    assert.deepEqual(fresh, [{ repo: canonicalA, ok: true, candidates: aRows }]);
    assert.deepEqual(result[0], { repo: canonicalA, ok: false, error: "timeout" });
  }
});
