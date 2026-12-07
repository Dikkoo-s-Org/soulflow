import { ancestorsOf, type TicketDraft } from "../../planning/tickets/validate.mts";

export type LocalJobState = {
  status: "queued" | "running" | "ready" | "failed" | "blocked";
  startedAt?: number;
  finishedAt?: number;
};
type ScheduledJob = TicketDraft & LocalJobState & { artifact?: { review?: "accepted" | "rejected" | "invalid" } };

type ReviewGate<Job> = {
  signal: AbortSignal;
  changed: () => Promise<void>;
  waiting: (waiting: boolean) => void;
  canStart?: (job: Job) => boolean;
};
const reviewFailed = (job: ScheduledJob) => job.artifact?.review === "rejected" || job.artifact?.review === "invalid";

export async function runLocalJobs<Job extends ScheduledJob>(jobs: Job[], concurrency: number, execute: (job: Job, inputs: readonly Job[]) => Promise<void>, gate?: ReviewGate<Job>, checkpoint?: () => boolean) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw Error("必须设置有效的派发并发上限。");
  const running = new Set<Promise<void>>();
  const byId = new Map(jobs.map(job => [job.id, job]));
  let writeFailed = false;
  const inputsFor = (job: Job) => gate ? ancestorsOf(job, byId) : jobs.filter(input => job.dependsOn.includes(input.id));

  async function runJob(job: Job, inputs: readonly Job[]) {
    job.status = "running";
    job.startedAt = Date.now();
    try {
      if (checkpoint?.() === false) {
        writeFailed = true;
        throw Error("无法保存工单启动状态。");
      }
      await execute(job, inputs);
      job.status = "ready";
    } catch {
      job.status = "failed";
    } finally {
      job.finishedAt = Date.now();
      if (checkpoint?.() === false) writeFailed = true;
    }
  }

  while (!gate?.signal.aborted && !writeFailed) {
    for (const job of jobs.filter(entry => entry.status === "queued")) {
      if (writeFailed) break;
      const inputs = inputsFor(job);
      if (gate && inputs.some(input => reviewFailed(input) || input.status === "failed" || input.status === "blocked")) {
        job.status = "blocked";
        continue;
      }
      if (running.size >= concurrency || !job.dependsOn.every(id => byId.has(id))
        || gate?.canStart?.(job) === false
        || !inputs.every(input => input.status === "ready" && (!gate || input.artifact?.review === "accepted"))) continue;
      gate?.waiting(false);
      const operation = runJob(job, inputs).then(() => {
        running.delete(operation);
      });
      running.add(operation);
    }
    const changes = [...running];
    if (!writeFailed && gate && jobs.some(job => job.status === "queued")) {
      gate.waiting(!running.size);
      changes.push(gate.changed());
    }
    if (!changes.length) break;
    // 工单完成或人工验收都可能释放后续工作，等待验收时不占执行名额。
    await Promise.race(changes);
  }
  await Promise.all(running);
  if (writeFailed) throw Error("无法保存工单执行进度。");
  if (!checkpoint || !gate?.signal.aborted) {
    for (const job of jobs) if (job.status === "queued") job.status = "blocked";
  }
}
