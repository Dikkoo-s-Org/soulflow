import type { CodeReceipt, CodeWork, CodexInterval, CodexTiming } from "./protocol.mts";
import type { DeliveryFailure } from "../../delivery/execution-contracts.mts";
import type { WorkerTokenTurn } from "./usage.mts";

type WorkerAttemptState = "offered" | Exclude<CodeReceipt["phase"], "start-request" | "start-confirmed"> | "cancelled";
export type WorkerFailureScope = Pick<CodeWork, "repo" | "issue" | "issueRevision" | "plan">;
type FailureEvidence = Pick<Extract<CodeReceipt, { phase: "failed" }>, "failureStage" | "failureReason" | "patchDiagnostics"
  | "isolation" | "candidateDigest" | "candidateFiles" | "candidatePatch" | "candidatePatchDigest">;
// 开工依据由主机在收到失败回执时记录。旧查询提供者可能只返回尝试标识。
type FailureOrigin = { failureFrom?: "accepted" | "started" };
export type FailedWorkerAttempt = FailureEvidence & FailureOrigin & { id: string; revision?: string };

// 持久化与回读共用同一组失败证据，避免将线程、用量和其他回执字段一起传给恢复流程。
export function workerFailureEvidence({ failureStage, failureReason, patchDiagnostics, isolation,
  candidateDigest, candidateFiles, candidatePatch, candidatePatchDigest }: FailureEvidence): FailureEvidence {
  return {
    ...(failureStage ? { failureStage } : {}),
    ...(failureReason ? { failureReason } : {}),
    ...(patchDiagnostics ? { patchDiagnostics } : {}),
    ...(isolation ? { isolation } : {}),
    ...(candidateDigest ? { candidateDigest, candidateFiles } : {}),
    ...(candidatePatch ? { candidatePatch, candidatePatchDigest } : {}),
  };
}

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
  startVersion?: string;
  startProcess?: string;
  // 传输结束不证明设备已经停工。保存最后一个可证实的阶段，等待原实例对账。
  awaitingOutcome?: "accepted" | "started";
  lateOutcome?: { at: number; phase: "tested" | "failed" | "interrupted" | "declined"; digest: string };
  modelStarts?: readonly { id: string; version: string; thread?: string }[];
  id: string; device: string; name: string; instance: string; repo: string; issue: number; revision: string;
  flowId: string; digest: string; issueRevision: string; state: WorkerAttemptState; assignedAt: number; updatedAt: number;
  plan: CodeWork["plan"]; weight: number; slots: number; assignedLoad: number; files: CodeWork["files"];
  receipt?: FailureEvidence & FailureOrigin & { digest: string; at: number; thread?: string; patch?: string;
    codexTiming?: CodexTiming;
    codexInterval?: CodexInterval;
    tokenTurns?: WorkerTokenTurn[] };
};

export function isUnfinishedWorkerAttempt(state: WorkerAttemptState) {
  return state === "offered" || state === "accepted" || state === "started";
}
