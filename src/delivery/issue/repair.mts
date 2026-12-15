import type { CandidateFile, FailedReviewDraft } from "../candidate-evidence.mts";
import type { DeliveryReviewReceipt } from "../../planning/delivery-review.mts";
import type { PlannedIssueBatch } from "../execution-contracts.mts";

import type { DeliveryValidation } from "../validation.mts";

// 补验只生成复核证据，按许可独立持久化，不覆盖原交付凭据。
export type RecheckPermit = { repo: string; issue: number; issueRevision: string; pull: number; head: string;
  base: string; baseRevision: string };
export type RecheckRecord = { id: string; permit: RecheckPermit; authorization: string; mergeBase: string } & (
  { state: "started" | "failed" }
  | { state: "complete"; tree: string; validation: DeliveryValidation; digest: string });

export type RepairContinuation = {
  repairId: string; head: string; rounds: { failure: string; diagnostics: string[]; candidate: string }[];
  stopped?: string; integrationRevision?: string; integrationPreflightRetried?: true;
  integrationAssertionRetry?: { failure: string; candidate: string; tree: string };
};
export type RepairRound = {
  id: string; head: string; decision: "approved" | "declined"; at: number;
  issue?: number; completedHead?: string; title?: string;
  publication?: { batch: PlannedIssueBatch; root: string; pull: number; files: string[]; commentPrepared?: true };
};
export type RepairAcceptanceTarget = { pull: number; head: string; mergeCommit: string; packetId: string };
export type RepairAcceptance = RepairAcceptanceTarget & { actor: string; at: number; closedIssues: number[] };
export type ReviewFix = {
  from: string; state: "running" | "publishing" | "complete" | "failed"; pendingHead?: string; base?: string; repairId?: string;
  receiptDigest?: string | null;
  testFiles?: string[]; retriedTests?: boolean; testFailureNote?: string; testCheckFailed?: boolean; replayedDraft?: FailedReviewDraft;
  replayedCandidate?: { sha256: string; digest: string; files: CandidateFile[] };
};

export type IssueRepairState = {
  // 当前受检头的凭据独立于下一轮的运行状态。null 表示旧适配器未提供目标版本。
  reviewRunDigest?: string | null;
  observedIssueRevision?: string;
  observedReviewLink?: boolean;
  deliveryReviews?: { observed: string; receipt: DeliveryReviewReceipt; recordedAt?: number;
    evidencePolicy?: "issue-leaf-v1" }[];
  repairContinuation?: RepairContinuation;
  reviewFix?: ReviewFix;
  reviewTestFiles?: string[];
  reviewRepairs?: RepairRound[];
  repairAcceptance?: RepairAcceptance;
};
