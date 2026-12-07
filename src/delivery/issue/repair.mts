import type { CandidateFile } from "../../execution/code-worker/protocol.mts";
import type { FailedReviewDraft } from "../../execution/candidate/failed-draft.mts";
import type { DeliveryReviewReceipt } from "../../planning/delivery-review.mts";
import type { PlannedIssueBatch } from "../execution-contracts.mts";

export type RepairContinuation = {
  repairId: string; head: string; rounds: { failure: string; diagnostics: string[]; candidate: string }[];
  stopped?: string; integrationRevision?: string; integrationPreflightRetried?: true;
  integrationAssertionRetry?: { failure: string; candidate: string; tree: string };
};
export type RepairRound = {
  id: string; head: string; decision: "approved" | "declined"; at: number;
  issue?: number; completedHead?: string;
  publication?: { batch: PlannedIssueBatch; root: string; pull: number; files: string[]; commentPrepared?: true };
};
export type RepairAcceptanceTarget = { pull: number; head: string; mergeCommit: string; packetId: string };
export type RepairAcceptance = RepairAcceptanceTarget & { actor: string; at: number; closedIssues: number[] };
export type ReviewFix = {
  from: string; state: "running" | "publishing" | "complete" | "failed"; pendingHead?: string; base?: string; repairId?: string;
  testFiles?: string[]; retriedTests?: boolean; testFailureNote?: string; testCheckFailed?: boolean; replayedDraft?: FailedReviewDraft;
  replayedCandidate?: { sha256: string; digest: string; files: CandidateFile[] };
};

export type IssueRepairState = {
  observedIssueRevision?: string;
  observedReviewLink?: boolean;
  deliveryReviews?: { observed: string; receipt: DeliveryReviewReceipt; recordedAt?: number }[];
  repairContinuation?: RepairContinuation;
  reviewFix?: ReviewFix;
  reviewTestFiles?: string[];
  reviewRepairs?: RepairRound[];
  repairAcceptance?: RepairAcceptance;
};
