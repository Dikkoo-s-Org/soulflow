import { type DeviceWaitPolicy, restoreDeviceWait } from "./device-wait.mts";
import type { Claim } from "./issue-state.mts";

type RecoveryPolicy = DeviceWaitPolicy & { hasWorkerAttempt?: (repo: string, issue: number) => boolean };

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
