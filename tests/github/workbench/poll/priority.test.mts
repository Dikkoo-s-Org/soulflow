import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import type { IssuePull } from "../../../../src/connections/issue-tracker.mts";
import type { Claim } from "../../../../src/workbench/issue/dispatch.mts";
import { waitForDiscovery } from "../../../fixtures/github/workbench.mts";
import { scanGate, deliveryPollFixture, activeAndHistoricalPollFixture } from "./fixtures.mts";

test("AC-1 基线 fc9915bb 在活跃工单前各读取三十次历史 PR 和 Issue", {
  skip: process.env.SOULFLOW_TEST_POLL_BASELINE === "1" ? false : "需要包含 fc9915bb 的 Git 历史",
}, async t => {
  const root = new URL("../../../../", import.meta.url);
  const pollUrl = new URL("src/workbench/issue/poll.mts", root);
  const trackerUrl = new URL("src/connections/issue-tracker.mts", root).href;
  const baseline = spawnSync("git", ["show", "fc9915bb:src/workbench/issue/poll.mts"], {
    cwd: fileURLToPath(root), encoding: "utf8", timeout: 10_000,
  });
  assert.equal(baseline.status, 0, baseline.error?.message ?? baseline.stderr);

  // 基线从连接取得发布器，两版轮询共用同一个 GitHub 读取夹具。
  const trackerModule = `export * from ${JSON.stringify(trackerUrl)}; export const issuePublisher = tracker => tracker.fixturePublisher;`;
  const trackerShim = `data:text/javascript,${encodeURIComponent(trackerModule)}`;
  const source = baseline.stdout.replace(/\bfrom "(\.{1,2}\/[^"\n]+)"/g, (_match, specifier: string) => {
    const dependency = new URL(specifier, pollUrl).href;
    return `from ${JSON.stringify(dependency === trackerUrl ? trackerShim : dependency)}`;
  });
  const workspace = await mkdtemp(join(tmpdir(), "souflow-poll-baseline-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const sourcePath = join(workspace, "poll.mts");
  await writeFile(sourcePath, source);
  const { createIssueDeliveryPoll: baselinePoll } = await import(pathToFileURL(sourcePath).href) as typeof import("../../../../src/workbench/issue/poll.mts");
  const fixture = activeAndHistoricalPollFixture(baselinePoll);
  await fixture.poll.sync();
  const active = fixture.calls.indexOf("pr:31");
  assert.ok(active >= 0);
  const preceding = fixture.calls.slice(0, active);
  const numbers = Array.from({ length: 30 }, (_, index) => 30 - index);
  assert.deepEqual(preceding.filter(call => call.startsWith("pr:")), numbers.map(number => `pr:${number}`));
  assert.deepEqual(preceding.filter(call => call.startsWith("issue:")), numbers.map(number => `issue:${number}`));
  assert.equal(fixture.claims.get(31)?.pull?.state, "CLOSED");
});

test("AC-1 后台先同步活跃工单并派发，十轮按编号读完三十张历史工单", async () => {
  const fixture = activeAndHistoricalPollFixture();
  const visited: string[] = [];
  for (let round = 0; round < 10; round++) {
    fixture.calls.length = 0;
    await fixture.poll.sync();
    const dispatch = fixture.calls.indexOf("dispatch:false");
    const beforeActive = fixture.calls.slice(0, fixture.calls.indexOf("pr:31"));
    assert.equal(beforeActive.filter(call => /^(pr|issue):/.test(call)).length, 0, "活跃 PR 前的历史读取次数");
    assert.deepEqual(fixture.calls.slice(0, dispatch), ["pr:31", "issue:31", ...(round === 0 ? ["save:31"] : [])]);
    assert.deepEqual(fixture.calls.filter(call => call.startsWith("dispatch:")), ["dispatch:false"]);
    const expected = [round * 3 + 1, round * 3 + 2, round * 3 + 3];
    const reads = fixture.calls.slice(dispatch + 1).filter(call => /^(pr|issue):/.test(call));
    assert.deepEqual(reads, expected.flatMap(number => [`pr:${number}`, `issue:${number}`]));
    visited.push(...reads.filter(call => call.startsWith("pr:")));
  }
  assert.equal(new Set(visited).size, 30);
  assert.equal(fixture.claims.get(31)?.pull?.state, "CLOSED");
});

