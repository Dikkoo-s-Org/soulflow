import type { QualityReceipt } from "../planning/tickets/quality.mts";
import type { DispatchKind, Ticket } from "../planning/tickets/draft.mts";
import type { AccountAssignment } from "../execution/codex/accounts/dispatch.mts";
import type { CodexTokenUsage } from "../execution/codex/attempt.mts";
import type { LocalCodePatch } from "../execution/local-code-changes.mts";
import type { LocalJobState } from "./schedule.mts";
import type { TicketSourceFinding } from "../planning/tickets/quality/packet.mts";

export type PatchRef = { ticketId: string; artifactId: string; patchSha256: string };
export type CodeArtifact = LocalCodePatch & { id: string; upstream: PatchRef[]; review?: "accepted" | "rejected" | "invalid" };
export const codeReviewOptions = ["通过此版本", "不通过"] as const;
type Job = Ticket & LocalJobState & {
  intake?: { criteria: { id: string; text: string }[]; finding?: TicketSourceFinding; problem?: string; approved?: true };
  model?: string;
  accountRef?: string;
  accountAssignment?: AccountAssignment;
  threadId?: string;
  usage?: CodexTokenUsage;
  report?: string;
  reportPath?: string;
  changedFiles?: string[];
  patchPath?: string;
  artifact?: CodeArtifact;
  error?: string;
};
export type Run = {
  intakeOwner?: string;
  id: string;
  flowId: string;
  plan: { id: string; version: number };
  kind: DispatchKind;
  status: "preparing" | "ready" | "running" | "waiting" | "paused" | "finished" | "failed";
  jobs: Job[];
  error?: string;
  revision?: string;
  directory?: string;
  planningModel?: string;
  quality?: QualityReceipt;
};

export const isLocalRunActive = (run: Run) => run.status === "running" || run.status === "waiting";
export const canResumeLocalRun = (run: Run) => run.jobs.some(job => job.status === "queued")
  && run.jobs.every(job => job.status === "ready" || job.status === "queued");
export const localRunStopped = "执行已中断。请核对已完成工单和产物，再准备新的批次。";
