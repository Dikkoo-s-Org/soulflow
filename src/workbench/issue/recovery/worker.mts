import { decideWorkerReceipt, workerRecoveryKind } from "../../../delivery/issue/recovery.mts";
import type { WorkerFailureScope } from "../../../execution/code-worker/pool.mts";
import type { DeliveryFailure } from "../../../delivery/execution-contracts.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import type { WorkerRecoveryCapabilities } from "../contracts.mts";
import { matchesSourceRefresh } from "./source-refresh.mts";
import { activePrePrAmendment } from "../amendment/record.mts";

export function workerScope(repo: string, c: Claim): WorkerFailureScope | undefined {
  const approved = c.approval;
  if (approved?.quality) return { repo, issue: c.number, issueRevision: approved.issueRevision,
    plan: { flowId: approved.flowId, version: approved.version, flowDigest: approved.quality.flowDigest,
      batchDigest: approved.quality.batchDigest } };
}

type RecoveryOptions = {
  delivery: WorkerRecoveryCapabilities | undefined; repo: string;
  save: (claim: Claim, action: string) => void;
};

export function queueWorkerRecovery(c: Claim, { delivery, repo, save }: RecoveryOptions) {
  const decision = readWorkerRecovery(repo, c, delivery);
  if (decision?.action) save(decision.claim, decision.action);
  return { claim: decision?.claim ?? c, ready: decision?.ready ?? false };
}

function readWorkerRecovery(repo: string, c: Claim, delivery: WorkerRecoveryCapabilities | undefined) {
  if (!delivery?.conversation || !delivery.failedWorkerAttempt) return;
  const requested = delivery.sourceRefresh;
  const kind = workerRecoveryKind(c, requested?.attemptId);
  if (!kind || !delivery.reviewScopeCurrent?.(c)) return;
  const scope = workerScope(repo, c);
  const attempt = scope && delivery.failedWorkerAttempt(scope);
  if (!attempt) return;
  const failure: DeliveryFailure = { stage: "device", reason: attempt.failureReason ?? "device-failed",
    ...(attempt.patchDiagnostics ? { patchDiagnostics: attempt.patchDiagnostics } : {}),
    ...(attempt.failureStage ? { workerStage: attempt.failureStage } : {}), ...(attempt.isolation ? { isolation: attempt.isolation } : {}),
    ...(attempt.candidateDigest ? { candidateDigest: attempt.candidateDigest, candidateFiles: attempt.candidateFiles } : {}),
    ...(attempt.candidatePatch ? { candidatePatch: attempt.candidatePatch, candidatePatchDigest: attempt.candidatePatchDigest } : {}) };
  return decideWorkerReceipt(c, kind, attempt.id, failure, {
    requested, attemptAllowed: delivery.recoverDeviceTestAttempts?.has(attempt.id) === true,
    local: delivery.executionMode === "local", amendmentId: activePrePrAmendment(c)?.id,
    matchesRefresh: queued => !!requested && matchesSourceRefresh(queued, requested),
  });
}
