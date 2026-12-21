import { scrubAuditText } from "../../audit/redaction.mts";
import { dispatchOverview, type DispatchMonitor } from "../../execution/dispatch-monitor.mts";
import type { WorkbenchHttpOptions } from "../http/options.mts";
import type { createLocalCodexRuntime } from "../local-codex-runtime.mts";
import type { Member } from "../members.mts";

type Api = WorkbenchHttpOptions;
type Remote = NonNullable<Api["remoteLink"]>;
type DispatchSources = {
  flows: Pick<Api["flows"], "list">;
  dispatch?: Pick<NonNullable<Api["dispatch"]>, "reviews" | "list"> | undefined;
  monitor?: Pick<DispatchMonitor, "snapshot"> | undefined;
  localCodex: Pick<ReturnType<typeof createLocalCodexRuntime>, "snapshot">;
  remoteLink?: {
    handoff: Pick<Remote["handoff"], "snapshot">;
    code: Pick<NonNullable<Remote["code"]>, "permits" | "snapshot"> | undefined;
    ingress: Remote["ingress"];
  } | undefined;
};
const recentMonitorRuns = 4;

export function createDispatchStatus({ flows, dispatch, monitor, localCodex, remoteLink }: DispatchSources) {
  return function dispatchStatus(member?: Member) {
    if (!monitor || !dispatch) return;
    const conversations = flows.list();
    const names = new Map(conversations.map(flow => [flow.id, scrubAuditText(flow.title)]));
    const reviewing = new Set(dispatch.reviews().map(item => item.artifact.id));
    const actor = member?.login ?? member?.id;
    const privateFlows = new Set(conversations.filter(flow => member?.id === "implementer"
      && flow.requestedBy && flow.requestedBy !== actor).map(flow => flow.id));
    const allRuns = dispatch.list();
    const privateBatches = new Set(allRuns.filter(run => privateFlows.has(run.flowId)
      || run.intakeOwner && run.intakeOwner !== actor && member?.id !== "reviewer")
      .map(run => run.id));
    const runs = allRuns.filter(run => run.status !== "ready" && run.status !== "preparing" && !privateBatches.has(run.id));
    const jobs = runs.filter((run, index) => index >= runs.length - recentMonitorRuns || run.status === "running" || run.status === "waiting")
      .flatMap(run => {
        const byId = new Map(run.jobs.map(job => [job.id, job]));
        return run.jobs.map(job => {
          // 旧批次拦截时可能保留草稿状态。批次已失败，这些草稿只作为历史展示。
          const blockedByBatch = run.status === "failed" && job.status === "queued";
          const status = blockedByBatch ? "blocked" as const : job.status;
          const waitingOn = status === "queued" ? job.dependsOn.filter(id => {
            const input = byId.get(id);
            return input?.status !== "ready" || (run.kind === "code" && input.artifact?.review !== "accepted");
          }) : [];
          const waitingReason = status !== "queued" ? undefined
            : run.intakeOwner !== undefined && !job.intake?.approved ? "approval"
              : waitingOn.length ? "dependencies" : "queue";
          return {
            flowId: run.flowId, batchId: run.id, planVersion: run.plan.version, ticketId: job.id, task: scrubAuditText(job.title),
            title: names.get(run.flowId), dependsOn: job.dependsOn, status, ...(blockedByBatch ? { blockedByBatch } : {}),
            waitingOn, ...(waitingReason === undefined ? {} : { waitingReason }),
            startedAt: job.startedAt, finishedAt: job.finishedAt, accountRef: job.accountRef, accountAssignment: job.accountAssignment,
            ...(job.usage ? { usage: job.usage } : {}),
            reviewing: job.artifact ? reviewing.has(job.artifact.id) : false, review: job.artifact?.review,
          };
        });
      });
    const remote = remoteLink?.handoff.snapshot();
    const code = remoteLink?.code;
    const status = monitor.snapshot();
    const visibleSession = (session: { batchId?: string | undefined; flowId?: string | undefined }) =>
      !privateFlows.has(session.flowId ?? "") && !privateBatches.has(session.batchId ?? session.flowId ?? "");
    const hosts = status.hosts.map(host => ({
      ...host, active: host.active.filter(visibleSession), recent: host.recent.filter(visibleSession),
    }));
    return { ...status, hosts, localCodex: localCodex.snapshot(), jobs, overview: dispatchOverview(jobs, remote?.jobs ?? []),
      waiting: jobs.filter(job => job.status === "queued"), ...(remoteLink ? {
      remote: { ...remote, devices: remote?.devices.map(device => ({ ...device, code: code?.permits(device.id) ?? false })),
        endpoint: remoteLink.ingress.endpoint(), canManage: !member || member.id === "implementer" },
      ...(code ? { codeWorkers: code.snapshot(privateFlows) } : {}),
    } : {}) };
  };
}
