const labels = { scope: "范围", evidence: "依据", verification: "验证" };

export function renderQualityDetails(details, node, quality, batchAcceptance = [], sourceFindings = []) {
  const sourceChecks = quality?.sourceChecks ?? sourceFindings;
  const hasEvidence = !!quality || sourceChecks.length > 0;
  const key = hasEvidence ? JSON.stringify([quality?.batchDigest, sourceChecks, batchAcceptance]) : "";
  details.hidden = !hasEvidence;
  if (details.dataset.batch === key) return;
  details.dataset.batch = key;
  details.open = false;
  details.replaceChildren();
  if (!hasEvidence) return;

  const checks = [...Object.entries(quality?.checks ?? {}).map(([dimension, check]) => [labels[dimension], check]),
    ...(quality?.breakdown ?? []).map(check => [`工单 ${check.ticket} · 拆分与排序`, check]),
    ...sourceChecks.map(check => [`工单 ${check.ticket} · 固定源码 ${check.revision.slice(0, 8)}`, check])];
  const blocked = checks.some(([, check]) => check.status === "block");
  const incomplete = !quality || quality.sourceChecks && quality.sourceChecks.length !== quality.breakdown?.length;
  const documents = node("ul");
  for (const { kind, id, version } of quality?.documents ?? []) {
    documents.append(node("li", "", `${kind} · v${version} · ${id}`));
  }
  const findings = node("ul");
  for (const [label, check] of checks) {
    const finding = node("li", "archive-text",
      `${label} · ${check.status === "block" ? "拦截" : "通过"} · ${check.summary}`);
    const quotes = node("ul");
    for (const { ref, quote } of check.evidence) {
      quotes.append(node("li", "", `${ref} · ${quote}`));
    }
    finding.append(quotes);
    findings.append(finding);
  }
  details.append(node("summary", "", `质量复核依据 · ${blocked ? "已拦截" : incomplete ? "证据不足" : "已通过"}`));
  if (quality) details.append(node("p", "", "绑定的产物版本"), documents);
  details.append(findings);
  if (batchAcceptance.length) {
    const pending = node("ul");
    for (const { criterion, owner, issue, procedure, expected } of batchAcceptance) {
      const location = owner === "batch" ? "整批验收" : `关联 Issue #${issue}`;
      pending.append(node("li", "archive-text", `${criterion} · ${location} · ${procedure} → ${expected}`));
    }
    details.append(node("p", "", "另行待验收（不建 Issue）"), pending);
  }
}

const reviewStates = { pass: "通过", block: "有阻塞", incomplete: "证据不完整" };
const repairStates = { queued: "已授权，等待续修", running: "正在续修", publishing: "正在核对续修发布",
  complete: "已更新原 PR", failed: "续修待核对", linked: "已关联修复工单" };

export function renderDeliveryReviews(details, node, flowId, entries, acceptRepairs) {
  details.hidden = !entries.length;
  const key = JSON.stringify([flowId, entries]);
  if (details.dataset.reviews === key) return;
  if (details.dataset.flow !== flowId) details.open = false;
  details.dataset.flow = flowId ?? "";
  details.dataset.reviews = key;
  details.replaceChildren();
  if (!entries.length) return;

  details.append(node("summary", "", "交付复核"));
  for (const entry of entries) {
    const current = entry.reviews.find(review => review.current === true
      && review.key.issue === entry.number && review.key.pull === entry.pull && review.key.head === entry.head);
    const progress = entry.running ? "正在复核" : entry.unavailable ? "证据暂不可用" : "";
    const state = [progress, current && reviewStates[current.status]].filter(Boolean).join(" · ") || "等待复核";
    details.append(node("p", "", `Issue #${entry.number} · PR #${entry.pull} · ${entry.head.slice(0, 8)} · ${state}`));
    if (current) renderCurrentReview(details, node, current);
    else details.append(node("p", "", "暂无与当前工单、PR 和提交匹配的复核结论。"));
    if (entry.acceptRepairs) {
      const button = node("button", "button", "确认交付验收");
      button.type = "button";
      button.addEventListener("click", async () => {
        if (!window.confirm(`确认已合并的 PR #${entry.pull} 通过验收？souflow 会关闭已解决的修复单。`)) return;
        button.disabled = true;
        try { await acceptRepairs(entry.number, entry.acceptRepairs); }
        finally { button.disabled = false; }
      });
      details.append(button);
    } else if (entry.acceptedRepairs !== undefined) {
      details.append(node("p", "", `已确认交付验收 · 已回读 ${entry.acceptedRepairs} 张修复单关闭`));
    }
    if (entry.repairUnavailable) details.append(node("p", "", entry.repairUnavailable));
    for (const repair of entry.repairs ?? []) {
      const label = node("p", "", `修复 ${repair.head.slice(0, 8)} · ${repairStates[repair.state]}`);
      if (repair.url && repair.issue) {
        const link = node("a", "", ` · Issue #${repair.issue}`);
        link.href = repair.url;
        link.target = "_blank";
        link.rel = "noopener";
        label.append(link);
      }
      details.append(label);
    }
    for (const review of [...entry.reviews].reverse()) {
      const row = node("details");
      const when = review === current ? "当前" : "历史";
      row.append(node("summary", "", `${when} · ${review.key.head.slice(0, 8)} · 计划 v${review.key.plan.version} · ${reviewStates[review.status]}`));
      row.append(reviewAxis(node, "代码与测试质量", review.implementation ? [["实现", review.implementation]] : []),
        reviewAxis(node, "需求与验收", (review.requirements?.criteria ?? []).map(check => [check.criterion, check])));
      details.append(row);
    }
  }
}

function renderCurrentReview(details, node, review) {
  const { implementation, requirements } = review;
  details.append(node("p", "archive-text", implementation
    ? `代码与测试质量 · ${reviewStates[implementation.status]} · ${implementation.summary}`
    : "代码与测试质量 · 缺少实现复核结论。"));

  const criteria = requirements?.criteria ?? [];
  if (!criteria.length) {
    details.append(node("p", "", "需求与验收 · 缺少需求复核结论。"));
    return;
  }
  const blocked = criteria.filter(check => check.status === "block");
  if (!blocked.length) {
    details.append(node("p", "", `需求与验收 · ${criteria.length} 项通过`));
    return;
  }
  const findings = node("ul");
  for (const { criterion, summary, evidence } of blocked) {
    // 引文未保留证据类型、关联验收项和验证结果，不能从引用编号推断验证归属。
    const onlyCriterion = evidence.length > 0 && evidence.every(({ ref }) => ref === `criterion:${criterion}`);
    const hint = onlyCriterion
      ? "仅有验收原文，请补充当前提交对应的实际验证证据。"
      : "请核对当前提交与该验收项的实际验证依据。若仅完成部分验证，请补齐剩余验证及证据。";
    findings.append(node("li", "archive-text", `${criterion} · 有阻塞 · ${summary} · ${hint}`));
  }
  details.append(node("p", "", `需求与验收 · ${blocked.length} 项有阻塞`), findings);
}

function reviewAxis(node, title, findings) {
  const section = node("details");
  section.append(node("summary", "", title));
  if (!findings.length) section.append(node("p", "", "未取得可核查的复核结论。"));
  for (const [label, finding] of findings) {
    section.append(node("p", "archive-text", `${label} · ${reviewStates[finding.status]} · ${finding.summary}`));
    const references = node("ul");
    for (const { ref, quote } of finding.evidence) references.append(node("li", "archive-text", `${ref} · ${quote}`));
    section.append(references);
  }
  return section;
}
