import type { IssuePull } from "../connections/issue-tracker.mts";
import type { DeliveryFailure } from "../delivery/execution-contracts.mts";
import type { ApprovedPrePrAmendment, Claim, PrePrAmendment } from "../delivery/issue-state.mts";
import type { AccountAssignment } from "../execution/codex-account-dispatch.mts";
import type { CodexOutcome } from "../execution/codex-command-attempt.mts";
import type { WorkerAttempt } from "../execution/code-worker-pool.mts";
import type { Run } from "../execution/local-dispatch.mts";
import type { RemoteJob } from "../execution/remote-handoff.mts";
import type { ArtifactVersion, ClarificationOrigin, Flow, PhaseTarget } from "../planning/conversation-flow.mts";
import type { BatchAcceptance, QualityReceipt, QualityTicket, TicketSourceFinding } from "../planning/dispatch-quality.mts";
import type { Selection } from "../planning/github-selection.mts";
import type { IssueProposal } from "../workbench/conversation-delivery.mts";
import type { Status } from "../workbench/demo-state.mts";
import type { Member } from "../workbench/members.mts";

type DocumentRevision = {
  previousVersion: number; version: number; upstream: readonly ArtifactVersion[]; archivedDrafts: ArtifactVersion[];
};
type DispatchJob = Run["jobs"][number];
type DispatchArtifact = NonNullable<DispatchJob["artifact"]>;
type CompletedJob = Pick<DispatchJob, "id" | "status"> & {
  model?: string | undefined; threadId?: string | undefined; accountRef?: string | undefined;
  accountAssignment?: AccountAssignment | undefined; startedAt?: number | undefined; finishedAt?: number | undefined;
  artifact?: Pick<DispatchArtifact, "id" | "patchSha256" | "upstream"> & { review?: DispatchArtifact["review"] } | undefined;
};

type GitHubIssueDetails = Partial<NonNullable<Claim["approval"]>> & {
  action: string; actor?: string; requestId?: string; githubAccount?: string; session?: string | undefined; phase?: Claim["phase"];
  batch?: string; ticket?: string; number?: number | undefined; artifact?: string;
  branch?: string; head?: string | undefined; pull?: number | undefined;
  ci?: IssuePull["ci"]; merge?: IssuePull["mergeCommit"]; state?: IssuePull["state"];
  failure?: Omit<DeliveryFailure, "candidatePatch"> & { candidatePatch?: never };
  retryCount?: number; patchCheck?: DeliveryFailure["patchIssue"];
  reviewFix?: Claim["reviewFix"]; repairContinuation?: Claim["repairContinuation"]; deviceWait?: Claim["deviceWait"];
  repair?: NonNullable<Claim["reviewRepairs"]>[number] | undefined; acceptance?: Claim["repairAcceptance"];
  codexAccount?: AccountAssignment | undefined; workerAttempt?: string | undefined; recoveredAttempt?: string | undefined;
  sourceHandoff?: Claim["sourceHandoff"]; sourceRefresh?: Claim["sourceRefresh"]; original?: string | undefined;
  amendment?: ApprovedPrePrAmendment | undefined; amendmentId?: string | undefined;
  localCandidate?: Claim["localCandidateRecovery"];
};

type GitHubSelectionDetails =
  | { action: "pre-pr-amendment-requested"; amendment: PrePrAmendment }
  | { action: "pre-pr-amendment-approved" | "pre-pr-amendment-declined"; amendment: PrePrAmendment; actor: string }
  | (Pick<IssueProposal, "actor" | "status" | "planId" | "version" | "base"> & {
      approvedAt?: number | undefined; quality?: QualityReceipt | undefined; reason?: string | undefined;
      issues: (Pick<Selection, "number" | "files" | "dependsOn"> & { sourcePaths?: Selection["sourcePaths"] })[];
      drafts?: (Pick<QualityTicket, "id" | "dependsOn" | "paths"> & { delivery?: QualityTicket["delivery"] })[];
      published?: number[] | undefined; batchAcceptance?: BatchAcceptance[]; corrected?: true;
      sourceHandoff?: true; sourceFindings?: TicketSourceFinding[]; sourceError?: string;
    });

type WorkerReceiptDetails = NonNullable<WorkerAttempt["receipt"]>;
type RemoteCodeDetails =
  | { action: "connected" | "reconnected"; direction: "from-device"; device: string; repo: string; slots: number }
  | { action: "acceptance-denied" | "acceptance-assignment-denied"; direction: "from-device"; device: string; repo: string; issue: number; at: number }
  | (Pick<WorkerAttempt, "repo" | "issue" | "revision" | "device" | "digest" | "assignedLoad" | "slots" | "issueRevision"> & {
      action: WorkerAttempt["state"]; at: number; planVersion: number; batchDigest: string; direction: "to-device" | "from-device" | "host";
      deviceAt?: number; thread?: string | undefined; patch?: string | undefined; failureStage?: WorkerReceiptDetails["failureStage"];
      failureReason?: WorkerReceiptDetails["failureReason"];
      isolation?: WorkerReceiptDetails["isolation"]; patchDiagnostics?: WorkerReceiptDetails["patchDiagnostics"]; patchDiagnosticSummary?: string;
      candidateDigest?: string | undefined; candidateFiles?: WorkerReceiptDetails["candidateFiles"]; candidatePatchDigest?: string | undefined;
    });