test("AC-1 发布未确认和 CI 未结束的工单优先，空优先组仍派发，重开的工单下一轮优先", async () => {
  const priority = deliveryPollFixture();
  priority.seed(1, true, "uncertain");
  const checking = priority.seed(2, true);
  const pending: IssuePull = { ...checking.pull, ci: "PENDING" };
  priority.claims.set(2, { ...checking.claim, pull: pending });
  priority.pulls.set(2, pending);
  priority.seed(3, true);
  await priority.poll.sync();
  assert.deepEqual(priority.calls.slice(0, 8), ["pr:1", "issue:1", "save:1", "pr:2", "issue:2", "save:2", "dispatch:false", "pr:3"]);
  assert.equal(priority.claims.get(1)?.phase, "submitted");
  assert.equal(priority.claims.get(2)?.pull?.ci, "PENDING");

  const history = deliveryPollFixture();
  const reopened = history.seed(1, true);
  for (const number of [2, 3, 4]) history.seed(number, true);
  history.issues.set(1, { ...reopened.issue, state: "OPEN" });
  await history.poll.sync();
  assert.deepEqual(history.calls.slice(0, 4), ["dispatch:false", "pr:1", "issue:1", "save:1"]);
  assert.equal(history.claims.get(1)?.state, "OPEN");
  history.calls.length = 0;
  await history.poll.sync();
  assert.deepEqual(history.calls.slice(0, 4), ["pr:1", "issue:1", "dispatch:false", "pr:4"]);
  assert.deepEqual(history.calls.filter(call => call.startsWith("dispatch:")), ["dispatch:false"]);
});

test("AC-2 历史读取挂起时已保存活跃状态并派发，普通同步共用整轮，复核重试随后继续轮转", { timeout: 15_000 }, async () => {
  const fixture = deliveryPollFixture();
  for (let number = 1; number <= 7; number++) fixture.seed(number, true);
  const unavailable = fixture.issues.get(2);
  assert.ok(unavailable);
  fixture.issues.set(2, { ...unavailable, state: "OPEN" });
  const active = fixture.seed(20, false);
  fixture.pulls.set(20, { ...active.pull, state: "CLOSED" });
  const blocked = scanGate();
  let fail = true;
  fixture.hooks.beforeFind = async number => {
    if (number !== 1 || !fail) return;
    await blocked.ready;
    throw Error("PR 读取失败");
  };
  fixture.hooks.beforeRead = async number => {
    if (number === 2 && fail) throw Error("Issue 读取失败");
  };
  const first = fixture.poll.sync();
  const failure = assert.rejects(first, /部分 GitHub PR 暂时无法读取/);
  let retry: Promise<void> | undefined;
  try {
    await waitForDiscovery(() => fixture.calls.includes("pr:1"));
    assert.deepEqual(fixture.calls, ["pr:20", "issue:20", "save:20", "dispatch:false", "pr:1"]);
    assert.equal(fixture.claims.get(20)?.pull?.state, "CLOSED");
    assert.equal(fixture.poll.sync(), first);
    retry = fixture.poll.sync(true);
    await delay(0);
    assert.equal(fixture.poll.current(), first);
    assert.equal(fixture.calls.at(-1), "pr:1");
    blocked.release();
    await failure;
    await retry;
  } finally {
    blocked.release();
    await Promise.allSettled(retry ? [failure, retry] : [failure]);
  }
  assert.deepEqual(fixture.calls.filter(call => call.startsWith("pr:")), ["pr:20", "pr:1", "pr:2", "pr:3", "pr:20", "pr:4", "pr:5", "pr:6"]);
  assert.deepEqual(fixture.calls.filter(call => call.startsWith("dispatch:")), ["dispatch:false", "dispatch:true"]);
  assert.equal(fixture.claims.get(2)?.state, "CLOSED");
  assert.equal(fixture.poll.current(), undefined);

  fail = false;
  fixture.calls.length = 0;
  await fixture.poll.sync();
  assert.deepEqual(fixture.calls.filter(call => call.startsWith("pr:")), ["pr:20", "pr:7", "pr:1", "pr:2"]);
  assert.equal(fixture.claims.get(2)?.state, "OPEN");
});

