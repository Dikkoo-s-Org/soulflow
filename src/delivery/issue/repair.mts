import { isPositiveInteger, isRecord, isText, uuidPattern } from "../../audit/checkpoint-validation.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { exactKeys } from "../../integrity/fields.mts";
import { sha256HexPattern } from "../../integrity/sha256.mts";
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
const takeoverChecks = ["account", "approval", "pull", "from", "head", "scope"] as const;
export type TakeoverVerification = Record<(typeof takeoverChecks)[number], "verified" | "unknown">;
export type TakeoverOutcome = "completed" | "failed" | "interrupted";
export type TakeoverRecord = {
  id: string; binding: string; kind: "codex" | "manual"; actor: string; account: string;
  pull?: number; from?: string; branch?: string; base?: string;
  started: { at: number; verification: TakeoverVerification };
  ended?: { at: number; outcome: TakeoverOutcome; head?: string; files?: string[]; verification: TakeoverVerification };
};

export function isTakeoverOutcome(value: unknown): value is TakeoverOutcome {
  return value === "completed" || value === "failed" || value === "interrupted";
}

function isTakeoverReceipt(value: unknown): value is { at: number; verification: TakeoverVerification } & Record<string, unknown> {
  if (!isRecord(value) || typeof value.at !== "number" || !Number.isFinite(value.at) || !isRecord(value.verification)) return false;
  const { verification } = value;
  return Object.keys(verification).length === takeoverChecks.length
    && takeoverChecks.every(key => verification[key] === "unknown" || verification[key] === "verified");
}

export function isStoredTakeover(value: unknown): value is TakeoverRecord {
  if (!isRecord(value) || !exactKeys(value, ["id", "binding", "kind", "actor", "account", "started"], ["pull", "from", "branch", "base", "ended"])
    || !exactKeys(value.started, ["at", "verification"])
    || (value.ended !== undefined && !exactKeys(value.ended, ["at", "verification", "outcome"], ["head", "files"]))) return false;
  if (!isText(value.id) || !uuidPattern.test(value.id) || value.id !== value.id.toLowerCase()
    || !isText(value.binding) || !sha256HexPattern.test(value.binding) || (value.kind !== "codex" && value.kind !== "manual")
    || !isText(value.actor) || !value.actor || !isText(value.account) || !value.account
    || (value.pull !== undefined && !isPositiveInteger(value.pull))
    || (value.from !== undefined && (value.pull === undefined || !isText(value.from) || !gitSha1Pattern.test(value.from)))
    || ((value.branch !== undefined || value.base !== undefined)
      && (value.pull === undefined || !isText(value.branch) || !value.branch || !isText(value.base) || !value.base))
    || !isTakeoverReceipt(value.started)) return false;
  const { ended } = value;
  return ended === undefined || (isTakeoverReceipt(ended) && ended.at >= value.started.at
    && (ended.files === undefined || (ended.verification.scope === "verified" && Array.isArray(ended.files) && ended.files.every(isText)))
    && isTakeoverOutcome(ended.outcome) && (ended.head === undefined
      || (value.pull !== undefined && isText(ended.head) && gitSha1Pattern.test(ended.head))));
}

export type ReviewFix = {
  roundId?: string;
  failureKnown?: boolean;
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
  takeovers?: TakeoverRecord[];
  reviewFix?: ReviewFix;
  reviewTestFiles?: string[];
  reviewRepairs?: RepairRound[];
  repairAcceptance?: RepairAcceptance;
};
