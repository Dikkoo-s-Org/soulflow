import type { QualityReceipt } from "../planning/dispatch-quality.mts";
import type { DispatchKind, Ticket } from "../planning/dispatch-tickets.mts";
import type { AccountAssignment } from "./codex-account-dispatch.mts";
import type { LocalCodePatch } from "./local-code-changes.mts";
import type { LocalJobState } from "./local-job-scheduler.mts";

export type PatchRef = { ticketId: string; artifactId: string; patchSha256: string };
export type CodeArtifact = LocalCodePatch & { id: string; upstream: PatchRef[]; review?: "accepted" | "rejected" | "invalid" };
type Job = Ticket & LocalJobState & {
  model?: string;
  accountRef?: string;
  accountAssignment?: AccountAssignment;
  threadId?: string;
  report?: string;
  reportPath?: string;
  changedFiles?: string[];
  patchPath?: string;
  artifact?: CodeArtifact;
  error?: string;
};
export type Run = {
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
