// 按本批工单号对齐。旧快照缺项和互相矛盾的两条进展都不能计为完成。
export function currentWork(proposal) {
  if (proposal?.status !== "submitted") return [];
  const byIssue = new Map();
  for (const row of proposal.progress ?? []) {
    const previous = byIssue.get(row.number);
    if (!previous) byIssue.set(row.number, row);
    else if (JSON.stringify(previous) !== JSON.stringify(row)) {
      byIssue.set(row.number, { number: row.number, stage: "回执冲突，进展未知" });
    }
  }
  if (!byIssue.size) return [];
  const numbers = new Set(proposal.issues ?? byIssue.keys());
  return [...numbers].map(number => byIssue.get(number) ?? { number, stage: "进展未知" });
}

function workState(row) {
  if (row.repair === "failed") return "受阻";
  if (row.repair === "running" || row.repair === "publishing") return "进行中";
  switch (row.phase) {
    case "done": return "已完成";
    case "submitted": return row.pull?.state === "MERGED" ? "已完成" : row.pull ? "待合并" : "未知";
    case "waiting": case "waitingDevice": case "deviceOffered": return row.closed ? "已关闭" : "等待";
    case "claiming": return "未开始";
    case "failed": case "deliveryFailed": case "conflict": case "uncertain": return "受阻";
    case "checkingSources": case "developing": case "running": case "readyToPublish": case "publishing": return "进行中";
    default: return "未知";
  }
}

export function progressOverview(flow, proposal, rows, pending) {
  if (!flow?.project?.github?.repo || !flow.requestedBy) return "";
  const counts = new Map();
  for (const row of rows) {
    const state = workState(row);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const totals = [...counts].map(([label, count]) => label + " " + count).join(" · ");
  const decision = pending ? "待你决定 " + pending + " 项" : "暂无可答事项";
  const verification = proposal?.goalReceipt && rows.length ? "整体验收通过"
    : rows.length ? "待整体验收" : proposal?.status === "submitted" ? "工作进展和验证情况未知" : "交付结果未验证";
  const actors = new Set();
  for (const row of rows) {
    for (const item of row.participation?.takeovers ?? []) actors.add(item.kind === "manual" ? "人工" : "外部 Codex");
  }
  const attribution = actors.size ? ["接手登记", ...actors].join(" · ") : rows.length ? "完整实施来源未核实" : "";
  return [totals, decision, verification, attribution].filter(Boolean).join(" · ");
}

function participationText(row) {
  const info = row.participation;
  const notes = [];
  if (info?.executor === "device") notes.push("Souflow 调度设备执行");
  else if (info?.executor === "local") notes.push("Souflow 调度本机执行");
  else if (info?.executor === "review-fix") notes.push("Souflow 调度 Codex 续修");
  else if (row.session) notes.push("有执行会话记录");
  if (info?.retries) notes.push("重试 " + info.retries + " 次");
  if (info?.failures?.length) notes.push("历史失败 " + info.failures.length + " 次 · " + [...new Set(info.failures)].join("、"));
  for (const item of info?.takeovers ?? []) {
    const who = item.kind === "manual" ? "人工" : "外部 Codex";
    const outcome = { open: "结束待核对", failed: "失败", completed: "已结束", interrupted: "中断" }[item.outcome];
    const evidence = item.verified && item.head
      ? [!row.pull ? "登记提交" : row.pull.head === item.head ? "当前提交" : "历史提交",
        item.head.slice(0, 8), item.paths?.join("、")].filter(Boolean).join(" ")
      : "改动范围未核实";
    notes.push(who + " 接手登记 · " + outcome + " · " + evidence);
  }
  if (!info?.takeovers?.length && !info?.executor && row.phase !== "waiting") notes.push("实施来源未核实");
  return notes.join(" · ");
}

export function workDetails(row, review) {
  const { pull, participation } = row;
  const waiting = row.waiting?.length ? "前置 " + row.waiting.map(id => "#" + id).join("、") : "";
  const stage = ["#" + row.number, pull?.state === "MERGED" ? "已合并" : row.stage, waiting, row.reason, row.closed && !pull && "工单已关闭", row.next];
  const identity = [row.owner && row.owner !== "personal" && "认领人 " + row.owner, row.session && "会话 " + row.session, row.criteria?.join("、")];
  const pr = pull ? ["PR #" + pull.number, pull.head.slice(0, 8), "CI " + (pull.ci ?? "未知")] : [];
  const verdict = status => status === "pass" ? "通过" : status === "block" ? "未通过" : "未核实";
  const verification = !pull ? ["未取得当前版本的验证结果"] : [
    participation?.tests?.length ? participation.tests.map(run => [
      "同版" + run.scope + "测试通过 " + run.passed + " 项",
      run.skipped !== undefined && "跳过 " + run.skipped + " 项", run.todo && "待办 " + run.todo + " 项",
    ].filter(Boolean).join(" · ")).join("；") : "同版测试未核实",
    { complete: "独立隔离补验完成", interrupted: "独立隔离补验中断", failed: "独立隔离补验失败" }[review.recheck],
    review.implementation || review.requirements ? "工程" + verdict(review.implementation) + " · 需求" + verdict(review.requirements) : review.status,
    participation?.repairAccepted && "续修已签收",
  ];
  return [stage, [...identity, ...pr], verification, [participationText(row)]]
    .map(parts => parts.filter(Boolean).join(" · ")).filter(Boolean).join("\n");
}
