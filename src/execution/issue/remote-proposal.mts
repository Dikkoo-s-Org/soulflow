import { basename } from "node:path";
import { IssueDeliveryFailed, IssueDeviceUnavailable, IssueVerificationUncertain } from "../../delivery/execution-contracts.mts";
import type { CodeWorkerPool } from "../code-worker/pool.mts";
import { contentDigest } from "../code-worker/protocol.mts";

type WorkerExecution = Parameters<CodeWorkerPool["execute"]>;

export async function remoteProposal({
  workers, input, previousCandidatePatch, signal, timeoutMs, connected, ensureCurrent, verifyReceipt,
  workerOffered, deferIfNoDevice, target, removeDeferredWorkspace,
}: {
  workers: CodeWorkerPool;
  input: Omit<WorkerExecution[0], "previousCandidatePatch">;
  previousCandidatePatch: string | undefined;
  signal: WorkerExecution[1];
  timeoutMs: WorkerExecution[2];
  connected: WorkerExecution[3];
  ensureCurrent: WorkerExecution[4];
  verifyReceipt: WorkerExecution[5];
  workerOffered: WorkerExecution[6];
  deferIfNoDevice: WorkerExecution[7];
  target: string;
  removeDeferredWorkspace: (path: string) => Promise<void>;
}) {
  const candidatePatchDigest = previousCandidatePatch ? contentDigest(previousCandidatePatch) : undefined;
  const result = await workers.execute({
    ...input,
    ...(previousCandidatePatch && candidatePatchDigest
      ? { previousCandidatePatch: { sha256: candidatePatchDigest, patch: previousCandidatePatch } } : {}),
  }, signal, timeoutMs, connected, ensureCurrent, verifyReceipt, workerOffered, deferIfNoDevice)
    .catch(async (error: unknown) => {
      if (error instanceof IssueDeviceUnavailable) {
        try { await removeDeferredWorkspace(target); }
        catch { throw new IssueDeviceUnavailable(error.requiredFileBytes, basename(target)); }
      }
      throw error;
    });
  if (result.phase === "failed") {
    throw new IssueDeliveryFailed({
      stage: "device", reason: result.failureReason ?? "device-failed",
      ...(result.patchDiagnostics ? { patchDiagnostics: result.patchDiagnostics } : {}),
      ...(result.failureStage ? { workerStage: result.failureStage } : {}),
      ...(result.isolation ? { isolation: result.isolation } : {}),
      ...(result.candidateDigest ? { candidateDigest: result.candidateDigest, candidateFiles: result.candidateFiles } : {}),
      ...(result.candidatePatch ? { candidatePatch: result.candidatePatch, candidatePatchDigest: result.candidatePatchDigest } : {}),
    });
  }
  if (result.phase !== "tested") throw new IssueVerificationUncertain("needs-reconciliation");
  return { output: result.output, patch: result.patch };
}
