import type { openActivityStore } from "../audit/activity-store.mts";

type ActivityReport = ReturnType<ReturnType<typeof openActivityStore>["report"]>;

function countDispatchJobs(details: unknown) {
  if (!details || typeof details !== "object" || !("jobs" in details) || !Array.isArray(details.jobs)) return;
  const counts = { ready: 0, failed: 0, blocked: 0 };
  for (const job of details.jobs as unknown[]) {
    if (!job || typeof job !== "object" || !("status" in job)) continue;
    const { status } = job;
    if (status === "ready" || status === "failed" || status === "blocked") counts[status] += 1;
  }
  return counts;
}

export function auditReportView(report: ActivityReport) {
  return {
    ...report,
    recent: report.recent.map(event => {
      const jobCounts = event.kind === "dispatch.finished" ? countDispatchJobs(event.details) : undefined;
      return { ...event, ...(jobCounts ? { jobCounts } : {}) };
    }),
  };
}
