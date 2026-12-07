import { qualitySources } from "../../connections/git/sources.mts";
import { readVerification } from "../../planning/tickets/quality/acceptance.mts";
import type { QualityTicket } from "../../planning/tickets/quality/packet.mts";
import { reviewTicketSources, type TicketSourceReviewer } from "../../planning/tickets/quality/source-review.mts";
import type { Run } from "./state.mts";

export type IntakeBatch = {
  batchId: string;
  owner: string;
  revision: string;
  tickets: { id: string; files: string[]; dependsOn: string[]; criteria: { id: string; text: string }[] }[];
};

type Job = Run["jobs"][number];

function describe(run: Run, job: Job, reviewing: boolean) {
  const waitingOn = job.dependsOn.filter(id => !run.jobs.some(parent =>
    parent.id === id && parent.artifact?.review === "accepted"));
  const { intake } = job;
  const outcome = run.status === "failed" && job.status === "queued" ? "blocked" : job.status;
  const pendingLaunch = run.status === "ready" || run.status === "paused";
  const status = outcome !== "queued" ? outcome : reviewing ? "reviewing"
    : intake?.approved ? (pendingLaunch ? "awaiting-launch" : waitingOn.length ? "waiting-dependency" : "eligible")
      : intake?.finding?.status === "pass" ? "awaiting-approval" : "needs-evidence";
  return { id: job.id, status, waitingOn, finding: intake?.finding, problem: intake?.problem,
    artifactReview: job.artifact?.review };
}

export function createDirectIntake({ workspace, runs, save, launch, reviewer, signal }: {
  workspace: string;
  runs: Map<string, Run>;
  save: (run: Run) => boolean;
  launch: (run: Run) => number;
  reviewer?: TicketSourceReviewer | undefined;
  signal: AbortSignal;
}) {
  const active = new Set<Job>();
  const find = (owner: string, id: string) => {
    const run = runs.get(id);
    return run?.intakeOwner === owner ? run : undefined;
  };

  function update(run: Run, job: Job, fields: Partial<Job>) {
    if (!save({ ...run, jobs: run.jobs.map(item => item === job ? { ...job, ...fields } : item) })) return false;
    Object.assign(job, fields);
    return true;
  }

  function receive(batch: IntakeBatch) {
    const previous = runs.get(batch.batchId);
    if (previous) return previous.intakeOwner === batch.owner && previous.revision === batch.revision ? previous : undefined;
    const run: Run = {
      id: batch.batchId, flowId: batch.batchId, plan: { id: batch.batchId, version: 1 },
      intakeOwner: batch.owner, revision: batch.revision, kind: "code", status: "ready",
      jobs: batch.tickets.map(ticket => ({
        id: ticket.id, title: ticket.id, instructions: ticket.criteria.map(item => item.text).join("\n"),
        dependsOn: ticket.dependsOn, editPaths: ticket.files, sources: [],
        criteria: ticket.criteria.map(item => item.id), status: "queued", intake: { criteria: ticket.criteria },
      })),
    };
    if (!save(run)) return;
    runs.set(run.id, run);
    return run;
  }

  function ticketForReview(job: Job): QualityTicket {
    return { id: job.id, title: job.title, instructions: job.instructions, dependsOn: job.dependsOn,
      criteria: job.criteria, paths: job.editPaths ?? [], validation: job.validation ?? [] };
  }
  const stopped = (run: Run) => signal.aborted || run.status === "failed";

  return {
    status(owner: string, batchId: string) {
      const run = find(owner, batchId);
      return run?.jobs.map(job => describe(run, job, active.has(job)));
    },
    async review(batch: IntakeBatch, ticketId: string, evidence: unknown) {
      if (!reviewer || signal.aborted) return { status: 503, error: "逐单复核不可用。" };
      const original = batch.tickets.find(ticket => ticket.id === ticketId);
      if (!original) return { status: 404, error: "未找到该工单。" };
      let validation: ReturnType<typeof readVerification>;
      try { validation = readVerification(evidence, original.criteria.map(item => item.id), ticketId); }
      catch (error) { return { status: 422, error: error instanceof Error ? error.message : "请逐项补齐验证步骤。" }; }
      const run = receive(batch);
      const job = run?.jobs.find(item => item.id === ticketId);
      const intake = job?.intake;
      if (!run || !job || !intake) return { status: 503, error: "无法保存工单复核状态。" };
      if (active.has(job) || job.status !== "queued" || intake.approved || intake.finding?.status === "pass" || run.status === "failed") {
        return { status: 409, error: "该工单当前无法重新复核。" };
      }
      active.add(job);
      try {
        const packet = { revision: batch.revision, tickets: run.jobs.map(ticketForReview),
          planning: { documents: [], criteria: batch.tickets.flatMap(item => item.criteria) } };
        const ticket = { ...ticketForReview(job), validation };
        const sources = await qualitySources(workspace, batch.revision, ticket.paths, signal);
        const finding = await reviewTicketSources(packet, ticket, sources, reviewer, signal, undefined, batch.batchId);
        if (stopped(run)) return { status: 409, error: "该批次已停止。" };
        return update(run, job, { validation, intake: { criteria: intake.criteria, finding } }) ? { status: 200 }
          : { status: 503, error: "无法保存工单复核结果。" };
      } catch {
        if (stopped(run)) return { status: 409, error: "该批次已停止。" };
        const problem = "工单复核未取得有效结果，可以补齐材料后重试。";
        return update(run, job, { intake: { criteria: intake.criteria, problem } })
          ? { status: 422, error: problem } : { status: 503, error: "无法保存工单复核结果。" };
      } finally { active.delete(job); }
    },
    approve(owner: string, batchId: string, ticketId: string) {
      const run = find(owner, batchId);
      const job = run?.jobs.find(item => item.id === ticketId);
      const intake = job?.intake;
      if (!run || !job || !intake || intake.finding?.status !== "pass" || run.status === "failed" || signal.aborted) return 409;
      if (!intake.approved && !update(run, job, { intake: { ...intake, approved: true } })) return 503;
      return launch(run);
    },
  };
}
