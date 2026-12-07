import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import { issueRevision, type DeliveryTracker, type IssueDetail, } from "../../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { readyQualityFlow } from "../../fixtures/planning-quality.mts";
import { candidateIssue } from "../../fixtures/github/workbench.mts";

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
