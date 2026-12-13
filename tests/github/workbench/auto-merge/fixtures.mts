import assert from "node:assert/strict";
import type { Checkpoint } from "../../../../src/audit/contracts.mts";
import {
  issueRevision, type DeliveryTracker, type IssueMergeChecks, type IssuePull,
} from "../../../../src/connections/issue-tracker.mts";
import type { GitHubIssueEvent } from "../../../../src/delivery/issue/events.mts";
import type { Claim } from "../../../../src/delivery/issue/state.mts";
import type { DeliveryReviewReceipt } from "../../../../src/planning/delivery-review.mts";
import { qualityPolicyVersion } from "../../../../src/planning/tickets/quality/policy.mts";
import { createIssueAutoMerge, type AutoMergeRecord } from "../../../../src/workbench/issue/auto-merge.mts";

export const repo = "example/project";
export const head = "a".repeat(40);
export const repairHead = "1".repeat(40);
export const baseHead = "b".repeat(40);
export const merge = "c".repeat(40);
export const policy = { repo, base: "main", account: "merge-user", branchRestricted: true } as const;
const finding = { status: "pass" as const, summary: "verified", evidence: [{ ref: "evidence", quote: "verified" }] };
export const mergeKey = `pull:19:${head}`;

export function fixture() {
  const issue = { number: 7, state: "OPEN", title: "Deliver feature", body: "Add feature", url: "", assignees: ["author"] };
  const pull: IssuePull = { number: 19, url: "", state: "OPEN", draft: false, head, baseName: "main", ci: "SUCCESS",
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" };
  const quality = { policy: qualityPolicyVersion, flowDigest: "e".repeat(64), batchDigest: "f".repeat(64) };
  const claim: Claim = { ...issue, pull, pulls: [pull], target: { branch: "feat/7-0123456789ab", head }, account: "author",
    claimedBy: "implementer", requestId: "request", syncedAt: 0, phase: "submitted",
    delivery: { baseRevision: baseHead, instructions: "实现功能", dependsOn: [], files: ["src/workbench/demo-server.mts"] },
    approval: { flowId: "flow", planId: "plan", version: 1, quality, issueRevision: issueRevision(issue) } };
  const receipts: { review: DeliveryReviewReceipt; version: string } = {
    review: { packetId: "d".repeat(64), key: { repo, issue: 7, issueRevision: issueRevision(issue), pull: 19, head,
      mergeBase: baseHead, plan: { id: "plan", version: 1, quality } },
    implementation: finding, requirements: { criteria: [{ criterion: "C1", ...finding }] }, status: "pass" },
    version: "test-verification",
  };
  const rows = new Map<string, AutoMergeRecord>();
  const calls: string[] = [];
  const writes: Parameters<NonNullable<DeliveryTracker["delivery"]["merge"]>>[0][] = [];
  const store: Checkpoint<AutoMergeRecord, GitHubIssueEvent> = {
    load: () => [...rows.values()].map(row => structuredClone(row)),
    save(id, row, event) {
      rows.set(id, structuredClone(row));
      if (event) calls.push(event.details.action);
      return true;
    },
  };
  const controls: { pull: IssuePull; checks: IssueMergeChecks; issueState: string; rejectMerge: boolean;
    onReject?: () => void;
    beforeChecks: () => void | Promise<void>; beforeMerge: () => void | Promise<void>; onMerge: () => Promise<void> } = {
    pull: { ...pull }, checks: { baseRevision: baseHead }, issueState: "OPEN", rejectMerge: false,
    beforeChecks() {}, beforeMerge() {}, async onMerge() {
      controls.pull = { ...controls.pull, state: "MERGED", mergeCommit: merge, mergedBy: policy.account };
    },
  };
  const connection: DeliveryTracker = {
    repo, async candidates() { return []; }, async read() { return { ...issue, state: controls.issueState, pulls: [controls.pull] }; },
    async account() { return policy.account; }, async assign() { throw Error("unexpected assignment"); },
    delivery: {
      async checkout() { throw Error("unexpected checkout"); }, async publish() { throw Error("unexpected publication"); },
      async find() { calls.push("find"); return { ...controls.pull }; },
      async reviewChanges(_pull, _signal, expectedBase) {
        assert.equal(expectedBase, baseHead);
        return { mergeBase: baseHead, files: [] };
      },
      async mergeChecks() {
        calls.push("checks");
        await controls.beforeChecks();
        return controls.checks;
      },
      async merge(value, _signal, beforeWrite) {
        assert.deepEqual(value, { number: pull.number, head: controls.pull.head, base: policy.base, baseRevision: baseHead });
        await controls.beforeMerge();
        await beforeWrite();
        assert.equal(rows.get(`pull:${pull.number}:${value.head}`)?.submitted, true);
        calls.push("merge");
        writes.push({ ...value });
        if (controls.rejectMerge) {
          controls.onReject?.();
          return null;
        }
        await controls.onMerge();
        return merge;
      },
    },
  };
  const claims = new Map([[claim.number, claim]]);
  const signal = new AbortController().signal;
  let persisted: { review: DeliveryReviewReceipt; version: string } | undefined;
  function start() {
    const currentReview = () => {
      if (!persisted || persisted.version !== receipts.version) return;
      const verification = persisted.review.key.verification;
      if (!verification || Date.parse(verification.expiresAt) > Date.now()) return persisted.review;
    };
    const automation = createIssueAutoMerge({ policy, connection, store }, repo, claims,
      currentReview, signal, () => true);
    return {
      sync: automation.afterSync(async () => { calls.push("poll"); }),
      recordReview: () => { persisted = structuredClone(receipts); },
    };
  }
  return { start, calls, controls, receipts, rows, claim, claims, connection, store, writes };
}
