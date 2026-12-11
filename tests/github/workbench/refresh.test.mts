import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import { issueRevision, type IssueDetail, type IssuePull, type IssueTracker } from "../../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { createIssueDeliveryPoll } from "../../../src/workbench/issue/poll.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../../../src/workbench/issue/publication.mts";
import { createIssueReviewRepairs } from "../../../src/workbench/issue/repair/dispatch.mts";
import { closeAcceptedRepairIssues, managedRepairRound } from "../../../src/workbench/issue/repair/lifecycle.mts";
import { repairFromApproval } from "../../../src/workbench/issue/repair/proposal.mts";
import { createIssueDeliveryReviews } from "../../../src/workbench/issue/reviews.mts";
import { readyQualityFlow } from "../../fixtures/planning-quality.mts";
import { discoveryPollMs, candidateIssue, waitForDiscovery, discoveryWorkbench } from "../../fixtures/github/workbench.mts";

function scanGate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

type PollOptions = Parameters<typeof createIssueDeliveryPoll>[0];
type PollPublisher = Parameters<PollOptions["queueReview"]>[2];

function deliveryPollFixture(makePoll = createIssueDeliveryPoll,
  trackerOptions: Partial<Pick<IssueTracker, "repo" | "account" | "repairIssues">> = {}, reviewEnabled = true) {
  const claims = new Map<number, Claim>();
  const issues = new Map<number, IssueDetail>();
  const pulls = new Map<number, IssuePull>();
  const controller = new AbortController();
  const calls: string[] = [];
  const audit: string[] = [];
  const hooks: {
    beforeFind?: (number: number) => Promise<void>;
    beforeRead?: (number: number) => Promise<void>;
    beforeReview?: (number: number) => void;
    closeRepairs?: typeof closeAcceptedRepairIssues;
  } = {};
  const tracker: IssueTracker = {
    repo: "example/repo",
    account: async () => "member",
    candidates: async () => [],
    async read(number) {
      calls.push(`issue:${number}`);
      await hooks.beforeRead?.(number);
      const issue = issues.get(number);
      assert.ok(issue);
      return issue;
    },
    assign: async () => assert.fail("轮询不认领工单"),
    ...trackerOptions,
  };
  const publisher: Pick<PollPublisher, "find" | "reviewChanges"> = {
    async find(branch) {
      const number = Number(branch.slice("issue-".length));
      calls.push(`pr:${number}`);
      await hooks.beforeFind?.(number);
      return pulls.get(number);
    },
    reviewChanges: async () => assert.fail("此夹具由复核入口返回收据"),
  };
  const save: PollOptions["save"] = (claim, event) => {
    claims.set(claim.number, claim);
    if (event) audit.push(`${event}:${claim.number}`);
    if (event !== "delivery-review-pass") calls.push(`save:${claim.number}`);
  };
  const delivery: PollOptions["delivery"] = reviewEnabled ? {
    review: async ({ number, approval, pull }) => {
      hooks.beforeReview?.(number);
      assert.ok(approval?.quality && pull?.head);
      return { packetId: `review-${pull.number}`, status: "pass", key: {
        repo: tracker.repo, issue: pull.number - 100, issueRevision: approval.issueRevision, pull: pull.number,
        head: pull.head, mergeBase: pull.head, plan: { id: approval.planId, version: approval.version, quality: approval.quality },
      }, implementation: { status: "pass", summary: "代码核对", evidence: [{ ref: "change:src/main.mts", quote: "代码依据" }] },
      requirements: { criteria: [{ criterion: "AC-1", status: "pass", summary: "验收核对",
        evidence: [{ ref: "criterion:AC-1", quote: "需求依据" }] }] } };
    },
  } : undefined;
  const pollTracker = Object.assign(tracker, { fixturePublisher: publisher });
  const connectionFor = () => pollTracker;
  const permits = () => true;
  const { signal } = controller;
  const reviews = createIssueDeliveryReviews({ claims, delivery, repo: tracker.repo, signal, maxActive: 1,
    connectionFor, save, permits, log: () => true, syncDelivery: async () => assert.fail("此夹具直接同步") });
  const repairs = createIssueReviewRepairs({ claims, delivery: undefined, jobs: new Set(), maxActive: 1, signal,
    repo: tracker.repo, connectionFor, save, permits, subject: number => `${tracker.repo}#${number}`, stillAssignee: () => true,
    activeReviewScope: reviews.activeReviewScope, currentRepair: reviews.currentRepair });
  const poll = makePoll({ claims, delivery, signal, connectionFor, save,
    confirmReviewFix: repairs.confirmReviewFix, queueReview: reviews.queueReview, markRepairClosed: reviews.markRepairClosed,
    dispatchReady: retry => calls.push(`dispatch:${retry}`),
  }, {
    publisherFor: () => publisher as PollPublisher,
    closeRepairs: (...args) => (hooks.closeRepairs ?? closeAcceptedRepairIssues)(...args),
  });

  function seed(number: number, terminal: boolean, phase: "submitted" | "uncertain" = "submitted") {
    const head = number.toString(16).padStart(40, "0");
    const pull: IssuePull = { number: number + 100, url: `https://github.com/${tracker.repo}/pull/${number + 100}`,
      head, baseName: "main", ...(terminal ? { state: "MERGED", ci: "SUCCESS", mergeCommit: "b".repeat(40) } : { state: "OPEN" }) };
    const issue: IssueDetail = { number, title: `工单 ${number}`, body: "核对验收", state: terminal ? "CLOSED" : "OPEN",
      assignees: ["member"], pulls: [pull], url: `https://github.com/${tracker.repo}/issues/${number}` };
    const target = { branch: `issue-${number}`, head, base: "main" };
    const claim: Claim = { ...issue, pull, target, phase, syncedAt: 0, requestId: `fixture-${number}`, claimedBy: "implementer",
      account: "member", approval: { flowId: "fixture", planId: "plan", version: 7, issueRevision: issueRevision(issue),
        quality: { policy: 1, flowDigest: "c".repeat(64), batchDigest: "d".repeat(64) } } };
    issues.set(number, issue);
    pulls.set(number, pull);
    claims.set(number, claim);
    return { claim, issue, pull, target };
  }

  return { claims, issues, pulls, controller, calls, audit, hooks, poll, seed, tracker, pendingReviews: reviews.pending };
}

function activeAndHistoricalPollFixture(makePoll = createIssueDeliveryPoll) {
  const fixture = deliveryPollFixture(makePoll);
  for (let number = 30; number > 0; number--) fixture.seed(number, true);
  const active = fixture.seed(31, false);
  fixture.pulls.set(31, { ...active.pull, state: "CLOSED" });
  return fixture;
}

test("AC-1 基线 fc9915bb 在活跃工单前各读取三十次历史 PR 和 Issue", {
  skip: process.env.SOULFLOW_TEST_POLL_BASELINE === "1" ? false : "需要包含 fc9915bb 的 Git 历史",
}, async t => {
  const root = new URL("../../../", import.meta.url);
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
  const { createIssueDeliveryPoll: baselinePoll } = await import(pathToFileURL(sourcePath).href) as typeof import("../../../src/workbench/issue/poll.mts");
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
  const cliUrl = new URL("../../../src/workbench/cli.mts", import.meta.url).href;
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
