import type { CodeReceipt, CodeWork, CodexInterval, CodexTiming } from "./protocol.mts";
import type { DeliveryFailure } from "../../delivery/execution-contracts.mts";
import type { WorkerTokenTurn } from "./usage.mts";

type WorkerAttemptState = "offered" | CodeReceipt["phase"] | "cancelled";
export type WorkerFailureScope = Pick<CodeWork, "repo" | "issue" | "issueRevision" | "plan">;
type FailureEvidence = Pick<Extract<CodeReceipt, { phase: "failed" }>, "failureStage" | "failureReason" | "patchDiagnostics"
  | "isolation" | "candidateDigest" | "candidateFiles" | "candidatePatch" | "candidatePatchDigest">;
export type FailedWorkerAttempt = FailureEvidence & { id: string };

export function workerDeliveryFailure(receipt: FailureEvidence): DeliveryFailure {
  return {
    stage: "device", reason: receipt.failureReason ?? "device-failed",
    ...(receipt.patchDiagnostics ? { patchDiagnostics: receipt.patchDiagnostics } : {}),
    ...(receipt.failureStage ? { workerStage: receipt.failureStage } : {}),
    ...(receipt.isolation ? { isolation: receipt.isolation } : {}),
    ...(receipt.candidateDigest ? { candidateDigest: receipt.candidateDigest, candidateFiles: receipt.candidateFiles } : {}),
    ...(receipt.candidatePatch ? { candidatePatch: receipt.candidatePatch, candidatePatchDigest: receipt.candidatePatchDigest } : {}),
  };
}

export type WorkerAttempt = {
  id: string; device: string; name: string; instance: string; repo: string; issue: number; revision: string;
  flowId: string; digest: string; issueRevision: string; state: WorkerAttemptState; assignedAt: number; updatedAt: number;
  plan: CodeWork["plan"]; weight: number; slots: number; assignedLoad: number; files: CodeWork["files"];
  receipt?: FailureEvidence & { digest: string; at: number; thread?: string; patch?: string;
    codexTiming?: CodexTiming;
    codexInterval?: CodexInterval;
    tokenTurns?: WorkerTokenTurn[] };
};

export function isUnfinishedWorkerAttempt(state: WorkerAttemptState) {
  return state === "offered" || state === "accepted" || state === "started";
}
