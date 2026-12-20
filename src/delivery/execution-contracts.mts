import type { IssueCreation, IssueDetail, IssuePublisher } from "../connections/issue-tracker.mts";
import type { CandidateFile, CandidateSnapshot, IssueCandidate, FailedReviewDraft, FailedReviewDraftEvidence, LocalCandidate, PatchDiagnostic, PatchIssue } from "./candidate-evidence.mts";
import type { SourceHandoff, SourceProducer } from "./source-handoff.mts";
import type { DeliverySpec } from "./plan.mts";
import type { DeliveryValidation } from "./validation.mts";

export type AccountAssignment = { label: string; plan?: string; remaining?: number; active: number; capacity: number; reason: string };
export type WorkerFailureStage = "checkout" | "codex" | "patch" | "dependencies" | "tests";
export type WorkerProof = {
  repo: string;
  issueRevision: string;
  plan: { flowId: string; version: number; flowDigest: string; batchDigest: string };
};

export type DiagnosticsIncompleteReason = "count-limit" | "byte-limit" | "outside-scope" | "parse-failed" | "no-location";

export type IsolationEvidence = {
  step: "dependencies" | "quality";
  outcome: "exit" | "timeout" | "cancelled" | "infrastructure";
  exitCode?: number;
  diagnostics?: readonly string[];
  diagnosticsIncomplete?: true;
  diagnosticsIncompleteReasons?: readonly DiagnosticsIncompleteReason[];
  reviewCheckout?: { head: string; base: string; tree: string; integrationRevision?: string; candidateHead?: string };
};

export type VerifyIssue = (issue: IssueDetail, connected: (id: string) => void, signal: AbortSignal,
  assigned?: (account: AccountAssignment) => void) => Promise<string>;

export class IssueVerificationUncertain extends Error {
  readonly reason: "interrupted" | "needs-reconciliation" | "timeout";
  constructor(reason: "interrupted" | "needs-reconciliation" | "timeout") {
    super("工单核验中断或结果待核对。");
    this.reason = reason;
  }
}

export type PlannedIssueDraft = IssueCreation & { id: string; dependsOn: readonly string[] };
export type PlannedIssueBatch = {
  id: string; actor: string; flowId: string; planId: string; version: number;
  drafts: readonly PlannedIssueDraft[];
};

export type ReviewRun = {
  scope: {
    repo: string; issue: number; issueRevision: string; claimDigest: string; replayDigest: string;
    planId: string; planVersion: number; flowId: string; approvalDigest: string; deliveryDigest: string;
    pull: number; branch: string; from: string; base: string; roundDigest: string;
    files: readonly string[]; testFiles?: readonly string[];
    repair?: { id: string; issue: number; digest: string };
  };
  baseRevision?: string;
  integrationRevision?: string;
};
export type ReviewRunReceipt = {
  version: 1; run: ReviewRun; executionRevision: string; integrationTree?: string;
  tree: string; head: string; resultDigest: string; digest: string;
};
export type DeliveryTarget = { branch: string; head: string; base?: string };
export type IssueRunReceipt = {
  version: 1;
  candidateDigest: string;
  tree: string;
  executionRevision: string;
  head: string;
  resultDigest: string;
};
export type TestedDeviceAttempt = { id: string; patch: string; revision: string };
export type TestedDevicePatch = (scope: WorkerProof & { issue: number }) => TestedDeviceAttempt | undefined;
export type DeviceRunReceipt = {
  version: 1;
  binding: string;
  attemptId: string;
  patchDigest: string;
  tree: string;
  executionRevision: string;
  head: string;
  resultDigest: string;
};
export type CheckedIssue = {
  head: string;
  passingTests: string[];
  validation?: DeliveryValidation;
  runReceipt?: IssueRunReceipt;
  deviceRunReceipt?: DeviceRunReceipt;
  reviewRunReceipt?: ReviewRunReceipt;
};
export type PreparedDelivery = DeliveryTarget & { workspace: string; base: string; executionRevision?: string; checked?: CheckedIssue };
export const deliveryFailureStages = ["preflight", "checkout", "codex", "dependencies", "patch", "tests", "commit", "publish", "legacy", "device"] as const;
export const deliveryFailureReasons = ["unavailable", "format", "scope", "redacted", "match", "size", "empty", "apply", "check-failed",
  "device-failed", "device-interrupted", "receipt-too-large"] as const;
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
  issueCandidateDigest?: string;
};
export type TaskEvidenceControl = {
  closed(): boolean;
  hasCurrentStart(batch: string, issue: number): boolean;
  version(batch: string, issue: number): string | false | undefined;
  reserve(batch: string, issue: number, expected: string, id: string): void;
  confirm(batch: string, issue: number, expected: string, id: string, thread: string): boolean;
};

// 每轮在最后启动点占位，只有收到实际会话回执才确认。跨进程只传递标识。
export type ModelStartGuard = {
  version: string;
  reserve(id: string): void;
  confirm(id: string, thread: string): void;
};

export type PrepareIssue = (input: {
  startGuard?: ModelStartGuard;
  number: number; flowId?: string; planVersion?: number; spec: DeliverySpec; branch: string; upstream: string[]; publisher: IssuePublisher;
  previousFailure?: DeliveryFailure;
  previousCandidate?: { patch: string; sha256: string };
  reviewTarget?: DeliveryTarget & { reviewRun?: ReviewRun; base: string; integrationRevision?: string; integrationTree?: string };
  beforeIntegratedModel?: () => void;
  repairing?: (issue: PatchIssue) => void;
  workerProof?: WorkerProof;
  candidateCheckpoint?: { round: number; authorization?: string; resume?: IssueCandidate; save: (candidate: IssueCandidate) => void };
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
