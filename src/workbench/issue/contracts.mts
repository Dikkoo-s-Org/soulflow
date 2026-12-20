import { isPositiveInteger, isRecord, isText, uuidPattern } from "../../audit/checkpoint-validation.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { isTakeoverOutcome, type TakeoverOutcome } from "../../delivery/issue/repair.mts";
import { sha256HexPattern } from "../../integrity/sha256.mts";
import type { IssuePublisher, IssueTracker } from "../../connections/issue-tracker.mts";
import type { DeliveryReviewReceipt } from "../../planning/delivery-review.mts";
import type { DeviceWaitPolicy } from "../../delivery/device-wait.mts";
import type { DeliveryFailure, PrepareIssue } from "../../delivery/execution-contracts.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import type { DeliverySpec } from "../../delivery/plan.mts";
import type { FailedWorkerAttempt, WorkerAttempt, WorkerFailureScope } from "../../execution/code-worker/attempt.mts";
import type { SourceHandoff } from "../../execution/issue/source-handoff.mts";
import type { PatchIssue } from "../../execution/local-code-changes.mts";
import type { InspectRepairCandidate } from "../../execution/candidate/repair-inspection.mts";
import type { TicketSourceFinding } from "../../planning/tickets/quality.mts";
import type { ApprovedReviewFix, ReviewIntegrationRetry } from "./repair/approval.mts";
import type { ApprovedLocalCandidate } from "./recovery/local-candidate.mts";
import type { createPlannedIssuePublication } from "./publication.mts";

export class IssueActionError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

type TakeoverRequest = {
  issue: number; id: string; binding: string; kind: "codex" | "manual";
  pull?: number; from?: string;
} & ({ action: "start" } | { action: "end"; head?: string; outcome: TakeoverOutcome });

export function readTakeoverRequest(value: unknown, repo: string): TakeoverRequest {
  if (!isRecord(value)) throw new IssueActionError(422, "接手登记格式无效。");
  if (!isText(value.repo) || value.repo.toLowerCase() !== repo.toLowerCase()) {
    throw new IssueActionError(403, "接手登记须使用原工单仓库。");
  }
  const { issue, id, binding, kind, action, pull, from, head, outcome } = value;
  if (!isPositiveInteger(issue) || !isText(id) || !uuidPattern.test(id) || !isText(binding) || !sha256HexPattern.test(binding)
    || (kind !== "codex" && kind !== "manual") || (action !== "start" && action !== "end")
    || (pull !== undefined && !isPositiveInteger(pull))
    || (from !== undefined && (pull === undefined || !isText(from) || !gitSha1Pattern.test(from)))
    || (head !== undefined && (pull === undefined || !isText(head) || !gitSha1Pattern.test(head)))
    || (action === "start" && (head !== undefined || outcome !== undefined))) throw new IssueActionError(422, "接手登记格式无效。");
  const declaration = { issue, id: id.toLowerCase(), binding, kind,
    ...(pull === undefined ? {} : { pull }), ...(from === undefined ? {} : { from }) } as const;
  if (action === "start") return { ...declaration, action };
  if (!isTakeoverOutcome(outcome)) throw new IssueActionError(422, "接手结束状态无效。");
  return { ...declaration, action, outcome, ...(head === undefined ? {} : { head }) };
}

export type ApprovedSourceRefresh = { issue: number; requestId: string; version: number; issueRevision: string; revision: string; attemptId?: string;
  requireAmendment?: true };

export type ReviewIssueDelivery = ((claim: Claim, connection: IssueTracker, remote: IssuePublisher,
  signal: AbortSignal, upstream?: readonly string[], stillCurrent?: () => boolean,
  observationCurrent?: () => boolean) => Promise<DeliveryReviewReceipt | undefined>) & {
  version?: (claim: Claim) => string | undefined;
  scopeVersion?: (claim: Claim) => string | undefined;
};

export type SaveIssueClaim = (claim: Claim, event?: string, patchCheck?: PatchIssue) => void;

export type IssueDeliveryOptions = DeviceWaitPolicy & { specs: ReadonlyMap<number, DeliverySpec>; prepare: PrepareIssue; pollMs: number;
  repositoryJest?: import("../../delivery/validation.mts").RepositoryJestCheck;
  inspectRepairCandidate?: InspectRepairCandidate;
  recheck?: string;
  requireQuality?: boolean; recoverFailedIssue?: number; reviewFix?: ApprovedReviewFix; review?: ReviewIssueDelivery;
  reviewFixes?: readonly ApprovedReviewFix[];
  reviewIntegrationRetry?: ReviewIntegrationRetry;
  sourceRefresh?: ApprovedSourceRefresh;
  hasWorkerAttempt?: (repo: string, issue: number) => boolean;
  automaticWorkerRepair?: {
    authorized: (claim: Claim) => boolean;
    confirmationBinding?: (claim: Claim) => string | undefined;
    attemptsForIssue: (repo: string, issue: number) => readonly WorkerAttempt[];
  };
  testedPatch?: import("../../delivery/execution-contracts.mts").TestedDevicePatch;
  publishRepair?: ReturnType<typeof createPlannedIssuePublication>;
  isStageBackfillIssue?: (key: string, number: number) => boolean;
  reviewScopeCurrent?: (claim: Claim) => boolean;
  failedWorkerAttempt?: (scope: WorkerFailureScope) => FailedWorkerAttempt | undefined;
  confirmedWorkerInterruption?: (scope: WorkerFailureScope) => { id: string; revision: string } | undefined;
  recoverDeviceTestAttempts?: ReadonlySet<string>;
  recoverCheckedHeads?: Readonly<Record<string, string>>;
  localCandidates?: ReadonlyMap<number, ApprovedLocalCandidate>;
  issueRecoveryEvents?: ReturnType<typeof import("../../delivery/recovery-history.mts").createDeliveryRecoveryHistory>["issueRecoveryEvents"];
  legacyReviewTestFailure?: (subject: string, head: string, repairId: string) => boolean;
  integrationStoppedBeforeSession?: (subject: string, head: string, repairId: string, revision: string | null) => boolean;
  integrationCheckoutFailureSource?: (subject: string, head: string, repairId: string, revision: string) => DeliveryFailure | undefined;
  reviewSourceHandoff?: (claim: Claim, proof: SourceHandoff, sources: Record<string, string>, signal: AbortSignal) => Promise<TicketSourceFinding> };

export type IssueClaimCapabilities = Pick<IssueDeliveryOptions, "conversation" | "requireQuality" | "specs" | "executionMode">;

export type WorkerRecoveryCapabilities = Pick<IssueDeliveryOptions,
  "conversation" | "executionMode" | "sourceRefresh" | "reviewScopeCurrent" | "failedWorkerAttempt"
  | "confirmedWorkerInterruption" | "recoverDeviceTestAttempts">;

export type IssueReadyQueueCapabilities = IssueClaimCapabilities & DeviceWaitPolicy
  & Pick<IssueDeliveryOptions, "sourceRefresh" | "reviewScopeCurrent" | "reviewSourceHandoff" | "hasWorkerAttempt"
    | "failedWorkerAttempt" | "confirmedWorkerInterruption" | "recoverCheckedHeads" | "localCandidates">;
