import assert from "node:assert/strict";
import test from "node:test";
import { openActivityStore } from "../../../../src/audit/store.mts";
import { issueRevision, type IssueTracker } from "../../../../src/connections/issue-tracker.mts";
import { fixture as submittedFixture } from "../auto-merge/fixtures.mts";
import { createIssueDeliveryReviews } from "../../../../src/workbench/issue/reviews.mts";
import type { ReviewIssueDelivery } from "../../../../src/workbench/issue/contracts.mts";
import { deliveryReviewPacketId, reviewDelivery } from "../../../../src/planning/delivery-review.mts";
import { code, packet, requirements } from "../../../delivery/review/fixtures.mts";
import type { Claim } from "../../../../src/workbench/issue/dispatch.mts";
import { createIssueDeliveryPoll } from "../../../../src/workbench/issue/poll.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../../../../src/workbench/issue/publication.mts";
import { managedRepairRound } from "../../../../src/workbench/issue/repair/lifecycle.mts";
import { repairFromApproval } from "../../../../src/workbench/issue/repair/proposal.mts";
import { candidateIssue, waitForDiscovery, discoveryWorkbench } from "../fixtures.mts";
import { scanGate, deliveryPollFixture } from "./fixtures.mts";

test("AC-2 活跃 PR 回读期间取消时不保存或派发", async () => {
  const fixture = deliveryPollFixture();
  const active = fixture.seed(1, false);
  fixture.pulls.set(1, { ...active.pull, state: "CLOSED" });
  const started = scanGate();
  const blocked = scanGate();
  fixture.hooks.beforeFind = () => { started.release(); return blocked.ready; };
  const round = fixture.poll.sync();
  await started.ready;
  fixture.controller.abort();
  blocked.release();
  await round;

  assert.deepEqual(fixture.calls, ["pr:1"]);
  assert.equal(fixture.claims.get(1), active.claim);
  assert.deepEqual(fixture.audit, []);
});

test("AC-2 关闭复核后仍回读待关单工单，账号匹配时关闭修复工单并保存回执", async () => {
  const repo = "example/repo";
  const repairNumber = 42;
  let account = "other-member";
  const closeCalls: number[] = [];
  const repairIssues: Pick<NonNullable<IssueTracker["repairIssues"]>, "close" | "containsCommit"> = {
    containsCommit: async () => assert.fail("单轮修复的完成提交与验收提交相同"),
    async close(number, expectedAccount) {
      assert.equal(number, repairNumber);
      assert.equal(expectedAccount, "member");
      assert.equal(fixture.calls.filter(call => call === `issue:${number}`).length, 1);
      const issue = fixture.issues.get(number);
      assert.equal(issue?.state, "OPEN");
      closeCalls.push(number);
      fixture.issues.set(number, { ...issue, state: "CLOSED" });
    },
  };
  const fixture = deliveryPollFixture(createIssueDeliveryPoll, {
    repo,
    account: async () => { fixture.calls.push(`account:${account}`); return account; },
    repairIssues: repairIssues as NonNullable<IssueTracker["repairIssues"]>,
  }, false);
  const beforeMerge = fixture.seed(1, false);
  const proposed = repairFromApproval(repo, beforeMerge.claim, {
    issue: beforeMerge.claim.number, pull: beforeMerge.pull.number, head: beforeMerge.target.head, base: beforeMerge.target.base,
    files: ["src/main.mts"], testFiles: ["tests/main.test.mts"], instructions: "补充交付回读覆盖。",
  });
  assert.ok(proposed);
  const publication = managedRepairRound(proposed);
  const journal = new Map<string, IssuePublication>();
  const publish = createPlannedIssuePublication({
    load: () => [...journal.values()],
    save(key, value) { journal.set(key, value); return true; },
  });
  const published = await publish(publication.batch, { ...fixture.tracker, account: async () => beforeMerge.claim.account, creation: {
    async create({ title, body }) {
      fixture.issues.set(repairNumber, { ...candidateIssue(repairNumber), title, body, state: "OPEN",
        assignees: [beforeMerge.claim.account], url: `https://github.com/${repo}/issues/${repairNumber}` });
      return repairNumber;
    },
    findCreated: async () => assert.fail("单轮发布应直接返回工单编号"),
  } }, fixture.controller.signal, beforeMerge.claim.account);
  const repair = published.get("REPAIR");
  assert.ok(repair);
  const merged = fixture.seed(1, true);
  assert.ok(merged.pull.mergeCommit);
  const claim: Claim = { ...merged.claim,
    repairAcceptance: { pull: merged.pull.number, head: merged.target.head, mergeCommit: merged.pull.mergeCommit,
      packetId: "accepted-review", actor: "reviewer", at: 1, closedIssues: [] },
    reviewRepairs: [{ id: proposed.id, head: beforeMerge.target.head, decision: "approved", at: 1, issue: repairNumber,
      completedHead: merged.target.head, publication }],
  };
  const issue = merged.issue;
  const { target, pull, repairAcceptance: acceptance } = claim;
  assert.ok(target && pull && acceptance);
  assert.equal(claim.phase, "submitted");
  assert.equal(issue.number, claim.number);
  assert.equal(repair.state, "OPEN");
  assert.ok(!acceptance.closedIssues.includes(repair.number));
  const rounds = claim.reviewRepairs?.filter(round => round.decision === "approved" && round.publication?.pull === pull.number);
  assert.equal(rounds?.length, 1);
  const round = rounds?.[0];
  assert.ok(round);
  assert.equal(round.publication?.root, round.id);
  assert.equal(round.issue, repair.number);
  assert.equal(round.completedHead, acceptance.head);

  fixture.claims.set(claim.number, claim);
  fixture.calls.length = 0;

  await fixture.poll.sync();
  assert.deepEqual(fixture.calls, [`pr:${claim.number}`, `issue:${claim.number}`, `account:${account}`, "dispatch:false"]);
  assert.deepEqual(closeCalls, []);
  assert.equal(fixture.issues.get(repair.number)?.state, "OPEN");
  assert.deepEqual(fixture.claims.get(claim.number)?.repairAcceptance?.closedIssues, acceptance.closedIssues);

  account = claim.account;
  fixture.calls.length = 0;
  await fixture.poll.sync();
  assert.deepEqual(closeCalls, [repair.number]);
  assert.equal(fixture.issues.get(repair.number)?.state, "CLOSED");
  assert.deepEqual(fixture.calls, [`pr:${claim.number}`, `issue:${claim.number}`, `account:${account}`,
    `issue:${repair.number}`, `issue:${repair.number}`, `save:${claim.number}`, "dispatch:false"]);
  assert.deepEqual(fixture.claims.get(claim.number)?.repairAcceptance?.closedIssues, [...acceptance.closedIssues, repair.number]);
  assert.ok(fixture.audit.includes(`repair-acceptance-closed-issue:${claim.number}`));
});

