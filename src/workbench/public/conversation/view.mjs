import { summarizeDeliveryReviews } from "../issue/reviews.mjs";
import { currentWork, progressOverview, workDetails } from "./progress.mjs";

function readyMessage(flow) {
  if (flow.planning?.route === "research-only") return "调研已完成。";
  if (flow.planning?.formalDelivery && !flow.selectionPlanProblem) return "交付依据已就绪，尚未取得选单结果。";
  if (!flow.selectionPlanProblem) return "项目文档已就绪。";
  const reason = flow.selectionPlanProblem === "missing" ? "当前提交缺少项目计划，请核对配置路径并提交文件。"
    : flow.selectionPlanProblem === "too-long" ? "项目计划超过读取上限，请精简到 16,000 个 UTF-16 码元以内并提交。"
      : "无法读取项目计划，请检查仓库访问权限和计划文件，确保是非空的 UTF-8 文本。";
  return `规划已完成，尚未开始 GitHub 选单。${reason}修复后请按最新提交重新发起需求，核对选单后再授权。`;
}

export function workflowAction(flow, proposal) {
  if (flow?.canReplan) return { path: "replan", label: "按当前版本重新规划" };
  if (proposal?.status === "uncertain" && proposal.approved) {
    return { path: "github-publication/resume", label: proposal.createsIssues ? "核对建单并继续派发" : "核对认领并继续派发" };
  }
  if (["uncertain", "blocked"].includes(proposal?.status) && !proposal.approved) {
    return { path: "github-selection/retry", label: "重新准备并校验工单" };
  }
  if (flow?.status === "interrupted") return { path: "resume", label: "继续规划" };
}

