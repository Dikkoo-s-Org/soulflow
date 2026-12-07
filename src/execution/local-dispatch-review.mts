import type { Flow } from "../planning/conversation-state.mts";
import { planFor } from "../planning/dispatch-tickets.mts";
import { readLocalCodePatch } from "./local-code-changes.mts";
import type { LocalDispatchEvent } from "./local-dispatch-events.mts";
import { isLocalRunActive, type CodeArtifact, type Run } from "./local-dispatch-state.mts";

export const codeReviewOptions = ["通过此版本", "不通过"] as const;

export function createLocalDispatchReview({ runs, signal, save, wakeDispatch }: {
  runs: ReadonlyMap<string, Run>;
  signal: AbortSignal;
  save: (run: Run, event?: LocalDispatchEvent) => boolean;
  wakeDispatch: () => void;
}) {
  function pendingReviews() {
    return [...runs.values()].filter(run => run.kind === "code" && (isLocalRunActive(run) || run.status === "paused")).flatMap(run => run.jobs.flatMap(job => {
      const artifact = job.artifact;
      if (!artifact || artifact.review || !job.patchPath || job.status !== "ready") return [];
      const successors = run.jobs.filter(candidate => candidate.status === "queued" && candidate.dependsOn.includes(job.id));
      return successors.length ? [{ run, job, artifact, patchPath: job.patchPath, successors }] : [];
    }));
  }

  async function review(id: string, body: unknown, flows: readonly Flow[], actor?: string) {
    const pending = pendingReviews().find(item => item.artifact.id === id);
    if (!pending) return [...runs.values()].some(run => run.jobs.some(job => job.artifact?.id === id)) ? 409 : 404;
    if (signal.aborted) return 409;
    const value = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
    const answer = value?.review;
    if (Object.keys(value ?? {}).length !== 1 || (answer !== codeReviewOptions[0] && answer !== codeReviewOptions[1])) return 422;
    const { run, job, artifact, patchPath } = pending;
    const flow = flows.find(flow => flow.id === run.flowId);
    if (!flow) return 409;
    let decision: NonNullable<CodeArtifact["review"]> = answer === codeReviewOptions[0] ? "accepted" : "rejected";
    if (decision === "accepted") {
      try {
        await readLocalCodePatch(patchPath, artifact.patchSha256);
      } catch {
        decision = "invalid";
      }
    }
    // 异步读取期间可能已有答复或批次已结束，只接受当前仍待验收的同一产物。
    const plan = planFor(flow)?.plan;
    if (signal.aborted || plan?.id !== run.plan.id || plan.version !== run.plan.version
      || !pendingReviews().some(item => item.artifact === artifact)) return 409;
    const updated = { ...run, jobs: run.jobs.map(item => item === job ? { ...job, artifact: { ...artifact, review: decision } } : item) };
    if (!save(updated, { kind: "dispatch.reviewed", flowId: run.flowId, subject: run.id,
      details: { jobId: job.id, artifactId: artifact.id, patchSha256: artifact.patchSha256,
        plan: run.plan, revision: run.revision, decision, actor } })) return 503;
    artifact.review = decision;
    wakeDispatch();
    return decision === "invalid" ? 409 : 200;
  }
  return { pendingReviews, review };
}