test("AC-2 取消轮询或替换交付目标后，丢弃迟到的历史 PR 响应", { timeout: 15_000 }, async () => {
  for (const change of ["abort", "replace"] as const) {
    const fixture = deliveryPollFixture();
    const original = fixture.seed(1, true);
    fixture.pulls.set(1, { ...original.pull, ci: "FAILURE" });
    const blocked = scanGate();
    fixture.hooks.beforeFind = () => blocked.ready;
    const round = fixture.poll.sync();
    let expected = original.claim;
    try {
      await waitForDiscovery(() => fixture.calls.includes("pr:1"));
      if (change === "abort") fixture.controller.abort();
      else {
        expected = { ...original.claim, target: { ...original.target, head: "e".repeat(40) } };
        fixture.claims.set(1, expected);
      }
    } finally {
      blocked.release();
      await round;
    }
    assert.deepEqual(fixture.calls, ["dispatch:false", "pr:1"], change);
    assert.equal(fixture.claims.get(1), expected, change);
    assert.deepEqual(fixture.audit, [], change);
  }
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

for (const order of ["外部证明先到", "当前提交检查先到"] as const) {
  test(`[AC-1] [Issue #494] 同一 PR 换头后${order}，只写回当前证据的双审`, async () => {
    const fixture = deliveryPollFixture();
    const active = fixture.seed(494, false);
    const tracker = fixture.tracker;
    const publisher = submittedFixture().connection.delivery;
    const remote = { ...publisher, reviewChanges: async () => ({ mergeBase: packet.key.mergeBase, files: [] }) };
    const headA = active.target.head;
    const headB = (headA === "e".repeat(40) ? "f" : "e").repeat(40);
    const approval = { planId: packet.key.plan.id, version: packet.key.plan.version, quality: packet.key.plan.quality,
      flowId: "flow-494", issueRevision: issueRevision(active.issue) };
    const a: Claim = { ...active.claim, approval, observedIssueRevision: approval.issueRevision, observedReviewLink: true,
      checked: { head: headA, passingTests: [] } };
    const verification = { digest: "a".repeat(64), integration: "b".repeat(40),
      observedAt: "2026-12-15T00:00:00Z", expiresAt: "2026-12-17T00:00:00Z" };
    let now = Date.parse(verification.observedAt);
    let proof = false;
    let scopeVersion = "approved-scope";
    const started = scanGate();
    const release = scanGate();
    const inputs: { head: string; checked: boolean; trusted: boolean }[] = [];
    const axes: string[] = [];
    const firstCriterion = packet.criteria[0]?.criterion;
    assert.ok(firstCriterion);
    assert.ok(packet.criteria.length > 1);
    const trusted = (claim: Claim) => proof && claim.pull?.head === headB && now < Date.parse(verification.expiresAt);
    const review: ReviewIssueDelivery = async (claim, _connection, _remote, signal) => {
      assert.ok(claim.pull?.head);
      const head = claim.pull.head;
      const checked = claim.checked?.head === head;
      const hasProof = trusted(claim);
      inputs.push({ head, checked, trusted: hasProof });
      const evidence = packet.evidence.flatMap(item => {
        if (item.kind !== "verification" || head === headA) return [item];
        const criteria = item.criteria.filter(id => id === firstCriterion ? hasProof : checked);
        return criteria.length ? [{ ...item, criteria }] : [];
      });
      const { verification: _otherProof, ...packetKey } = packet.key;
      const key = { ...packetKey, repo: tracker.repo, issue: claim.number, issueRevision: approval.issueRevision,
        pull: claim.pull.number, head, ...(hasProof ? { verification } : {}) };
      const snapshot = { ...packet, key, evidence };
      if (inputs.length === 2) {
        started.release();
        await release.ready;
      }
      const covered = packet.criteria.every(({ criterion }) => evidence.some(item =>
        item.kind === "verification" && item.criteria.includes(criterion)));
      const receipt = covered ? await reviewDelivery(snapshot, async axis => {
        axes.push(`${head}:${axis}`);
        return axis === "implementation" ? code() : requirements();
      }, signal) : { packetId: deliveryReviewPacketId(snapshot), key, status: "incomplete" as const };
      const base = claim.pull.baseRevision;
      return { ...receipt, ...(base === undefined ? {} : { reviewedBaseRevision: base }) };
    };
    review.version = claim => trusted(claim) ? `verified:${verification.digest}` : undefined;
    review.scopeVersion = () => scopeVersion;
    const reviews = createIssueDeliveryReviews({ claims: fixture.claims, repo: tracker.repo, signal: fixture.controller.signal,
      maxActive: 1, connectionFor: () => tracker, permits: () => true, syncDelivery: async () => {}, log: () => true,
      save: claim => { fixture.claims.set(claim.number, claim); }, delivery: { review, reviewScopeCurrent: () => true } });
    const claim = () => {
      const current = fixture.claims.get(494);
      assert.ok(current);
      return current;
    };
    const queue = () => reviews.queueReview(claim(), tracker, remote, false);
    const drain = () => Promise.all(reviews.pending());
    fixture.claims.set(494, a);
    assert.equal(queue(), true);
    await drain();
    assert.equal(reviews.currentDeliveryReview(claim())?.status, "pass");

    proof = order === "外部证明先到";
    fixture.claims.set(494, { ...claim(), pull: { ...active.pull, head: headB }, target: { ...active.target, head: headB },
      checked: { head: proof ? headA : headB, passingTests: [] } });
    assert.equal(reviews.currentDeliveryReview(claim()), undefined);
    assert.equal(queue(), true);
    await started.ready;
    try {
      assert.equal(queue(), false);
      proof = true;
      fixture.claims.set(494, { ...claim(), checked: { head: headB, passingTests: [] } });
      assert.equal(queue(), false);
    } finally {
      release.release();
      await drain();
    }
    assert.equal(claim().deliveryReviews?.length, 1);
    assert.equal(reviews.currentDeliveryReview(claim()), undefined);
    assert.equal(queue(), true);
    await drain();
    assert.equal(queue(), true);
    await drain();
    assert.deepEqual(inputs, [{ head: headA, trusted: false, checked: true },
      { head: headB, trusted: order === "外部证明先到", checked: order !== "外部证明先到" },
      { head: headB, trusted: true, checked: true }]);
    for (const head of [headA, headB]) {
      assert.deepEqual(axes.filter(item => item.startsWith(head)).sort(), [`${head}:implementation`, `${head}:requirements`]);
    }
    assert.deepEqual(claim().deliveryReviews?.map(row => row.receipt.key.head), [headA, headB]);
    assert.equal(reviews.currentDeliveryReview(claim())?.key.head, headB);
    const approved = claim();
    assert.equal(reviews.currentDeliveryReview({ ...approved, number: 495 }), undefined);
    assert.equal(reviews.currentDeliveryReview({ ...approved, observedIssueRevision: "changed-body" }), undefined);
    assert.equal(reviews.currentDeliveryReview({ ...approved, approval: { ...approval, version: approval.version + 1 } }), undefined);
    assert.equal(reviews.currentDeliveryReview({ ...approved, pull: { ...active.pull, number: active.pull.number + 1, head: headB } }), undefined);
    scopeVersion = "updated-scope";
    assert.equal(reviews.currentDeliveryReview(approved), undefined);
    scopeVersion = "approved-scope";
    assert.equal(reviews.currentDeliveryReview(approved)?.status, "pass");
    now = Date.parse(verification.expiresAt);
    assert.equal(reviews.currentDeliveryReview(approved), undefined);
    assert.deepEqual(reviews.reviewStatus(approval.flowId, a.claimedBy)[0]?.reviews.map(row => row.current), [false, false]);
  });
}
