export const labels = {
  connecting: "连接中", running: "执行中", waiting: "等人回答", queued: "排队中",
  completed: "会话结束", failed: "失败", interrupted: "已中断", "needs-reconciliation": "回执待核对",
  ready: "产物就绪", blocked: "前置未通过", reviewing: "待验收", rejected: "产物未通过",
  invalid: "补丁已失效", preparing: "正在分配", finalizing: "正在整理产物", dependencies: "等待前置",
};
export const codeStages = {
  offered: "已派发", accepted: "设备已接收", started: "Codex 已开工", tested: "设备测试通过",
  declined: "设备拒绝", failed: "设备执行失败", interrupted: "已中断，待核对",
};
export const codeActive = new Set(["offered", "accepted", "started"]);
export const jobKey = item => item.ticketId ? `${item.batchId}/${item.ticketId}` : undefined;

export function stageFor(job, session) {
  if (session?.status === "interrupted" && session.finishedAt === undefined) return "interrupted";
  if (job?.status === "ready") {
    if (job.reviewing) return "reviewing";
    return job.review === "rejected" || job.review === "invalid" ? job.review : "ready";
  }
  if (job?.status === "queued") return job.waitingOn.length ? "dependencies" : "queued";
  if (job?.status === "failed" || job?.status === "blocked") return job.status;
  if (session?.status === "completed" && job?.status === "running") return "finalizing";
  return session?.status ?? "preparing";
}

export function stageLabel(state, job) {
  if (job?.blockedByBatch) return "批次拦截 · 未派发";
  if (state === "queued" || state === "dependencies") {
    switch (job?.waitingReason) {
      case "approval": return "待执行授权";
      case "dependencies": return labels.dependencies;
      case "queue": return labels.queued;
    }
  }
  return labels[state];
}