type AdmissionPhase = { phaseOrdinal: number; requestVersion: number; targetVersion: number };

export type EventDetails = {
  "request.submitted": { text: string; status?: Flow["status"] };
  "phase.started": AdmissionPhase | undefined;
  "phase.completed": { artifacts: readonly PhaseTarget[]; clarificationInputs?: { cardId: string; questionId: string }[] };
  "flow.finished": { status: Flow["status"] | "reset"; phase?: string | undefined; reason?: "restart" | "before-claim-failed" };
  "flow.resumed": { completedPhases: number } | { action: "replan"; previousRevision?: string | undefined; retainedArtifacts?: number | undefined }
    | ({ action: "admission-claimed" } & AdmissionPhase);
  "decision.opened": { phase?: string | undefined; count: number; origin?: ClarificationOrigin };
  "decision.answered": { answers: Record<string, string | undefined>; origin?: ClarificationOrigin };
  "decision.updated": { status: Status };
  "demo.reset": { flowIds: string[] };
  "attempt.started": { phase?: string | undefined; status?: "slot-assigned" };
  "attempt.finished": { outcome: CodexOutcome };
  "model.started": { model: string; phase?: string | undefined };
  "dispatch.prepared": { kind: Run["kind"]; plan: Run["plan"]; revision?: string | undefined; quality?: QualityReceipt | undefined;
    jobs: (Pick<DispatchJob, "id" | "dependsOn"> & { editPaths?: DispatchJob["editPaths"]; modelRoute?: DispatchJob["modelRoute"] })[] };
  "dispatch.started": { kind: Run["kind"]; plan: Run["plan"]; revision?: string | undefined; resumed: boolean };
  "dispatch.reviewed": { jobId: string; artifactId: string; patchSha256: string; plan: Run["plan"]; revision?: string | undefined;
    decision: NonNullable<DispatchArtifact["review"]>; actor?: string | undefined };
  "dispatch.finished": { status: Run["status"]; jobs: CompletedJob[] } | { status: Run["status"]; reason: "restart" };
  "dispatch.account-assigned": { ticketId: string; assignment: AccountAssignment };
  "dispatch.quality": { status: "blocked"; plan: Run["plan"]; revision?: string | undefined; reason: string; quality?: QualityReceipt | undefined };
  "plan.revised": DocumentRevision;
  "prd.revised": DocumentRevision;
  "github.issue": GitHubIssueDetails;
  "github.selection": GitHubSelectionDetails;
  "member.denied": { actor: string; action: string };
  "member.revised": { actor: string; document: string; version: number; plan?: number };
  "acceptance.decided": { decision: "submitted" | "returned" | "accepted"; actor: Member; at: string; note: string; plan: Run["plan"];
    revision?: string | undefined; artifacts: { ticketId: string; artifactId?: string | undefined; patchSha256?: string | undefined }[] };
  "remote.device":
    | { action: "created" | "paired" | "revoked"; name: string; actor: string }
    | { action: "pairing-started"; name: string; actor: string; expiresAt: number }
    | { action: "connected" | "reconnected" | "heartbeat"; direction: "from-device"; at: number; name?: string };
  "remote.job": Pick<RemoteJob, "deviceId" | "revision" | "status"> & {
    action: "queued" | "claimed" | "progress" | "finished"; received: number; actor?: string | undefined;
    direction?: "to-device" | "from-device"; at?: number;
  };
  "remote.code": RemoteCodeDetails;
};

export type BusinessEvent = {
  flowId?: string | undefined;
  attemptId?: string | undefined;
  subject?: string;
} & { [K in keyof EventDetails]: { kind: K } & (undefined extends EventDetails[K]
  ? { details?: Exclude<EventDetails[K], undefined> }
  : { details: EventDetails[K] }) }[keyof EventDetails];

export type CheckpointRow = Readonly<{ area: string; id: string; version: number }>;
export type Checkpoint<T extends object> = {
  // 校验通过返回 undefined，失败只返回预定义字段名，避免把载荷写进诊断。
  load(validate?: (payload: unknown, row: CheckpointRow) => string | undefined): T[];
  save(id: string, item: T, event?: BusinessEvent): boolean;
};
export type RecordBusiness = (event: BusinessEvent) => void;
export type FlowHistoryRow = {
  id: number;
  version: number;
  at: number;
  kind: BusinessEvent["kind"];
  flowId: string | null;
  attemptId: string | null;
  subject: string | null;
  details: unknown;
};
// 完整业务历史按写入顺序返回，包括报告时间窗口之前的事件。
export type ReadFlowHistory = (flowId: string) => FlowHistoryRow[];
// 相同种类与对象的审计明细按写入顺序倒排。
export type ReadBusinessDetails = (kind: BusinessEvent["kind"], subject: string, ignoreSubjectCase?: boolean) => Iterable<unknown>;
