import type { IssueCreation, IssuePublisher } from "../connections/issue-tracker.mts";
import type { AccountAssignment } from "../execution/codex-account-dispatch.mts";
import type { CandidateSnapshot } from "../execution/candidate-snapshot.mts";
import type { CandidateFile, CodeWork, WorkerFailureStage } from "../execution/code-worker-protocol.mts";
import type { SourceHandoff, SourceProducer } from "../execution/dependency-source-handoff.mts";
import type { FailedReviewDraft, FailedReviewDraftEvidence } from "../execution/failed-review-draft.mts";
import type { IsolationEvidence } from "../execution/isolation-evidence.mts";
import type { PatchIssue } from "../execution/local-code-changes.mts";
import type { LocalCandidate } from "../execution/local-candidate-recovery.mts";
import type { PatchDiagnostic } from "../execution/patch-diagnostics.mts";
import type { DeliverySpec } from "./plan.mts";

export type PlannedIssueDraft = IssueCreation & { id: string; dependsOn: readonly string[] };
export type PlannedIssueBatch = {
  id: string; actor: string; flowId: string; planId: string; version: number;
  drafts: readonly PlannedIssueDraft[];
};

export type DeliveryTarget = { branch: string; head: string; base?: string };
export type CheckedIssue = { head: string; passingTests: string[] };
export type PreparedDelivery = DeliveryTarget & { workspace: string; base: string; executionRevision?: string; checked?: CheckedIssue };
export const deliveryFailureStages = ["preflight", "checkout", "codex", "dependencies", "patch", "tests", "commit", "publish", "legacy", "device"] as const;
export const deliveryFailureReasons = ["unavailable", "format", "scope", "redacted", "match", "size", "empty", "apply", "check-failed",
  "device-failed", "receipt-too-large"] as const;
export type DeliveryFailure = {
  stage: (typeof deliveryFailureStages)[number];
  reason: (typeof deliveryFailureReasons)[number];
  patchIssue?: PatchIssue;
  patchDiagnostics?: PatchDiagnostic[];
  workerStage?: WorkerFailureStage;
  isolation?: IsolationEvidence;
  candidateDigest?: string;
  candidateFiles?: CandidateFile[];
  candidatePatch?: string;
  candidatePatchDigest?: string;
  candidateSnapshot?: CandidateSnapshot;
};
export type PrepareIssue = (input: {
  number: number; flowId?: string; planVersion?: number; spec: DeliverySpec; branch: string; upstream: string[]; publisher: IssuePublisher;
  previousFailure?: DeliveryFailure;
  previousCandidate?: { patch: string; sha256: string };
  reviewTarget?: DeliveryTarget & { base: string; integrationRevision?: string; integrationTree?: string };
  beforeIntegratedModel?: () => void;
  repairing?: (issue: PatchIssue) => void;
  workerProof?: Pick<CodeWork, "repo" | "issueRevision" | "plan">;
  requireDevice?: true;
  deferIfNoDevice?: true;
  recoverCheckedHead?: string;
  localCandidate?: LocalCandidate;
  failedReviewDraft?: FailedReviewDraft & { testFiles: readonly string[]; evidence?: FailedReviewDraftEvidence | CandidateSnapshot };
  revalidateWorker?: (signal: AbortSignal) => Promise<void>;
  workerOffered?: (attemptId: string) => void;
  sourceHandoff?: {
    refreshRevision?: string;
    reuseApprovedRevision?: true;
    current: (branch: string, signal: AbortSignal) => Promise<readonly SourceProducer[]>;
    review: (handoff: SourceHandoff, sources: Record<string, string>, signal: AbortSignal) => Promise<void>;
    ready: () => void;
  };
}, connected: (id: string) => void, signal: AbortSignal, assigned?: (account: AccountAssignment) => void) => Promise<PreparedDelivery>;

export class IssueDeliveryFailed extends Error {
  readonly failure: DeliveryFailure;
  constructor(failure: DeliveryFailure) {
    super("工单交付阶段失败。");
    this.failure = failure;
  }
}

export class IssueDeviceUnavailable extends Error {
  readonly requiredFileBytes: number;
  readonly retainedArtifact: string | undefined;
  constructor(requiredFileBytes: number, retainedArtifact?: string) {
    super("当前没有可接收工单的设备空位。");
    this.requiredFileBytes = requiredFileBytes;
    this.retainedArtifact = retainedArtifact;
  }
}

export class IssueDeliverySourcesChanged extends Error {
  constructor() { super("依赖合并改变了已校验的源码或项目计划，请重新规划。"); }
}
