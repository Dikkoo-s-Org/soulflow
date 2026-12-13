import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createIssueAutoMerge } from "../../../../src/workbench/issue/auto-merge.mts";
import { repo, head, repairHead, merge, policy, mergeKey, fixture } from "./fixtures.mts";
import { repairMergeKey, repairWrite, waitForDelivery, formalRepairFixture } from "./repair-fixture.mts";

test("AC-6 续修头首次预留前两轮资格检查重叠也只写入一次", async t => {
  const run = formalRepairFixture(t);
  run.start(false);
  await run.repair();
  await run.waitForReview(repairHead);
  const controller = new AbortController();
  const automation = createIssueAutoMerge(run.automation, repo, run.claims, () => run.reviewB, controller.signal, () => true);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  run.controls.beforeChecks = () => paused;
  run.allowChecks();
  let polls = 0;
  const sync = automation.afterSync(async () => { polls += 1; });
  const first = sync();
  await waitForDelivery("首次资格检查开始", () => run.checks.length === 1);
  const second = sync();
  try {
    await waitForDelivery("另一轮轮询开始", () => polls === 2);
    assert.equal(run.rows.size, 0);
    assert.deepEqual(run.writes, []);
  } finally { release(); }
  await Promise.all([first, second]);
  assert.deepEqual(run.writes, [repairWrite]);
  assert.equal(run.rows.get(repairMergeKey)?.merge, merge);
});

test("AC-6 正式续修 B 就绪后保存合并意图、请求回执和实际操作者", async t => {
  const run = formalRepairFixture(t);
  run.start();
  await run.repair();
  await run.waitForReview(repairHead);
  run.allowChecks();
  await waitForDelivery("成功回执及合并提交已保存", () => run.rows.get(repairMergeKey)?.merge === merge);
  await run.poll();
  assert.deepEqual(run.writes, [repairWrite]);
  assert.deepEqual([...run.rows.keys()], [repairMergeKey]);
  assert.deepEqual(run.calls.filter(action => action === "merge" || action.startsWith("auto-merge-")),
    ["auto-merge-reserved", "auto-merge-submitting", "merge", "auto-merge-acknowledged", "auto-merge-confirmed"]);
  assert.equal(run.rows.get(repairMergeKey)?.requestMerge, merge);
  assert.equal(run.rows.get(repairMergeKey)?.mergedBy, policy.account);
});

async function verifyLostRepairMergeResponse(t: TestContext, mergedBy: string) {
  const run = formalRepairFixture(t);
  run.start(false);
  await run.repair();
  await run.waitForReview(repairHead);
  const reviewed = run.reviewAttempts.find(attempt => attempt.requested === repairHead)?.receipt;
  assert.ok(reviewed);
  const controller = new AbortController();
  let release!: () => void;
  const response = new Promise<void>(resolve => { release = resolve; });
  run.controls.onMerge = async () => {
    await response;
    throw Error("GitHub 已受理合并，但响应丢失");
  };
  let syncs = 0;
  const automation = createIssueAutoMerge(run.automation, repo, run.claims, () => reviewed, controller.signal, () => true);
  const sync = automation.afterSync(async () => { await run.poll(); syncs += 1; });
  run.allowChecks();
  const first = sync();
  let overlapping: Promise<void> | undefined;
  try {
    await waitForDelivery("已向 GitHub 发出 B 的合并请求", () => run.writes.length === 1);
    overlapping = sync();
    await waitForDelivery("第二轮同步已回读 PR，原请求仍在等待响应", () => syncs === 2);
    assert.deepEqual(run.writes, [repairWrite]);
    assert.equal(run.rows.get(repairMergeKey)?.submitted, true);
  } finally {
    release();
    await Promise.all([first, overlapping]).finally(() => controller.abort());
  }
  assert.deepEqual(run.calls.filter(action => action === "merge" || action.startsWith("auto-merge-")),
    ["auto-merge-reserved", "auto-merge-submitting", "merge"]);
  await run.stop();
  const beforeRestart = run.mergeReads.length;
  run.start();
  await waitForDelivery("重建工作台后仍回读到开放的 B", () => run.mergeReads.slice(beforeRestart)
    .some(read => read.expected === repairHead && read.pull.head === repairHead && read.pull.state === "OPEN"));
  assert.deepEqual(run.writes, [repairWrite]);
  assert.equal(run.rows.get(repairMergeKey)?.merge, undefined);
  run.controls.pull = { ...run.controls.pull, state: "MERGED", mergeCommit: merge, mergedBy };
  await waitForDelivery("重建工作台后回读到实际合并结果", () => run.rows.get(repairMergeKey)?.merge === merge);
  await run.poll();
  assert.equal(run.rows.get(repairMergeKey)?.mergedBy, mergedBy);
  assert.ok(run.calls.includes("auto-merge-observed"));
  assert.equal(run.calls.includes("auto-merge-confirmed"), false);
  assert.deepEqual([...run.rows.keys()], [repairMergeKey]);
  assert.deepEqual(run.writes, [repairWrite]);
}

test("AC-6 B 的合并响应丢失后，重叠轮询与重启通过回读恢复原请求", t => verifyLostRepairMergeResponse(t, policy.account));
test("AC-6 B 的合并响应丢失后，回读另一维护者完成合并的结果", t => verifyLostRepairMergeResponse(t, "human-maintainer"));

