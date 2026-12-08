import type { CandidateFile, CodeReceipt, CodeWork, CodexInterval, CodexTiming, WorkerFailureStage } from "./protocol.mts";
import type { IsolationEvidence } from "../isolation-evidence.mts";
import type { PatchDiagnostic } from "../patch-diagnostics.mts";
import type { WorkerTokenTurn } from "./usage.mts";

export type WorkerAttemptState = "offered" | CodeReceipt["phase"] | "cancelled";
export type WorkerFailureScope = Pick<CodeWork, "repo" | "issue" | "issueRevision" | "plan">;
export type WorkerAttempt = {
  id: string; device: string; name: string; instance: string; repo: string; issue: number; revision: string;
  flowId: string; digest: string; issueRevision: string; state: WorkerAttemptState; assignedAt: number; updatedAt: number;
  plan: CodeWork["plan"]; weight: number; slots: number; assignedLoad: number; files: CodeWork["files"];
  receipt?: { digest: string; at: number; thread?: string; patch?: string; failureStage?: WorkerFailureStage;
    failureReason?: Extract<CodeReceipt, { phase: "failed" }>["failureReason"];
    patchDiagnostics?: PatchDiagnostic[];
    codexTiming?: CodexTiming;
    codexInterval?: CodexInterval;
    tokenTurns?: WorkerTokenTurn[];
    isolation?: IsolationEvidence; candidateDigest?: string; candidateFiles?: CandidateFile[]; candidatePatch?: string; candidatePatchDigest?: string };
};

export function isUnfinishedWorkerAttempt(state: WorkerAttemptState) {
  return state === "offered" || state === "accepted" || state === "started";
}
