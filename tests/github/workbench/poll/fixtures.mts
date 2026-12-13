import assert from "node:assert/strict";
import {
  issueRevision, type IssueDetail, type IssuePull, type IssueTracker,
} from "../../../../src/connections/issue-tracker.mts";
import type { Claim } from "../../../../src/workbench/issue/dispatch.mts";
import { createIssueDeliveryPoll } from "../../../../src/workbench/issue/poll.mts";
import { createIssueReviewRepairs } from "../../../../src/workbench/issue/repair/dispatch.mts";
import { closeAcceptedRepairIssues } from "../../../../src/workbench/issue/repair/lifecycle.mts";
import { createIssueDeliveryReviews } from "../../../../src/workbench/issue/reviews.mts";

export function scanGate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

type PollOptions = Parameters<typeof createIssueDeliveryPoll>[0];
type PollPublisher = Parameters<PollOptions["queueReview"]>[2];

export function deliveryPollFixture(makePoll = createIssueDeliveryPoll,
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

export function activeAndHistoricalPollFixture(makePoll = createIssueDeliveryPoll) {
  const fixture = deliveryPollFixture(makePoll);
  for (let number = 30; number > 0; number--) fixture.seed(number, true);
  const active = fixture.seed(31, false);
  fixture.pulls.set(31, { ...active.pull, state: "CLOSED" });
  return fixture;
}
