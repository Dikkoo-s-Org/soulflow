import { matchesCurrentReview } from "./issue/reviews.mjs";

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
    const current = entry.reviews.find(review => !entry.reviewFailed && matchesCurrentReview(entry, review));
    const progress = entry.running ? "正在复核" : entry.reviewFailed ? "复核失败" : entry.unavailable ? "证据暂不可用" : "";
    const state = [progress, current && reviewStates[current.status]].filter(Boolean).join(" · ") || "等待复核";
    details.append(node("p", "", `Issue #${entry.number} · PR #${entry.pull} · ${entry.head.slice(0, 8)} · ${state}`));
    if (current) renderCurrentReview(details, node, current);
    else details.append(node("p", "", "暂无与当前工单、PR 和提交匹配的复核结论。"));
    if (entry.issueUrl) {
      const link = node("a", "", `查看原工单 #${entry.number}`);
      link.href = entry.issueUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      details.append(link);
    }
    if (entry.reviewFailed) details.append(node("p", "archive-text", "本轮复核失败，已保留历史记录。历史结论不能作为本轮证明。"));
    if (entry.verificationInactive) details.append(node("p", "archive-text", "受控证明已失效或版本不匹配，请维护者核对材料、提交及有效期。"));
    details.append(reviewEvidence(node, current, entry));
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
      const when = review === current ? "当前" : review.verificationExpired ? "历史 · 证明已过期" : "历史 · 本轮无效";
      row.append(node("summary", "", `${when} · ${review.key.head.slice(0, 8)} · 计划 v${review.key.plan.version} · ${reviewStates[review.status]}`));
      if (review !== current) row.append(reviewEvidence(node, review));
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

const commandLabels = { install: "npm ci --ignore-scripts", focused: "node --test", hardcoding: "npm run check:hardcoding",
  check: "npm run check", jest: "Jest 专项检查" };
const proofLabels = { pass: "通过", partial: "部分完成", fail: "失败" };
const testSourceLabels = { device: "设备执行", local: "本机检查", "review-fix": "续修检查", recheck: "隔离补验" };

function reviewEvidence(node, review, entry) {
  const section = node("div", "archive-text");
  const key = review?.key;
  const summary = review?.evidenceSummary;
  const proof = key?.verification;
  const lines = [];
  const line = text => {
    section.append(node("p", "archive-text", text));
    lines.push(text);
  };
  const number = entry?.number ?? key.issue;
  const pull = entry?.pull ?? key.pull;
  const version = entry?.planVersion ?? key?.plan.version;
  line(`Issue #${number} · PR #${pull} · ${version === undefined ? "计划版本待核对" : `计划 v${version}`}`);
  line(`业务提交 ${entry?.head ?? key.head}`);
  if (entry?.issueUrl) lines.push(entry.issueUrl);
  if (proof) {
    line(`受控集成提交 ${proof.integration}`);
    const timestamp = value => Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : "待核对";
    line(`运行时间 ${timestamp(proof.observedAt)} · 有效期至 ${timestamp(proof.expiresAt)}`);
  }
  if (!review) {
    line(entry.reviewFailed ? "本轮复核失败，缺少当前版本的有效回执。" : "当前版本尚无可用复核依据。");
  } else if (!summary) {
    line("此回执未记录依据摘要，请核对原始复核记录。不能从引文序号或模型描述推断通过。");
  } else {
    const recheckLabels = { reused: "已复用当前提交检查结果", complete: "已完成当前提交隔离补验",
      failed: "隔离补验失败，等待维护者核对", interrupted: "补验中断，结果待核对", unavailable: "补验回执不可用",
      "not-authorized": "当前版本缺少有效补验许可" };
    if (Object.hasOwn(recheckLabels, review.recheck)) line(recheckLabels[review.recheck]);
    for (const [label, digest] of [["受审目标提交", review.reviewedBaseRevision], ["隔离补验摘要", review.recheckDigest]]) {
      if (!digest) continue;
      const version = node("p", "archive-text", `${label} ${digest.slice(0, 12)}`);
      version.title = digest;
      section.append(version);
      lines.push(`${label} ${digest}`);
    }
    for (const { criterion, items } of review.missing ?? []) line(`${criterion} · ${items.join(" · ")}`);
    line("通用命令仅说明检查过程，验收原文仅说明要求。");
    for (const command of summary.commands) {
      const label = Object.hasOwn(commandLabels, command.step) ? commandLabels[command.step] : "其他检查";
      line(`${label} · 退出码 ${Number.isInteger(command.exitCode) ? command.exitCode : "待核对"}`);
    }
    if (!summary.commands.length) line("未记录该提交的检查命令。");
    if (summary.skipped) line(`记录了 ${summary.skipped} 项跳过或待办，未计入通过。`);
    const issueBound = summary.testAttribution === "issue-and-criterion-id";
    if (issueBound) line(`专项用例按受检改动文件及测试名中的 [AC-1] [Issue #${number}] 等标注匹配。`);
    if (summary.unrelatedSkipped) line(`专项记录了 ${summary.unrelatedSkipped} 个明确归属其他验收项的跳过或待办用例。`);
    if (summary.unattributed) line(issueBound
      ? "未匹配受检改动文件、工单或验收编号的通过用例未计入。"
      : "部分用例无法按受检改动文件和验收编号匹配，未计入同编号通过用例数。");
    const list = node("ul");
    for (const item of summary.criteria) {
      const requirement = `${item.criterion} · 验收要求摘要 · ${item.description}`;
      const sources = (item.testSources ?? []).filter(source => Object.hasOwn(testSourceLabels, source))
        .map(source => testSourceLabels[source]);
      const tests = issueBound ? `标注本工单和该编号的通过用例 ${item.passedTests} 个${sources.length ? ` · 来源 ${sources.join("、")}` : ""}`
        : `同编号通过用例 ${item.passedTests} 个${item.passedTests ? " · 工单归属需核对" : ""}`;
      const outcome = proof && Object.hasOwn(proofLabels, item.outcome) ? item.outcome : undefined;
      const integration = outcome ? `受控集成结果 · ${proofLabels[outcome]}` : "缺少该项受控集成证明";
      const warning = item.uncertain ? "证明归属待核对" : outcome === "partial" || outcome === "fail"
        ? "需补齐或修复后重新核验" : "";
      const proofStatus = [integration, warning].filter(Boolean).join(" · ");
      const row = node("li", "archive-text", requirement);
      row.append(node("p", "archive-text", tests), node("p", "archive-text", proofStatus));
      list.append(row);
      lines.push(requirement, tests, proofStatus);
    }
    section.append(list);
    line("跳过、待办、未运行和范围外用例不能证明通过。归属不明的引文请核对原记录。");
    line("GitHub CI 通过仅表示分支检查通过，仍需核对各项验收的实际证据。");
  }
  if (entry) {
    if (entry.verificationInactive) line("受控证明已失效或版本不匹配。请核对有效期和材料摘要。");
    line("维护者请核对原工单、业务提交和验收编号，补充实际运行结果，通过既有受控清单更新证明并重新复核。集成结果仅对应所列集成提交，最终验收由获授权成员独立确认。");
    const label = node("label", "archive-text", "脱敏补证文字（可选取复制，不会发送或提交）");
    const text = node("textarea", "archive-text");
    text.readOnly = true;
    text.rows = 7;
    text.value = lines.join("\n");
    label.append(text);
    section.append(label);
  }
  return section;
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
