import type { IssueDetail, IssuePull, IssueSummary } from "../connections/issue-tracker.mts";
import type { AccountAssignment } from "../execution/codex-account-dispatch.mts";
import type { SourceHandoff } from "../execution/dependency-source-handoff.mts";
import type { FailedReviewDraft } from "../execution/failed-review-draft.mts";
import type { DeliveryReviewReceipt } from "../planning/delivery-review.mts";
import type { QualityBinding, QualityTicket, TicketSourceFinding } from "../planning/dispatch-quality.mts";
import type { CheckedIssue, DeliveryFailure, DeliveryTarget, PlannedIssueBatch, PreparedDelivery } from "./execution-contracts.mts";
import type { DeliverySpec } from "./plan.mts";

export type DeviceWait = { version: 1; binding: string; offered?: string };
export type PrePrAmendment = {
  id: string; flowId: string; actor: string; requestId: string; issue: number; version: number;
  issueRevision: string; attemptId: string; blockedRevision: string; revision: string;
  testFiles: string[]; validation: QualityTicket["validation"];
};
export type ApprovedPrePrAmendment = PrePrAmendment & { approvedAt: number };
export type RepairContinuation = { repairId: string; head: string; rounds: { failure: string; diagnostics: string[]; candidate: string }[];
  stopped?: string; integrationRevision?: string; integrationPreflightRetried?: true;
  integrationAssertionRetry?: { failure: string; candidate: string; tree: string } };
export type RepairRound = {
  id: string; head: string; decision: "approved" | "declined"; at: number;
  issue?: number; completedHead?: string;
  publication?: { batch: PlannedIssueBatch; root: string; pull: number; files: string[]; commentPrepared?: true };
};
export type RepairAcceptanceTarget = { pull: number; head: string; mergeCommit: string; packetId: string };
export type RepairAcceptance = RepairAcceptanceTarget & { actor: string; at: number; closedIssues: number[] };

export type HandoffRelease = {
  id: string;
  releasedAt: number;
  planVersion: number;
  upstream: { issue: number; pull: number; mergeCommit: string }[];
  executionRevision: string;
};

export type RemoteIssueState = IssueSummary & Pick<IssueDetail, "pulls"> & { syncedAt: number };
export type Claim = RemoteIssueState & {
  requestId: string; claimedBy: string; account: string; phase: keyof typeof issuePhases;
  sessionId?: string; report?: string;
  accountAssignment?: AccountAssignment;
  delivery?: DeliverySpec; approval?: { flowId: string; planId: string; version: number; issueRevision: string; quality?: QualityBinding };
  target?: DeliveryTarget; pull?: IssuePull; prepared?: PreparedDelivery; attemptedCheckedRecovery?: boolean;
  localCandidateRecovery?: { revision: string; sha256: string };
  checked?: CheckedIssue;
  observedIssueRevision?: string;
  observedReviewLink?: boolean;
  deliveryReviews?: { observed: string; receipt: DeliveryReviewReceipt; recordedAt?: number }[];
  claimUncertain?: boolean;
  failure?: DeliveryFailure; retryCount?: number; retriedWorkerAttempt?: string; pendingWorkerAttempt?: string;
  recoveryDispatchAttempt?: string; interruptedDevelopment?: boolean;
  recoveredWorkerAttempts?: string[];
  repairContinuation?: RepairContinuation;
  deviceWait?: DeviceWait;
  reviewFix?: { from: string; state: "running" | "publishing" | "complete" | "failed"; pendingHead?: string; base?: string; repairId?: string;
    testFiles?: string[]; retriedTests?: boolean; testFailureNote?: string; testCheckFailed?: boolean; replayedDraft?: FailedReviewDraft;
    replayedCandidate?: { sha256: string; digest: string; files: import("../execution/code-worker-protocol.mts").CandidateFile[] } };
  reviewTestFiles?: string[];
  reviewRepairs?: RepairRound[];
  repairAcceptance?: RepairAcceptance;
  sourceHandoff?: {
    proof: SourceHandoff; finding: TicketSourceFinding;
    upstreamIssueRevisions?: { issue: number; issueRevision: string }[];
  };
  handoffRelease?: HandoffRelease;
  handoffReleaseNotRequired?: true;
  sourceRefresh?: { revision: string; state: "reviewing" | "blocked" | "passed"; woken?: true; amendmentId?: string };
  prePrAmendments?: ApprovedPrePrAmendment[];
};
export const issuePhases = { claiming: "正在认领", waiting: "等待上游 PR 合并", checkingSources: "正在核对上游源码",
  waitingDevice: "等待可用的授权设备", deviceOffered: "工单已派发，等待设备开工",
  developing: "Codex 正在开发与测试", readyToPublish: "本地检查通过，等待 GitHub 核对",
  publishing: "正在推送并创建 PR", submitted: "已提交 PR", deliveryFailed: "开发或测试失败",
  running: "Codex 正在核验", done: "核验完成", conflict: "认领冲突", uncertain: "待核对", failed: "核验失败" };
