import { isDeepStrictEqual } from "node:util";
import { type DeviceWaitPolicy, restoreDeviceWait } from "../device-wait.mts";
import { qualityBindingCurrent } from "../quality-receipt.mts";
import type { Claim } from "./state.mts";

type RecoveryPolicy = DeviceWaitPolicy & { hasWorkerAttempt?: (repo: string, issue: number) => boolean };

export function isLegacyWorkerWait(c: Claim) {
  return !c.recoveryDispatchAttempt && !!c.retriedWorkerAttempt && ["waiting", "uncertain"].includes(c.phase);
}

type WorkerRecoveryKind = "pending" | "legacy" | "failure";

export function canRetryWorkerFailure(failure: Claim["failure"]) {
  return failure?.stage === "device" && (failure.reason === "device-interrupted"
    || failure.reason === "device-failed" && ["tests", "dependencies", "patch"].includes(failure.workerStage ?? ""));
}

function isLegacyWorkerReceipt(c: Claim, attemptId: string | undefined) {
  return isLegacyWorkerWait(c) && c.retryCount === 1 && attemptId === c.retriedWorkerAttempt
    && c.failure?.stage === "device" && c.failure.reason === "device-failed"
    && ["tests", "dependencies"].includes(c.failure.workerStage ?? "");
}

export function workerRecoveryKind(c: Claim, requestedAttempt: string | undefined): WorkerRecoveryKind | undefined {
  if (c.claimUncertain || c.target || c.pull || c.pulls.length || !c.delivery?.baseRevision
    || !qualityBindingCurrent(c.approval?.quality)) return;
  if (c.pendingWorkerAttempt) return "pending";
  const deviceFailure = c.failure?.stage === "device"
    && (c.failure.reason === "device-failed" || c.failure.reason === "device-interrupted");
  if (isLegacyWorkerReceipt(c, requestedAttempt)) return "legacy";
  if (c.phase === "deliveryFailed" && deviceFailure) return "failure";
  if (c.phase === "uncertain" && (c.interruptedDevelopment || deviceFailure
    || c.failure?.stage === "preflight" && c.failure.reason === "unavailable")) return "failure";
}

type WorkerReceiptPolicy = {
  requested: { attemptId?: string; issue?: number; requestId?: string; version?: number; issueRevision?: string;
    revision?: string; requireAmendment?: boolean } | undefined;
  attemptAllowed: boolean;
  local: boolean;
  amendmentId: string | undefined;
  matchesRefresh: (queued: Claim) => boolean;
};

type WorkerReceiptDecision = { claim: Claim; ready: boolean; action?: string };

export function decideWorkerReceipt(c: Claim, kind: WorkerRecoveryKind, attemptId: string, failure: NonNullable<Claim["failure"]>,
  { requested, attemptAllowed, local, amendmentId, matchesRefresh }: WorkerReceiptPolicy): WorkerReceiptDecision {
  const { interruptedDevelopment: _interrupted, ...resumable } = c;
  const evidence = isDeepStrictEqual(c.failure, failure) && !c.interruptedDevelopment ? c : { ...resumable, failure };
  const configMatches = requested?.attemptId === attemptId && requested.issue === c.number
    && requested.requestId === c.requestId && requested.version === c.approval?.version
    && requested.issueRevision === c.approval?.issueRevision;
  const sourceBlocked = c.sourceRefresh?.state === "blocked"
    && (c.sourceRefresh.revision === requested?.revision || requested?.requireAmendment)
    && (amendmentId === undefined || c.sourceRefresh.amendmentId === amendmentId);
  const queued: Claim = { ...evidence, phase: "waiting", pendingWorkerAttempt: attemptId };
  // 旧版先写入 retriedWorkerAttempt。迁移或重启后的 pending 仍需等实际 offer 才消耗本次回执。
  const previouslyRetried = c.retriedWorkerAttempt === attemptId && !isLegacyWorkerReceipt(c, attemptId);
  if (c.recoveredWorkerAttempts?.includes(attemptId) || previouslyRetried
    || (kind === "failure" && (c.retryCount ?? 0) >= 1 && c.recoveryDispatchAttempt !== attemptId)
    || (kind === "pending" && c.pendingWorkerAttempt !== attemptId)
    || !attemptAllowed || !configMatches || sourceBlocked
    || !canRetryWorkerFailure(failure) || !matchesRefresh(queued)) {
    return { claim: evidence, ready: false, ...(evidence !== c ? { action: "worker-failure-restored" } : {}) };
  }
  if (local) return { claim: { ...evidence, phase: "uncertain" }, ready: false,
    ...(evidence !== c || c.phase !== "uncertain" ? { action: "worker-recovery-device-required" } : {}) };
  // 入队只记录待恢复回执。源码复核完成后的派发才消耗次数。
  if (kind === "pending") return { claim: queued, ready: true,
    ...(evidence !== c || c.phase !== "waiting" ? { action: "worker-retry-resumed" } : {}) };
  return { claim: queued, ready: true, action: kind === "legacy" ? "worker-recovery-migrated" : "worker-retry-queued" };
}

export function restoreIssueClaim(repo: string, claim: Claim, policy?: RecoveryPolicy): { claim: Claim; action: string } | undefined {
  const waiting = restoreDeviceWait(repo, claim, policy);
  if (waiting) return { claim: waiting, action: claim.deviceWait ? "device-wait-restored" : "legacy-device-wait-restored" };
  if (claim.phase === "waitingDevice" || claim.phase === "deviceOffered") {
    return { claim: { ...claim, phase: "uncertain" }, action: "device-wait-needs-reconciliation" };
  }
  if (claim.reviewFix?.state === "running") {
    return { claim: { ...claim, reviewFix: { ...claim.reviewFix, state: "failed" } }, action: "review-fix-interrupted" };
  }
  if (claim.sourceRefresh && claim.phase === "developing") {
    if (claim.pendingWorkerAttempt || claim.retryCount === 1 && claim.retriedWorkerAttempt) {
      return { claim: { ...claim, phase: "uncertain" }, action: "source-refresh-restarted-before-offer" };
    }
    if (!claim.sessionId && policy?.hasWorkerAttempt?.(repo, claim.number) === false) {
      return { claim: { ...claim, phase: "uncertain" }, action: "dependency-source-restarted" };
    }
  }
  if (claim.phase === "checkingSources") {
    const phase = claim.sourceRefresh || claim.sourceHandoff?.finding.status === "block" ? "uncertain" : "waiting";
    return { claim: { ...claim, phase }, action: "dependency-source-restarted" };
  }
  if (["claiming", "running", "developing", "publishing"].includes(claim.phase)) {
    return { claim: { ...claim, phase: "uncertain", ...(claim.phase === "claiming" ? { claimUncertain: true } : {}),
      ...(claim.phase === "developing" ? { interruptedDevelopment: true } : {}) }, action: "restart" };
  }
}
