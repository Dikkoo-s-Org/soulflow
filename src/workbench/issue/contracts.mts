import type { IssuePublisher, IssueTracker } from "../../connections/issue-tracker.mts";
import type { DeliveryReviewReceipt } from "../../planning/delivery-review.mts";
import type { DeviceWaitPolicy } from "../../delivery/device-wait.mts";
import type { DeliveryFailure, PrepareIssue } from "../../delivery/execution-contracts.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import type { DeliverySpec } from "../../delivery/plan.mts";
import type { WorkerAttempt, WorkerFailureScope } from "../../execution/code-worker/pool.mts";
import type { CandidateFile, WorkerFailureStage } from "../../execution/code-worker/protocol.mts";
import type { SourceHandoff } from "../../execution/issue/source-handoff.mts";
import type { IsolationEvidence } from "../../execution/isolation-evidence.mts";
import type { PatchIssue } from "../../execution/local-code-changes.mts";
import type { PatchDiagnostic } from "../../execution/patch-diagnostics.mts";
import type { InspectRepairCandidate } from "../../execution/candidate/repair-inspection.mts";
import type { TicketSourceFinding } from "../../planning/tickets/quality.mts";
import type { ApprovedReviewFix, ReviewIntegrationRetry } from "./repair/approval.mts";
import type { ApprovedLocalCandidate } from "./recovery/local-candidate.mts";
import type { createPlannedIssuePublication } from "./publication.mts";

export class IssueActionError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export type ApprovedSourceRefresh = { issue: number; requestId: string; version: number; issueRevision: string; revision: string; attemptId?: string;
  requireAmendment?: true };

export type ReviewIssueDelivery = ((claim: Claim, connection: IssueTracker, remote: IssuePublisher,
  signal: AbortSignal) => Promise<DeliveryReviewReceipt | undefined>) & { version?: (claim: Claim) => string | undefined };

export type SaveIssueClaim = (claim: Claim, event?: string, patchCheck?: PatchIssue) => void;

export type IssueDeliveryOptions = DeviceWaitPolicy & { specs: ReadonlyMap<number, DeliverySpec>; prepare: PrepareIssue; pollMs: number;
  repositoryJest?: import("../../delivery/validation.mts").RepositoryJestCheck;
  inspectRepairCandidate?: InspectRepairCandidate;
  requireQuality?: boolean; recoverFailedIssue?: number; reviewFix?: ApprovedReviewFix; review?: ReviewIssueDelivery;
  reviewFixes?: readonly ApprovedReviewFix[];
  reviewIntegrationRetry?: ReviewIntegrationRetry;
  sourceRefresh?: ApprovedSourceRefresh;
  hasWorkerAttempt?: (repo: string, issue: number) => boolean;
  publishRepair?: ReturnType<typeof createPlannedIssuePublication>;
  isStageBackfillIssue?: (key: string, number: number) => boolean;
  reviewScopeCurrent?: (claim: Claim) => boolean;
  failedWorkerAttempt?: (scope: WorkerFailureScope) => { id: string; failureStage?: WorkerFailureStage;
    failureReason?: NonNullable<WorkerAttempt["receipt"]>["failureReason"];
    patchDiagnostics?: PatchDiagnostic[];
    isolation?: IsolationEvidence; candidateDigest?: string;
    candidateFiles?: CandidateFile[]; candidatePatch?: string;
    candidatePatchDigest?: string } | undefined;
  confirmedWorkerInterruption?: (scope: WorkerFailureScope) => { id: string; revision: string } | undefined;
  recoverDeviceTestAttempts?: ReadonlySet<string>;
  recoverCheckedHeads?: Readonly<Record<string, string>>;
  localCandidates?: ReadonlyMap<number, ApprovedLocalCandidate>;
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
