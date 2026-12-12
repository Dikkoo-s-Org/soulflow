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

type WorkerReceiptLookup = Pick<WorkerRecoveryCapabilities, "confirmedWorkerInterruption" | "failedWorkerAttempt">;

function interruptionOnApprovedBase(delivery: WorkerReceiptLookup, scope: WorkerFailureScope, c: Claim) {
  const attempt = delivery.confirmedWorkerInterruption?.(scope);
  if (attempt && attempt.revision === c.delivery?.baseRevision) return attempt;
}

export function workerRecoveryAttemptId(delivery: WorkerReceiptLookup, scope: WorkerFailureScope, c: Claim) {
  return c.failure?.reason === "device-interrupted" ? interruptionOnApprovedBase(delivery, scope, c)?.id
    : delivery.failedWorkerAttempt?.(scope)?.id;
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
  if (!delivery?.conversation) return;
  const requested = delivery.sourceRefresh;
  const kind = workerRecoveryKind(c, requested?.attemptId);
  if (!kind || !delivery.reviewScopeCurrent?.(c)) return;
  const scope = workerScope(repo, c);
  if (!scope) return;
  const interrupted = interruptionOnApprovedBase(delivery, scope, c);
  const failureAttempt = interrupted ? undefined : delivery.failedWorkerAttempt?.(scope);
  const attempt = interrupted ?? failureAttempt;
  if (!attempt) return;
  const failure: DeliveryFailure = failureAttempt ? {
    stage: "device", reason: failureAttempt.failureReason ?? "device-failed",
    ...(failureAttempt.patchDiagnostics ? { patchDiagnostics: failureAttempt.patchDiagnostics } : {}),
    ...(failureAttempt.failureStage ? { workerStage: failureAttempt.failureStage } : {}),
    ...(failureAttempt.isolation ? { isolation: failureAttempt.isolation } : {}),
    ...(failureAttempt.candidateDigest ? { candidateDigest: failureAttempt.candidateDigest, candidateFiles: failureAttempt.candidateFiles } : {}),
    ...(failureAttempt.candidatePatch ? { candidatePatch: failureAttempt.candidatePatch, candidatePatchDigest: failureAttempt.candidatePatchDigest } : {}),
  } : { stage: "device", reason: "device-interrupted" };
  return decideWorkerReceipt(c, kind, attempt.id, failure, {
    requested, attemptAllowed: delivery.recoverDeviceTestAttempts?.has(attempt.id) === true,
    local: delivery.executionMode === "local", amendmentId: activePrePrAmendment(c)?.id,
    matchesRefresh: queued => !!requested && matchesSourceRefresh(queued, requested),
  });
}
