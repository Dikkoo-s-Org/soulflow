import assert from "node:assert/strict";
import test from "node:test";
import { openActivityStore } from "../../../../src/audit/store.mts";
import type { IssueTracker } from "../../../../src/connections/issue-tracker.mts";
import type { Claim } from "../../../../src/workbench/issue/dispatch.mts";
import { createIssueDeliveryPoll } from "../../../../src/workbench/issue/poll.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../../../../src/workbench/issue/publication.mts";
import { managedRepairRound } from "../../../../src/workbench/issue/repair/lifecycle.mts";
import { repairFromApproval } from "../../../../src/workbench/issue/repair/proposal.mts";
import { candidateIssue, waitForDiscovery, discoveryWorkbench } from "../../../fixtures/github/workbench.mts";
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