test("AC-6 GitHub 明确拒绝 B 后，工作台重新核验并提交同一续修头", async t => {
  const run = formalRepairFixture(t);
  run.start();
  await run.repair();
  await run.waitForReview(repairHead);
  run.controls.rejectMerge = true;
  run.controls.onReject = () => { run.controls.checks = "pending"; };
  run.allowChecks();
  await waitForDelivery("明确拒绝后意图恢复为待提交", () => run.writes.length === 1
    && run.rows.get(repairMergeKey)?.submitted === false);
  await run.poll();
  assert.equal(run.writes.length, 1);
  const checksBeforeRetry = run.checks.length;
  const callsBeforeRetry = run.calls.length;
  run.controls.rejectMerge = false;
  run.allowChecks();
  await waitForDelivery("重新核验后保存合并提交", () => run.rows.get(repairMergeKey)?.merge === merge);
  assert.equal(run.checks[checksBeforeRetry]?.head, repairHead);
  const retryCalls = run.calls.slice(callsBeforeRetry);
  const checkIndex = retryCalls.indexOf("checks");
  assert.ok(checkIndex >= 0 && checkIndex < retryCalls.indexOf("merge"));
  assert.deepEqual(run.writes, [repairWrite, repairWrite]);
  assert.deepEqual([...run.rows.keys()], [repairMergeKey]);
});

test("AC3 重叠轮询、合并响应丢失和重启均通过回读确认原意图", async () => {
  const { start, calls, controls, rows } = fixture();
  let entered!: () => void;
  let release!: () => void;
  const submitted = new Promise<void>(resolve => { entered = resolve; });
  const lostResponse = new Promise<void>(resolve => { release = resolve; });
  controls.onMerge = async () => {
    entered();
    await lostResponse;
    throw Error("lost response");
  };
  const workbench = start();
  await workbench.recordReview();
  const first = workbench.sync();
  await submitted;
  const overlapping = workbench.sync();
  release();
  await Promise.all([first, overlapping]);
  assert.equal(calls.filter(call => call === "merge").length, 1);
  assert.equal(calls.at(-1), "find");
  const restarted = start();
  const beforeRestart = calls.length;
  await restarted.sync();
  assert.deepEqual(calls.slice(beforeRestart), ["poll", "find"]);
  controls.pull = { ...controls.pull, state: "MERGED", mergeCommit: merge, mergedBy: "human-maintainer" };
  await restarted.sync();
  assert.deepEqual(calls.slice(-3), ["poll", "find", "auto-merge-observed"]);
  assert.equal(calls.filter(call => call === "merge").length, 1);
  const result = rows.get(mergeKey);
  assert.equal(result?.kind === "intent" && result.merge, merge);
  assert.equal(result?.mergedBy, "human-maintainer");
});

test("AC-3 重启重新核对已保留但尚未发出的合并", async () => {
  const { start, calls, rows, receipts, claim } = fixture();
  const pull = claim.pull;
  const target = claim.target;
  const approval = claim.approval;
  assert.ok(pull?.head && target && approval);
  rows.set(mergeKey, { kind: "intent", issue: claim.number, pull: pull.number, branch: target.branch,
    base: policy.base, head: pull.head, account: policy.account, packetId: receipts.review.packetId, flowId: approval.flowId,
    submitted: false });
  const restarted = start();
  restarted.recordReview();
  await restarted.sync();
  assert.equal(calls.filter(call => call === "merge").length, 1);
  assert.equal(rows.get(mergeKey)?.merge, merge);
});

test("AC-2 最后读取 PR 期间复核失效时保留意图，未跨过提交边界", async () => {
  const { start, calls, rows, receipts, controls } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.beforeMerge = () => { receipts.version = "revoked"; };
  await workbench.sync();
  assert.equal(rows.get(mergeKey)?.submitted, false);
  assert.equal(calls.includes("merge"), false);
  const restarted = start();
  controls.beforeMerge = () => {};
  restarted.recordReview();
  await restarted.sync();
  assert.equal(rows.get(mergeKey)?.merge, merge);
});

test("AC-3 PR 切到新头再切回旧头时，原提交意图仍在并继续只回读", async () => {
  const { start, calls, rows, receipts, controls, claim } = fixture();
  const workbench = start();
  const pull = claim.pull;
  const target = claim.target;
  function useHead(next: string) {
    assert.ok(pull && target);
    pull.head = next;
    target.head = next;
    controls.pull.head = next;
    receipts.review.key.head = next;
    workbench.recordReview();
  }
  controls.onMerge = async () => { throw Error("结果丢失"); };
  useHead(head);
  await workbench.sync();
  const next = "1".repeat(40);
  controls.beforeMerge = () => { throw Error("新头请求未发出"); };
  useHead(next);
  await workbench.sync();
  assert.equal(rows.get(`pull:19:${next}`)?.submitted, false);
  assert.equal(rows.get(mergeKey)?.submitted, true);
  controls.beforeMerge = () => {};
  useHead(head);
  await workbench.sync();
  assert.equal(calls.filter(call => call === "merge").length, 1);
});