test("AC-1 / AC-2 续修与验收关单优先，关单失败后仍派发，关单成功后的下一轮按历史配额回读", async () => {
  const fixture = deliveryPollFixture();
  fixture.seed(1, true);
  const publishing = fixture.seed(2, true);
  const accepted = fixture.seed(3, true);
  const pendingHead = "a".repeat(40);
  fixture.claims.set(2, { ...publishing.claim,
    reviewFix: { from: publishing.target.head, state: "publishing", pendingHead, base: "main", repairId: "repair" },
    reviewRepairs: [{ id: "repair", head: publishing.target.head, decision: "approved", at: 1 }],
  });
  fixture.pulls.set(2, { ...publishing.pull, head: pendingHead });
  assert.ok(accepted.pull.mergeCommit);
  const repairIssue = 42;
  const repairId = "accepted-repair";
  type RepairRound = NonNullable<Claim["reviewRepairs"]>[number];
  const publication: NonNullable<RepairRound["publication"]> = {
    root: repairId,
    pull: accepted.pull.number,
    files: [],
    get batch(): never {
      return assert.fail("注入关单故障的轮询用例无需读取发布批次");
    },
  };
  fixture.claims.set(3, { ...accepted.claim, repairAcceptance: { pull: accepted.pull.number, head: accepted.target.head,
    mergeCommit: accepted.pull.mergeCommit, packetId: "accepted-review", actor: "reviewer", at: 1, closedIssues: [] },
  reviewRepairs: [{ id: repairId, head: accepted.target.head, decision: "approved", at: 1, issue: repairIssue,
    completedHead: accepted.target.head, publication }] });
  let failClose = true;
  fixture.hooks.closeRepairs = async (claim, pull, _tracker, _signal, markClosed) => {
    const acceptance = claim.repairAcceptance;
    if (!acceptance || acceptance.closedIssues.includes(repairIssue)) return;
    assert.equal(claim.number, 3);
    assert.equal(pull.head, acceptance.head);
    fixture.calls.push(`close:${claim.number}`);
    if (failClose) throw Error("修复工单暂时无法关闭");
    markClosed(repairIssue);
  };
  await assert.rejects(fixture.poll.sync(), /部分 GitHub PR 暂时无法读取/);
  await Promise.all(fixture.pendingReviews());
  assert.deepEqual(fixture.calls.slice(0, 10), ["pr:2", "issue:2", "save:2", "pr:3", "issue:3", "save:3", "close:3", "dispatch:false", "pr:1", "issue:1"]);
  assert.equal(fixture.claims.get(2)?.reviewFix?.state, "complete");
  assert.equal(fixture.claims.get(2)?.target?.head, pendingHead);
  assert.equal(fixture.claims.get(2)?.reviewRepairs?.[0]?.completedHead, pendingHead);
  assert.deepEqual(fixture.claims.get(3)?.repairAcceptance?.closedIssues, []);
  assert.ok(fixture.audit.includes("review-fix-published:2"));
  assert.ok(fixture.audit.includes("delivery-review-pass:1"));
  assert.ok(!fixture.audit.includes("repair-acceptance-closed-issue:3"));

  failClose = false;
  fixture.calls.length = 0;
  await fixture.poll.sync();
  assert.deepEqual(fixture.calls.slice(0, 5), ["pr:3", "issue:3", "close:3", "save:3", "dispatch:false"]);
  assert.deepEqual(fixture.claims.get(3)?.repairAcceptance?.closedIssues, [repairIssue]);
  assert.ok(fixture.audit.includes("repair-acceptance-closed-issue:3"));

  for (const number of [4, 5, 6]) fixture.seed(number, true);
  fixture.calls.length = 0;
  await fixture.poll.sync();
  assert.deepEqual(fixture.calls.filter(call => /^(dispatch|pr|issue|close):/.test(call)), [
    "dispatch:false", "pr:2", "issue:2", "pr:3", "issue:3", "pr:4", "issue:4",
  ]);
  assert.deepEqual(fixture.claims.get(3)?.repairAcceptance?.closedIssues, [repairIssue]);
});

test("AC-2 已批准但尚无完成回执的续修在派发前优先回读", async () => {
  const fixture = deliveryPollFixture();
  fixture.seed(1, true);
  const pending = fixture.seed(2, true);
  fixture.claims.set(2, { ...pending.claim, reviewRepairs: [
    { id: "approved-repair", decision: "approved", head: pending.target.head, at: 1 },
  ] });

  await fixture.poll.sync();

  assert.deepEqual(fixture.calls.filter(call => /^(dispatch|pr|issue):/.test(call)), [
    "pr:2", "issue:2", "dispatch:false", "pr:1", "issue:1",
  ]);
});

test("AC-2 显式复核重试在后续历史批次继续执行", async () => {
  const fixture = deliveryPollFixture();
  for (let number = 1; number <= 6; number++) fixture.seed(number, true);
  const attempts: number[] = [];
  let fail = true;
  fixture.hooks.beforeReview = number => {
    attempts.push(number);
    if (fail) throw Error("复核连接暂时不可用");
  };

  await fixture.poll.sync();
  await Promise.all(fixture.pendingReviews());
  assert.deepEqual(attempts, [1, 2, 3]);
  fail = false;
  await fixture.poll.sync(true);
  await Promise.all(fixture.pendingReviews());
  assert.deepEqual(attempts, [1, 2, 3, 4, 5, 6]);
  await fixture.poll.sync();
  await Promise.all(fixture.pendingReviews());
  assert.deepEqual(attempts, [1, 2, 3, 4, 5, 6, 1, 2, 3]);
  assert.ok([...fixture.claims.values()].every(claim => claim.deliveryReviews?.[0]?.receipt.status === "pass"));
});