export function createConversationView(node, actionButton, post, github, promptBox, resumeWorkflow, openArchive,
  renderQualityDetails, renderDeliveryReviews, openDecision) {
  const goal = document.querySelector("#goal-progress");
  const welcome = document.querySelector("#welcome");
  const conversation = document.querySelector("#conversation");
  const conversationMessage = document.querySelector("#conversation-message");
  const conversationStatus = document.querySelector("#conversation-status");
  const conversationIssues = document.querySelector("#conversation-issues");
  const conversationIssueList = document.querySelector("#conversation-issue-list");
  const conversationQuality = document.querySelector("#conversation-quality");
  const conversationDeliveryReviews = document.querySelector("#conversation-delivery-reviews");
  const deliverySummary = document.querySelector("#conversation-delivery-summary");
  const deliveryCounts = document.querySelector("#conversation-delivery-counts");
  const deliveryNext = document.querySelector("#conversation-delivery-next");
  const deliveryIssues = document.querySelector("#conversation-delivery-issues");
  const deliveryProofs = document.querySelector("#conversation-delivery-proofs");
  const interruptedDecisions = document.querySelector("#interrupted-decisions");
  const interruptedDecisionList = document.querySelector("#interrupted-decision-list");
  const projectContext = document.querySelector("#project-context");
  const projectSources = document.querySelector("#project-sources");

  function renderConversation(flow, pending, { issuePlans, deliveryReviews, requests, live, member, denied }) {
    welcome.hidden = !!flow;
    conversation.hidden = !flow;
    promptBox.placeholder = flow ? "发起另一项需求…" : "描述你的需求…";
    const proposal = flow && issuePlans.find(item => item.flowId === flow.id);
    renderQualityDetails(conversationQuality, node, flow?.status === "ready" ? proposal?.quality : undefined,
      proposal?.batchAcceptance, proposal?.sourceFindings);
    const rows = currentWork(proposal);
    const pulls = new Map(rows.map(row => [row.number, row.pull]));
    const receipts = deliveryReviews.find(entry => entry.flowId === flow?.id)?.reviews ?? [];
    const reviews = proposal?.progress ? receipts.filter(entry => {
      const pull = pulls.get(entry.number);
      return pull?.head && pull.head === entry.head && pull.number === entry.pull;
    }) : receipts;
    renderGoal(denied ? undefined : flow, proposal, pending, reviews, requests, member, rows);
    // 新建工单可能已部分发布，整批复核在派发完成后才有完整的工单范围。
    const issues = flow?.project?.github?.repo && (proposal?.createsIssues || proposal?.status === "submitted")
      ? proposal.issues ?? [] : [];
    renderDeliverySummary(flow, proposal?.status === "submitted" ? [...new Set(issues)] : [], reviews);
    renderDeliveryReviews(conversationDeliveryReviews, node, flow?.id, reviews, (issue, target) =>
      post(`/api/github/issues/${issue}/accept-repairs`, target));
    renderPublishedIssues(flow, issues);
    const existingProgress = conversation.querySelector("#planning-progress");
    if (!flow) {
      conversationStatus.textContent = "";
      conversationMessage.textContent = "";
      for (const panel of [interruptedDecisions, projectContext]) {
        delete panel.dataset.key;
        panel.hidden = true;
      }
      interruptedDecisionList.replaceChildren();
      projectSources.replaceChildren();
      if (existingProgress) {
        delete existingProgress.dataset.key;
        existingProgress.replaceChildren();
        existingProgress.hidden = true;
      }
      return;
    }
    const action = workflowAction(flow, proposal);
    resumeWorkflow.hidden = denied || !live || member?.id === "reviewer" || !action;
    if (action) resumeWorkflow.textContent = action.label;
    resumeWorkflow.dataset.subject = flow.id;
    renderInterruptedDecisions(flow, requests);
    if (conversationMessage.textContent !== flow.prompt) conversationMessage.textContent = flow.prompt;
    const waiting = pending.filter(request => request.flowId === flow.id).length;
    const claimed = flow.status === "running" && flow.planningStarted === false;
    const deliveryStatus = { selecting: "正在准备 GitHub 工单…",
      reviewing: "正在复核交付依据和 GitHub 工单…",
      blocked: "GitHub 工单未通过质量校验。",
      pending: proposal?.createsIssues ? "新工单已复核。请在「待决策」核对建单和派发范围。" : "已选好 GitHub 工单。请在「待决策」确认授权范围。",
      authorizing: proposal?.createsIssues ? "授权已记录，正在创建并认领 GitHub Issue…" : "授权已记录，正在认领 GitHub 工单…",
      submitted: rows.length ? "本轮工单进展" : "已派发到 GitHub 工单，可查看会话、依赖和 PR 进度。",
      declined: "本轮 GitHub 工单未授权执行。",
      empty: "这轮计划暂无符合条件的未认领 GitHub 工单。",
      uncertain: proposal?.approved
        ? (proposal.error ? "" : "本批次的派发结果待核对，可沿用原授权继续派发。")
        : "GitHub 工单状态待核对，请重新准备并校验工单。",
    };
    const readyNote = readyMessage(flow);
    const note = flow.status === "ready" ? [deliveryStatus[proposal?.status] ?? readyNote, proposal?.error, proposal?.sourceError].filter(Boolean).join(" ")
      : flow.status === "interrupted" ? "规划已中断，已完成的项目文档已保留。"
        : flow.status === "failed" ? "规划失败，请核对活动记录和已保存的产物。"
          : flow.status === "queued" ? "委托已受理，等待执行位。"
          : waiting ? "有问题需要你决定。" : claimed ? "规划任务已领取，等待确认开工。" : "正在推进你的需求…";
    const overview = progressOverview(flow, proposal, rows, waiting);
    const scope = flow.mode === "discussion" ? "只讨论 · " : "";
    const status = denied ? "授权待核对，等待重新读取。" : scope + [note, overview].filter(Boolean).join("\n");
    conversationStatus.dataset.summary = String(!!overview && !denied);
    if (conversationStatus.textContent !== status) conversationStatus.textContent = status;

    const progress = existingProgress ?? node("details", "project-context");
    if (!existingProgress) {
      progress.id = "planning-progress";
      progress.open = true;
      conversationStatus.after(progress);
    }
    const path = flow.planning;
    const history = flow.planningHistory ?? [];
    const initialResearch = !path && !flow.outputs.length && flow.status !== "ready";
    progress.hidden = !path && !history.length && !initialResearch;
    const progressKey = JSON.stringify([flow.id, path?.researchVersion, path?.completed, flow.status, claimed, waiting, history.length, member?.login, member?.id]);
    if (progress.dataset.key !== progressKey) {
      progress.dataset.key = progressKey;
      const names = {
        research: "调研", requirements: "需求澄清", technology: "技术选型", documents: "PRD 与开发计划",
        drafts: "建议工单草稿", "requirements-technology": "需求澄清与技术选型",
        "technology-documents": "技术选型、PRD 与开发计划",
        "integrated-drafts": "需求说明、技术选型、PRD、开发计划与建议工单",
        "integrated-documents": "需求说明、技术选型、PRD 与开发计划",
      };
      const renderRound = (round, active) => {
        const list = node("ol");
        for (const [index, step] of round.steps.entries()) {
          const state = index < round.completed ? "已完成" : !active || index > round.completed ? "未开始"
            : waiting ? "待决策" : claimed ? "等待开工" : flow.status === "running" ? "进行中"
              : flow.status === "interrupted" ? "已中断" : flow.status === "failed" ? "失败" : "排队中";
          list.append(node("li", "", `${names[step]} · ${state}`));
        }
        return [node("p", "", `调研 v${round.researchVersion} · ${round.reason}`), list,
          ...(round.formalDelivery && active && round.completed < round.steps.length
            ? [node("p", "muted", "确认交付依据后直接准备工单。")] : [])];
      };
      const summary = path ? `规划进度 · ${path.completed}/${path.steps.length}` : "规划进度";
      progress.replaceChildren(node("summary", "", summary),
        ...(path ? renderRound(path, true) : initialResearch ? [node("p", "", `调研 · ${flow.status === "queued" ? "排队中"
          : flow.status === "interrupted" ? "已中断" : flow.status === "failed" ? "失败" : waiting ? "待决策" : claimed ? "等待开工" : "进行中"}`)] : []));
      for (const previous of history) {
        const archived = node("details");
        archived.append(node("summary", "", `历史规划 · 调研 v${previous.researchVersion}`), ...renderRound(previous, false));
        progress.append(archived);
      }
    }
    renderProjectSources(flow);
    openArchive.hidden = !flow.outputs.some(output => output.artifacts.length) && !flow.planHistory?.length;
    openArchive.dataset.subject = flow.id;
  }

  function preparationText(flow, member) {
    const actor = member?.login ?? member?.id ?? "personal";
    if (!flow?.requestedBy || flow.requestedBy !== actor || !flow.project?.github?.repo
      || (member && (member.id !== "implementer" || actor === "personal"))) return "";
    const usage = flow.preparationUsage;
    if (!usage) return "准备阶段共享用量未知";
    const valid = value => Number.isSafeInteger(value) && value >= 0;
    const { recorded, missing, running, saving, totalTokens, cachedInputTokens } = usage;
    const known = [recorded, missing, running, saving].every(valid);
    const number = value => recorded !== 0 && valid(value) ? `${value.toLocaleString("zh-CN")} Token` : "未知";
    const gaps = [
      valid(missing) && missing > 0 && `缺少用量 ${missing} 次`,
      valid(running) && running > 0 && `运行中 ${running} 次`,
      valid(saving) && saving > 0 && `待保存 ${saving} 次`,
    ].filter(Boolean);
    const status = [];
    if (gaps.length) {
      status.push(valid(recorded) && recorded > 0 ? "仅统计已收到的部分" : "回执不全", ...gaps);
    }
    if (!known) status.push("回执完整性未知");
    else if (!recorded && !gaps.length) status.push("暂无回执，用量未知");
    else if (!recorded) status.push("用量未知");
    else if (!valid(totalTokens) || !valid(cachedInputTokens)) status.push("回执完整性未知");
    else if (!gaps.length) status.push(`回执完整，共 ${recorded} 次`);
    return ["准备阶段共享用量", `总计 ${number(totalTokens)}`, `其中缓存输入 ${number(cachedInputTokens)}`,
      status.join("，")].join(" · ");
  }

  function renderGoal(flow, proposal, pending, reviews, requests, member, rows) {
    const cards = flow ? pending.filter(card => card.flowId === flow.id) : [];
    const summary = summarizeDeliveryReviews(flow?.project?.github?.repo, rows.map(row => row.number), reviews);
    const byNumber = new Map(summary.rows.map(row => [row.number, row]));
    const lines = rows.map(row => workDetails(row, byNumber.get(row.number)));
    const results = flow ? requests.filter(card => card.flowId === flow.id && ["submitted", "acknowledged", "closed"].includes(card.status))
      .map(card => [`${card.session} · ${card.id.slice(0, 8)} · ${card.timeline.at(-1)?.label ?? "答复记录待核对"}`,
        ...card.questions.map(question => `${question.prompt} — ${card.answers?.[question.id] || "未记录答复"}`)].join("\n")) : [];
    if (proposal?.decisionId) results.push(`计划 v${proposal.version} · 授权卡 ${proposal.decisionId.slice(0, 8)} · ${proposal.approved ? "已授权" : "未授权"}`);
    const acceptance = rows.length ? [`需求 v${proposal.requirementsVersion ?? "未知"} · 计划 v${proposal.version ?? "未知"}`,
      proposal.goalReceipt ? "整体验收完成 · 回执 " + proposal.goalReceipt : "待整体验收 · 缺少当前版本的有效整体验收回执",
      proposal.criteria?.join("、")].filter(Boolean).join(" · ") : "";
    const usage = preparationText(flow, member);
    const key = JSON.stringify([flow?.id, flow?.project?.github?.repo, member?.id, member?.login,
      cards.map(card => [card.id, card.title, card.questions?.[0]?.title]), lines, results, acceptance, usage]);
    if (key === goal.dataset.key) return;
    goal.dataset.key = key;
    goal.hidden = !usage && !cards.length && !lines.length && !results.length;
    const history = node("details", "history");
    history.open = goal.dataset.flow === flow?.id && !!goal.querySelector("details")?.open;
    goal.dataset.flow = flow?.id ?? "";
    history.append(node("summary", "", `决策记录 · ${results.length}`), ...results.map(text => node("p", "muted", text)));
    goal.replaceChildren(
      ...cards.map(card => actionButton(`待你决定 · ${card.questions?.[0]?.title || card.title}`, "button-primary",
        () => openDecision(flow.id, card.id))),
      ...lines.map(text => node("p", "goal-issue", text)),
      ...(acceptance ? [node("p", "muted", acceptance)] : []),
      ...(results.length ? [history] : []),
      ...(usage ? [node("p", "muted", usage)] : []),
    );
  }

  function renderPublishedIssues(flow, issues) {
    const flowId = flow?.id ?? "";
    const repo = flow?.project?.github?.repo;
    conversationIssues.hidden = !issues.length;
    const canViewIssues = !!issues.length && github.available;
    const key = JSON.stringify([flowId, repo, issues, canViewIssues]);
    if (conversationIssues.dataset.key === key) return;
    conversationIssues.dataset.key = key;
    if (!issues.length || conversationIssues.dataset.flow !== flowId) conversationIssues.open = false;
    conversationIssues.dataset.flow = flowId;
    conversationIssueList.replaceChildren(...issues.map(number => {
      const link = node("a", "", `#${number}`);
      link.href = `https://github.com/${repo}/issues/${number}`;
      link.target = "_blank";
      link.rel = "noreferrer";
      const item = node("li");
      item.append(link);
      return item;
    }));
    if (canViewIssues) {
      const action = node("li");
      action.append(actionButton("查看工作台工单", "", () => {
        if (conversationIssues.dataset.key === key && github.available) github.showIssues(repo, issues);
      }));
      conversationIssueList.append(action);
    }
  }

  function renderDeliverySummary(flow, issues, reviews) {
    const repo = flow?.project?.github?.repo;
    const batch = issues.length ? JSON.stringify([flow.id, repo, issues]) : "";
    deliverySummary.hidden = !batch;
    if (deliverySummary.dataset.batch !== batch) deliverySummary.open = false;
    deliverySummary.dataset.batch = batch;

    const { counts, next, proofText, labels } = summarizeDeliveryReviews(repo, issues, reviews);
    const key = JSON.stringify([batch, counts, next, proofText, labels]);
    if (deliverySummary.dataset.key === key) return;
    deliverySummary.dataset.key = key;
    deliveryCounts.textContent = counts;
    deliveryNext.textContent = next;
    deliveryIssues.replaceChildren(...labels.map(label => node("li", "", label)));
    deliveryProofs.hidden = !proofText;
    deliveryProofs.textContent = proofText;
  }

  function renderInterruptedDecisions(flow, requests) {
    const cards = requests.filter(card => card.flowId === flow.id && ["expired", "uncertain"].includes(card.status));
    interruptedDecisions.hidden = cards.length === 0;
    const key = JSON.stringify([flow.id, cards.map(card => [card.id, card.status, card.terminalSavePending])]);
    if (interruptedDecisions.dataset.key === key) return;
    if (interruptedDecisions.dataset.flow !== flow.id) interruptedDecisions.open = false;
    interruptedDecisions.dataset.key = key;
    interruptedDecisions.dataset.flow = flow.id;
    interruptedDecisionList.replaceChildren(...cards.map(card => {
      const item = node("li");
      const status = card.terminalSavePending ? "终态尚未保存 · 待核对"
        : card.status === "expired" ? "原会话提问已失效" : "答复回执待核对";
      item.append(node("strong", "", status),
        node("p", "archive-text", card.questions.map(question => [question.prompt, card.answers?.[question.id]].filter(Boolean).join(" — ")).join("\n")));
      return item;
    }));
  }

  function appendProjectLink(url, label) {
    const link = node("a", "", label);
    link.href = url;
    link.target = "_blank";
    link.rel = "noreferrer";
    const item = node("li");
    item.append(link);
    projectSources.append(item);
  }

  function renderProjectSources(flow) {
    const project = flow.project;
    projectContext.hidden = !project;
    const key = JSON.stringify([flow.id, project?.repository?.revision, project?.plan, project?.github,
      project?.relatedIssues, project?.relatedPullRequests, project?.relatedIssueOmissions, project?.planningSources]);
    if (projectContext.dataset.key === key) return;
    projectContext.dataset.key = key;
    projectContext.dataset.flow = flow.id;
    projectContext.open = false;
    if (!project) return projectSources.replaceChildren();
    const { repository, plan, github } = project;
    projectSources.replaceChildren(
      node("li", "", repository ? `仓库提交 ${repository.revision.slice(0, 8)}` : "仓库提交未能读取"),
      node("li", "", plan.status === "read" ? `计划 ${plan.path}` : plan.status === "unavailable" ? "计划未能读取" : "未配置项目计划"),
      node("li", "", github.status === "read" ? `GitHub · 最近 ${github.pullRequests?.length ?? 0} 条 PR`
        : github.status === "unavailable" ? "GitHub PR 未能读取" : "未配置 GitHub 仓库"),
    );
    const pullStates = { OPEN: "开放", MERGED: "已合并", CLOSED: "已关闭" };
    for (const pr of github.pullRequests ?? []) {
      appendProjectLink(pr.url, `#${pr.number} ${pr.title} · ${pullStates[pr.state]}`);
    }
    for (const issue of project.relatedIssues ?? []) {
      const summary = issue.status === "read" ? `${issue.source.title} · ${issue.state === "CLOSED" ? "已关闭" : issue.assigned ? "已分配" : "开放"} · ${issue.source.revision.slice(0, 8)}`
        : "正文未能读取";
      const label = issue.status === "read" ? "关联 Issue" : "关联条目";
      appendProjectLink(issue.url, `${label} #${issue.number} · ${summary}`);
    }
    for (const pr of project.relatedPullRequests ?? []) {
      const revision = (pr.mergeCommit ?? pr.head).slice(0, 8);
      appendProjectLink(pr.url, `关联 PR #${pr.number} · ${pr.title} · ${pullStates[pr.state]} · ${revision}`);
    }
    if (project.relatedIssueOmissions) {
      const { count, examples } = project.relatedIssueOmissions;
      projectSources.append(node("li", "", `${count} 条关联条目超出本轮资料范围，包括 ${examples.map(id => `#${id}`).join("、")}`));
    }
    for (const entry of project.planningSources?.files ?? []) {
      const status = entry.status === "read" ? `已读 · ${entry.sha256.slice(0, 8)}` : "未读 · 文件限制或读取失败";
      projectSources.append(node("li", "", `固定源码 ${entry.path} · ${status}`));
    }
    if (project.planningSources?.omitted) {
      projectSources.append(node("li", "", `${project.planningSources.omitted} 个源码引用超出本轮文件数量上限`));
    }
  }

  return { render: renderConversation };
}
