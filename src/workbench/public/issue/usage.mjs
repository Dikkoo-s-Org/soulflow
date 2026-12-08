const stages = {
  planning: "对话规划", selection: "GitHub 选单", drafting: "拆单与修订", "source-review": "派发前源码复核",
  "batch-review": "派发前批次复核", "handoff-review": "上游源码交接复核", verification: "工单核验",
  development: "开发", "patch-retry": "开发重试", "review-fix": "PR 续修",
  "implementation-review": "代码质量复核", "requirements-review": "需求验收复核",
};
const outcomes = { failed: "失败", interrupted: "已中断", "needs-reconciliation": "待核对" };
const number = new Intl.NumberFormat("zh-CN");
const format = value => number.format(value);

function renderUsageGroup(node, label, group) {
  const section = node("section");
  section.append(node("h4", "", group.recorded ? `${label} · ${format(group.totals.totalTokens)} tokens` : label));
  if (group.recorded) {
    const { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens } = group.totals;
    section.append(node("p", "", `输入 ${format(inputTokens)}（含缓存 ${format(cachedInputTokens)}） · 输出 ${format(outputTokens)}（含推理 ${format(reasoningOutputTokens)}）`));
  }
  if (!group.attempts.length) {
    section.append(node("p", "", "暂无可追溯的用量记录。"));
    return section;
  }
  section.append(node("p", "", `已收 ${group.recorded} 轮 · 缺回执 ${group.missing} 轮 · 运行中 ${group.running} 轮${group.saving ? ` · 待保存 ${group.saving} 轮` : ""}`));
  const attempts = node("ul");
  for (const { stage, origin, status, outcome, usage } of group.attempts) {
    const amount = usage ? `${format(usage.totalTokens)} tokens` : ({ running: "运行中", saving: "待保存", missing: "缺回执" })[status];
    const suffix = outcomes[outcome] ? ` · ${outcomes[outcome]}` : "";
    attempts.append(node("li", "", `${stages[stage] ?? stage} · ${origin === "device" ? "代码设备" : "主机"} · ${amount}${suffix}`));
  }
  section.append(attempts);
  return section;
}

export function renderIssueUsage(node, issue, open) {
  const { direct, shared } = issue.tokenUsage;
  const details = node("details", "github-meta");
  details.dataset.issueUsage = String(issue.number);
  details.open = open;
  details.append(node("summary", "", direct.recorded ? `Token 回执 · 本单 ${format(direct.totals.totalTokens)} tokens` : "Token 回执"));
  details.append(renderUsageGroup(node, "本单用量", direct));
  if (shared) {
    details.append(renderUsageGroup(node, "对话共享用量", shared));
    details.append(node("p", "", "同一对话的工单共享此用量，统计多张工单时按对话计一次。"));
  }
  return details;
}
