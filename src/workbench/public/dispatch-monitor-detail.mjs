import { accountLabel, assignmentDetail } from "./account-assignment.mjs";
import { codeActive, codeStages, jobKey, stageFor, stageLabel } from "./dispatch-monitor-stages.mjs";
import { remoteJobStatus, remoteProgress } from "./remote-workers.mjs";

const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const codeSessionClock = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
});

export function createMonitorDetail(node, onSelectFlow, onClose) {
  const detail = document.querySelector("#monitor-node-dialog");
  const detailTitle = document.querySelector("#monitor-node-title");
  const detailKind = document.querySelector("#monitor-node-kind");
  const detailMeta = document.querySelector("#monitor-node-meta");
  const detailHistory = document.querySelector("#monitor-node-history");
  const active = document.querySelector("#monitor-active");
  const recent = document.querySelector("#monitor-recent");
  let snapshot;
  let selection;
  let renderedDetail;

  function sessionRow(item, host, job) {
    const row = node("li", "monitor-session");
    row.dataset.state = stageFor(job, item);
    const heading = node("div", "monitor-session-heading");
    const title = node("strong", "", [item.ticketId, item.task].filter(Boolean).join(" · "));
    heading.append(title, node("span", "monitor-badge", stageLabel(row.dataset.state, job)));
    const project = node("p", "monitor-project", [item.title, item.planVersion ? `计划 v${item.planVersion}` : "", host].filter(Boolean).join(" · "));
    row.append(heading, project);
    if (job?.dependsOn.length) row.append(node("p", "monitor-meta", `依赖 ${job.dependsOn.join("、")}`));
    if (item.model || item.threadId || item.accountRef || item.accountAssignment) {
      const thread = item.threadId ? `会话 …${item.threadId.slice(-8)}` : "";
      const meta = node("p", "monitor-meta", [accountLabel(item), item.model, thread].filter(Boolean).join(" · "));
      if (item.threadId) meta.title = item.threadId;
      row.append(meta);
    }
    if (item.accountAssignment) row.append(node("p", "monitor-meta", assignmentDetail(item.accountAssignment)));
    const steps = [["发起", item.startedAt ?? job?.startedAt], ["Agent 接入", item.connectedAt],
      [item.threadId ? "会话结束" : "工单结束", item.finishedAt], ["工单结束", item.threadId ? job?.finishedAt : undefined]]
      .filter(([, at]) => at !== undefined);
    if (steps.length) {
      const timeline = node("ol", "monitor-timeline");
      for (const [label, at] of steps) {
        const step = node("li", "", label);
        const stamp = node("time", "", clock.format(at));
        stamp.dateTime = new Date(at).toISOString();
        step.append(stamp);
        timeline.append(step);
      }
      row.append(timeline);
    }
    if (item.flowId) {
      const button = node("button", "monitor-open-flow", "打开需求对话");
      button.type = "button";
      button.dataset.track = "select-flow";
      button.dataset.subject = item.flowId;
      button.addEventListener("click", () => {
        detail.close();
        onSelectFlow(item.flowId);
      });
      row.append(button);
    }
    return row;
  }

  function openDetail(target) {
    selection = target;
    renderedDetail = undefined;
    detailHistory.open = false;
    renderDetail();
    detail.showModal();
  }

  function remoteRow(job) {
    const row = node("li", "monitor-session");
    row.dataset.state = job.status;
    row.append(node("strong", "", `${job.deviceName} · ${remoteJobStatus(job)}`),
      node("p", "monitor-meta", `工单 ${job.id}`),
      node("p", "monitor-meta", `提交 ${job.revision.slice(0, 8)} · ${remoteProgress(job)}`));
    for (const [index, file] of job.files.entries()) {
      const receipt = job.receipts[index];
      const result = receipt ? `${receipt.sha256 === file.sha256 && receipt.bytes === file.bytes ? "摘要一致" : "摘要不一致"} · ${receipt.headings} 个标题` : "待回传";
      row.append(node("p", "monitor-meta", `${file.path} · ${result}`));
    }
    return row;
  }

  function renderDetail() {
    if (!selection || !snapshot) return;
    const { rows, history, jobs, bySession, remoteJobs, codeAttempts } = snapshot;
    const key = selection.id;
    const forHost = item => item.hostId === key;
    const forAgent = item => item.session.id === key;
    const forJob = item => jobKey(item.session) === key;
    const filtered = selection.kind === "调度器" ? rows
      : rows.filter(selection.kind === "设备" ? forHost : selection.kind === "Agent" ? forAgent : forJob);
    const finished = selection.kind === "调度器" ? history
      : history.filter(selection.kind === "设备" ? forHost : selection.kind === "Agent" ? forAgent : forJob);
    const selectedJob = selection.kind === "工单" ? jobs.get(key)
      : selection.kind === "Agent" ? jobs.get(jobKey((filtered[0] ?? finished[0])?.session ?? {})) : undefined;
    const additional = selection.kind === "调度器" ? [...jobs.values()].filter(job => !bySession.has(jobKey(job)))
      : selectedJob && !filtered.length && !finished.length ? [selectedJob] : [];
    const handoffs = remoteJobs.filter(job => selection.kind === "调度器"
      || (selection.kind === "设备" && job.deviceId === key) || (selection.kind === "工单" && job.id === key));
    const deliveries = codeAttempts.filter(item => selection.kind === "调度器"
      || (selection.kind === "设备" && item.device === key) || (selection.kind === "工单" && item.id === key));
    const state = JSON.stringify([selection, filtered, finished, additional, selectedJob, handoffs, deliveries,
      [...filtered, ...finished].map(item => jobs.get(jobKey(item.session)))]);
    if (state === renderedDetail) return;
    renderedDetail = state;
    detailTitle.textContent = selection.title;
    detailKind.textContent = selection.kind;
    detailMeta.textContent = selectedJob?.title ?? (selection.kind === "设备" && !handoffs.length ? `${filtered.length} 条活动会话` : "");
    detailMeta.hidden = !detailMeta.textContent;
    const primary = [...filtered, ...(selection.kind === "Agent" || selection.kind === "工单" ? finished : [])];
    active.replaceChildren(...primary.map(({ session, host }) => sessionRow(session, host, jobs.get(jobKey(session)))),
      ...additional.map(job => sessionRow(job, undefined, job)), ...handoffs.map(remoteRow),
      ...deliveries.map(item => {
        const row = node("li", "monitor-session");
        row.dataset.state = codeActive.has(item.state) ? "running" : item.state === "tested" ? "completed" : "failed";
        const result = item.receipt?.failureReason === "receipt-too-large" ? "本机检查通过 · 回执过大" : codeStages[item.state];
        row.append(node("strong", "", `GitHub #${item.issue} · ${result}`),
          node("p", "monitor-meta", `${item.name} · 分配时 ${item.slots} 个执行位，已有 ${item.assignedLoad} 个修改文件的工作量`),
          node("p", "monitor-meta", `计划 v${item.plan.version} · 提交 ${item.revision.slice(0, 8)} · 上下文 ${item.digest.slice(0, 8)}`));
        if (item.receipt?.thread) row.append(node("p", "monitor-meta", `Codex 会话 …${item.receipt.thread.slice(-8)}`));
        const timing = item.state === "tested" ? item.receipt?.codexTiming : undefined;
        if (timing) {
          const meta = node("p", "monitor-meta", "Codex 会话时间（设备回执）");
          for (const [label, at] of [["开始", timing.startedAt], ["结束", timing.finishedAt]]) {
            const date = new Date(at);
            const stamp = node("time", "", codeSessionClock.format(date));
            stamp.dateTime = date.toISOString();
            meta.append(` · ${label} `, stamp);
          }
          row.append(meta);
        }
        if (item.patchDiagnosticSummary) row.append(node("p", "monitor-meta", item.patchDiagnosticSummary));
        return row;
      }));
    if (!active.children.length) active.append(node("li", "monitor-empty", "目前没有活动会话或待处理工单。"));
    recent.replaceChildren(...finished.map(({ session, host }) => sessionRow(session, host, jobs.get(jobKey(session)))));
    detailHistory.hidden = !finished.length || primary.includes(finished[0]);
  }

  document.querySelector("#close-monitor-node").addEventListener("click", () => detail.close());
  detail.addEventListener("close", () => {
    if (detail.open) return;
    const key = selection && { 调度器: "hub", 设备: "device", Agent: "agent", 工单: "job" }[selection.kind];
    onClose(selection && `${key}/${selection.id}`);
    selection = undefined;
  });
  return {
    open: openDetail,
    update(nextSnapshot) {
      snapshot = nextSnapshot;
      if (detail.open) renderDetail();
    },
    close() {
      if (detail.open) detail.close();
    },
    clear() {
      snapshot = renderedDetail = selection = undefined;
      if (detail.open) detail.close();
      active.replaceChildren();
      recent.replaceChildren();
      detailTitle.textContent = "";
      detailKind.textContent = "";
      detailMeta.textContent = "";
    },
  };
}
