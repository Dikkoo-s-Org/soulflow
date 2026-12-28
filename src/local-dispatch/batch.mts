import { GitSourceError } from "../connections/git/errors.mts";
import { TicketValidationError, QualityReviewError } from "../planning/tickets/errors.mts";
import { randomUUID } from "node:crypto";
import type { Checkpoint } from "../audit/contracts.mts";
import { dispatchTicketOutputBytes, qualitySourceInputBytes } from "../config/runtime.mts";
import type { Flow } from "../planning/conversation/state.mts";
import { planningDigest, qualityBlock, qualityCurrent, type QualityReviewer } from "../planning/tickets/quality.mts";
import type { TicketSourceReviewer } from "../planning/tickets/quality/source-review.mts";
import { planFor, type DispatchKind, type ModelRouting } from "../planning/tickets/draft.mts";
import type { CodexAccountDispatch } from "../execution/codex/accounts/dispatch.mts";
import { startCodexQuestionAttempt, startCodexReadOnlyTask } from "../execution/codex/attempt.mts";
import type { DispatchMonitor } from "../execution/dispatch-monitor.mts";
import { LocalDispatchError, createLocalDispatchAttempts } from "./attempts.mts";
import type { LocalDispatchEvent } from "./events.mts";
import { createLocalDispatchExecution } from "./execute.mts";
import { createDirectIntake } from "./intake.mts";
import { createLocalDispatchPlanner, reviewedLocalBatch } from "./plan.mts";
import { createLocalDispatchReview } from "./review.mts";
import { canResumeLocalRun, isLocalRunActive, localRunStopped, type Run } from "./state.mts";

export { readDispatchTickets } from "../planning/tickets/draft.mts";
export { codeReviewOptions } from "./review.mts";
export type { Run } from "./state.mts";
export { runLocalJobs } from "./schedule.mts";

