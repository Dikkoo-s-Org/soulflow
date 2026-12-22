import { exactKeys } from "../../../integrity/fields.mts";
import { isAbsolute } from "node:path";
import type { Claim } from "../../../delivery/issue/state.mts";
import { workerCommit, workerDigest, workerId } from "../../../execution/code-worker/protocol.mts";
import type { LocalCandidate } from "../../../execution/candidate/local-recovery.mts";
import { qualityBindingCurrent } from "../../../planning/tickets/quality/policy.mts";

export type ApprovedLocalCandidate = LocalCandidate & {
  repo: string; issue: number; requestId: string; flowId: string; planId: string; version: number;
  issueRevision: string; sessionId: string;
};

export function readApprovedLocalCandidates(raw: string): ReadonlyMap<number, ApprovedLocalCandidate> {
  const invalid = () => Error("本机候选须逐项指定仓库、工单、审批、失败会话、基线、补丁文件及其 SHA-256。");
  let input: unknown;
  try { input = JSON.parse(raw); } catch { throw invalid(); }
  if (!Array.isArray(input) || !input.length) throw invalid();
  const approvals = new Map<number, ApprovedLocalCandidate>();
  for (const row of input) {
    if (!exactKeys(row, ["flowId", "issue", "issueRevision", "patchFile", "planId", "repo", "requestId", "revision",
      "sessionId", "sha256", "version"])
      || typeof row.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(row.repo)
      || !Number.isSafeInteger(row.issue) || row.issue < 1 || approvals.has(row.issue)
      || !Number.isSafeInteger(row.version) || row.version < 1
      || typeof row.requestId !== "string" || !workerId.test(row.requestId)
      || typeof row.flowId !== "string" || !workerId.test(row.flowId)
      || (row.planId !== `${row.flowId}/development-plan` && row.planId !== `${row.flowId}/requirements`)
      || typeof row.issueRevision !== "string" || !workerDigest.test(row.issueRevision)
      || typeof row.sessionId !== "string" || !workerId.test(row.sessionId)
      || typeof row.revision !== "string" || !workerCommit.test(row.revision)
      || typeof row.sha256 !== "string" || !workerDigest.test(row.sha256)
      || typeof row.patchFile !== "string" || !isAbsolute(row.patchFile) || /[\r\n\0]/.test(row.patchFile)) throw invalid();
    approvals.set(row.issue, row);
  }
  return approvals;
}

export function matchesLocalCandidate(repo: string, claim: Claim, request: ApprovedLocalCandidate) {
  return repo.toLowerCase() === request.repo.toLowerCase() && claim.number === request.issue
    && claim.requestId === request.requestId && claim.approval?.version === request.version
    && claim.approval.flowId === request.flowId && claim.approval.planId === request.planId
    && claim.approval.issueRevision === request.issueRevision && qualityBindingCurrent(claim.approval.quality)
    && claim.sessionId === request.sessionId && claim.delivery?.baseRevision === request.revision
    && !claim.delivery.dependsOn.length && !claim.delivery.sourceFrom?.length
    && claim.state === "OPEN" && claim.phase === "deliveryFailed" && claim.retryCount === 1
    && claim.failure?.stage === "tests" && claim.failure.reason === "check-failed"
    && claim.failure.isolation?.step === "quality" && claim.failure.isolation.outcome === "exit"
    && !claim.localCandidateRecovery && !claim.attemptedCheckedRecovery && !claim.pendingWorkerAttempt && !claim.retriedWorkerAttempt
    && !claim.claimUncertain && !claim.interruptedDevelopment && !claim.sourceRefresh && !claim.sourceHandoff && !claim.reviewFix
    && !claim.deviceWait && !claim.recoveryDispatchAttempt && !claim.prePrAmendments?.length
    && !claim.target && !claim.prepared && !claim.checked && !claim.pull && !claim.pulls.length;
}
