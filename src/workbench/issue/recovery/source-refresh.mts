import type { ApprovedSourceRefresh } from "../contracts.mts";
export type { ApprovedSourceRefresh } from "../contracts.mts";
import { workerCommit, workerDigest, workerId } from "../../../execution/code-worker/protocol.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import { canRetryWorkerFailure } from "../../../delivery/issue/recovery.mts";
import { activePrePrAmendment, amendmentRecoveryBound } from "../amendment/record.mts";

export function readApprovedSourceRefresh(raw: string): ApprovedSourceRefresh {
  const value = JSON.parse(raw);
  const keys = value && typeof value === "object" ? Object.keys(value).filter(key => key !== "requireAmendment").sort().join(",") : "";
  if (!value || !["issue,issueRevision,requestId,revision,version", "attemptId,issue,issueRevision,requestId,revision,version"].includes(keys)
    || !Number.isSafeInteger(value.issue) || value.issue < 1
    || !Number.isSafeInteger(value.version) || value.version < 1 || typeof value.requestId !== "string" || !workerId.test(value.requestId)
    || typeof value.issueRevision !== "string" || !workerDigest.test(value.issueRevision)
    || typeof value.revision !== "string" || !workerCommit.test(value.revision)
    || (value.attemptId !== undefined && (typeof value.attemptId !== "string" || !workerId.test(value.attemptId)))
    || (Object.hasOwn(value, "requireAmendment") && (value.requireAmendment !== true || !value.attemptId))) {
    throw Error("源码复核续派需要固定原批次、工单版本及当前主干提交。");
  }
  return { issue: value.issue, requestId: value.requestId, version: value.version,
    issueRevision: value.issueRevision, revision: value.revision, ...(value.attemptId ? { attemptId: value.attemptId } : {}),
    ...(value.requireAmendment ? { requireAmendment: true } : {}) };
}

// 独立工单恢复只沿用原先复核过的提交，不产生上游交接或扩大范围。
export function retriesApprovedDeviceBase(claim: Claim, requested: ApprovedSourceRefresh | undefined) {
  const spec = claim.delivery;
  return !!requested?.attemptId && requested.attemptId === claim.pendingWorkerAttempt
    && !!spec?.baseRevision && requested.revision === spec.baseRevision
    && !spec.dependsOn.length && !spec.sourceFrom?.length && !requested.requireAmendment
    && !claim.sourceRefresh && !claim.sourceHandoff && !claim.prePrAmendments?.length;
}

export function matchesSourceRefresh(claim: Claim, requested: ApprovedSourceRefresh) {
  const amendment = activePrePrAmendment(claim);
  const sameApproval = claim.number === requested.issue && claim.requestId === requested.requestId
    && claim.approval?.version === requested.version && claim.approval.issueRevision === requested.issueRevision
    && !!claim.approval.quality && !!claim.delivery?.baseRevision
    && !claim.claimUncertain && !claim.interruptedDevelopment
    && !claim.target && !claim.prepared && !claim.checked && !claim.pull && !claim.pulls.length && !claim.reviewFix
    && (claim.sourceRefresh?.state !== "blocked"
      || claim.sourceRefresh.revision !== requested.revision && !requested.requireAmendment
      || !!amendment && amendment.attemptId === requested.attemptId && amendment.revision === requested.revision
        && claim.sourceRefresh.amendmentId !== amendment.id);
  if (!sameApproval) return false;
  const sameBase = retriesApprovedDeviceBase(claim, requested);
  if (claim.failure?.reason === "device-interrupted" && !sameBase) return false;
  if (!sameBase
    && (claim.delivery?.baseRevision === requested.revision || !claim.delivery?.sourceFrom?.length)) return false;
  // 追加测试授权固定了源码版本，后续恢复不得因换版本而悄悄退回原文件范围。
  if (claim.prePrAmendments?.length && (!requested.attemptId
    || !amendmentRecoveryBound(claim, requested.attemptId, requested.revision))) return false;
  if (requested.attemptId) return ["waiting", "uncertain"].includes(claim.phase) && claim.pendingWorkerAttempt === requested.attemptId
    && canRetryWorkerFailure(claim.failure);
  return claim.phase === "uncertain" && claim.failure?.stage === "preflight" && !claim.sessionId
    && !claim.retriedWorkerAttempt && !claim.retryCount;
}