type Start = typeof startCodexReadOnlyTask;
export function createLocalDispatch(workspace: string, concurrency: number, {
  split = startCodexQuestionAttempt, execute = startCodexReadOnlyTask, record, routing, monitor, store, artifactRoot, codexAccounts, qualityReviewer, intakeReviewer,
  ticketOutputMaxBytes = dispatchTicketOutputBytes(), sourceInputMaxBytes = qualitySourceInputBytes(),
}: {
  split?: typeof startCodexQuestionAttempt; execute?: Start; record?: (event: LocalDispatchEvent) => boolean;
  routing?: ModelRouting; monitor?: DispatchMonitor; store?: Checkpoint<Run, LocalDispatchEvent>; artifactRoot?: string; codexAccounts?: CodexAccountDispatch;
  qualityReviewer?: QualityReviewer; ticketOutputMaxBytes?: number; sourceInputMaxBytes?: number;
  intakeReviewer?: TicketSourceReviewer;
} = {}) {
  const runs = new Map<string, Run>();
  const operations = new Map<string, Promise<void>>();
  const attempts = createLocalDispatchAttempts();
  const shutdown = new AbortController();
  let notifyReviewChange: () => void;
  const nextReview = () => new Promise<void>(resolve => { notifyReviewChange = resolve; });
  let reviewChanged = nextReview();

  function wakeDispatch() {
    notifyReviewChange();
    reviewChanged = nextReview();
  }

  function save(run: Run, event?: LocalDispatchEvent) {
    if (store) return store.save(run.id, run, event);
    return !event || record?.(event) !== false;
  }

  for (const run of store?.load() ?? []) {
    if (run.status === "preparing" || isLocalRunActive(run)) {
      if (run.jobs.length && run.jobs.every(job => job.status === "ready")) run.status = "finished";
      else if (run.kind === "code" && canResumeLocalRun(run)) run.status = "paused";
      else {
        run.status = "failed";
        run.error = localRunStopped;
        for (const job of run.jobs) {
          if (job.status === "running") {
            job.status = "failed";
            job.error = "会话或补丁结果待核对。";
          } else if (job.status === "queued") job.status = "blocked";
        }
      }
      if (!save(run, { kind: "dispatch.finished", flowId: run.flowId, subject: run.id,
        details: { status: run.status, reason: "restart" } })) throw Error("无法恢复工单状态。");
    }
    if (qualityReviewer && run.kind === "code" && !run.intakeOwner && !run.quality && (run.status === "ready" || run.status === "paused")) {
      run.status = "failed";
      run.error = "旧批次没有派发前质量校验记录，请重新准备工单。";
      if (!save(run)) throw Error("无法恢复工单状态。");
    }
    runs.set(run.id, run);
  }

  function track(flowId: string, operation: Promise<void>) {
    operations.set(flowId, operation);
    const release = () => operations.delete(flowId);
    void operation.then(release, release);
  }

  const planner = createLocalDispatchPlanner({ workspace, split, routing, monitor, qualityReviewer, signal: shutdown.signal,
    ticketOutputMaxBytes, sourceInputMaxBytes, result: attempts.run });
  const dispatch = createLocalDispatchExecution({ workspace, concurrency, execute, monitor, artifactRoot, codexAccounts,
    signal: shutdown.signal, persistent: !!store, reviewChanged: () => reviewChanged, save, result: attempts.run });
  const reviews = createLocalDispatchReview({ runs, signal: shutdown.signal, save, wakeDispatch });

  function launchIntake(run: Run) {
    if (isLocalRunActive(run)) {
      wakeDispatch();
      return 200;
    }
    if (run.status === "finished") return 200;
    if (run.status !== "ready" && run.status !== "paused") return 409;
    if (!save({ ...run, status: "running" }, { kind: "dispatch.started", flowId: run.flowId, subject: run.id,
      details: { kind: run.kind, plan: run.plan, revision: run.revision, resumed: run.status === "paused" } })) return 503;
    run.status = "running";
    track(run.flowId, dispatch(run, "直接录入工单"));
    return 200;
  }
  const intake = createDirectIntake({ workspace, runs, save, launch: launchIntake,
    reviewer: intakeReviewer, signal: shutdown.signal });
  for (const run of runs.values()) {
    // 授权回执可能已保存，但进程在保存派发状态前退出。
    if (run.intakeOwner && (run.status === "paused" || (run.status === "ready" && run.jobs.some(job => job.intake?.approved)))) {
      launchIntake(run);
    }
  }

  async function prepare(current: Flow, run: Run) {
    try {
      const flow = structuredClone(current);
      const { revision, reviewer } = await planner.planTickets(flow, run);
      if (reviewer) {
        const receipt = await planner.review(flow, run, revision, reviewer);
        if (receipt.flowDigest !== planningDigest(current)) throw new TicketValidationError("工单校验未通过：规划版本已变化，请重新准备。");
        run.quality = receipt;
        const problem = qualityBlock(receipt);
        if (problem) throw new QualityReviewError(`质量复核未通过。\n${problem}`);
      }
      run.status = "ready";
      if (!save(run, { kind: "dispatch.prepared", flowId: run.flowId, subject: run.id,
        details: { kind: run.kind, plan: run.plan, revision, quality: run.quality,
          jobs: run.jobs.map(({ id, dependsOn, editPaths, modelRoute }) => ({ id, dependsOn, editPaths, modelRoute })) } })) {
        throw Error("无法保存本地工单。");
      }
    } catch (error) {
      run.status = "failed";
      run.error = (error instanceof TicketValidationError || error instanceof QualityReviewError || error instanceof LocalDispatchError || error instanceof GitSourceError)
        ? error.message : "无法准备本地工单。";
      save(run, { kind: "dispatch.quality", flowId: run.flowId, subject: run.id,
        details: { status: "blocked", plan: run.plan, revision: run.revision, reason: run.error, quality: run.quality } });
    }
  }

  return {
    list: () => [...runs.values()],
    planGitHub: planner.planGitHub,
    intake,
    isRunning: (flowId: string) => operations.has(flowId)
      || [...runs.values()].some(run => run.flowId === flowId && (isLocalRunActive(run) || run.status === "paused")),
    reviews: reviews.pendingReviews,
    review: reviews.review,
    prepare(flow: Flow, kind: DispatchKind = "report") {
      if (flow.mode === "discussion") return 409;
      const context = planFor(flow);
      if (shutdown.signal.aborted || !context) return 409;
      const { id, version } = context.plan;
      const previous = [...runs.values()].reverse().find(run => run.flowId === flow.id && run.kind === kind && run.plan.version === version);
      if (previous && previous.status !== "failed") return 200;
      if (operations.has(flow.id)) return 409;
      const run: Run = { id: randomUUID(), flowId: flow.id, plan: { id, version }, kind, status: "preparing", jobs: [] };
      if (!save(run)) return 503;
      if (previous && !store) runs.delete(previous.id);
      runs.set(run.id, run);
      track(flow.id, prepare(flow, run));
      return 200;
    },
    start(flow: Flow, id: unknown) {
      const run = [...runs.values()].find(run => run.flowId === flow.id && run.id === id);
      const plan = planFor(flow)?.plan;
      if (shutdown.signal.aborted || !run || run.intakeOwner || !plan || plan.id !== run.plan.id || plan.version !== run.plan.version) return 409;
      if (isLocalRunActive(run) || run.status === "finished") return 200;
      if ((run.status !== "ready" && run.status !== "paused") || operations.has(flow.id)) return 409;
      if (qualityReviewer && run.kind === "code" && !qualityCurrent(run.quality, flow, reviewedLocalBatch(run))) return 409;
      if (!save({ ...run, status: "running" }, { kind: "dispatch.started", flowId: run.flowId, subject: run.id,
        details: { kind: run.kind, plan: run.plan, revision: run.revision, resumed: run.status === "paused" } })) return 503;
      run.status = "running";
      track(flow.id, dispatch(run, flow.title));
      return 200;
    },
    close() {
      shutdown.abort();
      wakeDispatch();
      attempts.close();
      return Promise.allSettled(operations.values());
    },
  };
}
