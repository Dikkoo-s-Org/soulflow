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

export function createConversationView(node, actionButton, post, github, promptBox, resumeWorkflow, openArchive, renderQualityDetails, renderDeliveryReviews) {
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

  function renderConversation(flow, pending, { issuePlans, deliveryReviews, requests, live, member }) {
    welcome.hidden = !!flow;
    conversation.hidden = !flow;
    promptBox.placeholder = flow ? "发起另一项需求…" : "描述你的需求…";
    const proposal = flow && issuePlans.find(item => item.flowId === flow.id);
    renderQualityDetails(conversationQuality, node, flow?.status === "ready" ? proposal?.quality : undefined,
      proposal?.batchAcceptance, proposal?.sourceFindings);
    const reviews = deliveryReviews.find(entry => entry.flowId === flow?.id)?.reviews ?? [];
    // 新建工单可能已部分发布，整批复核在派发完成后才有完整的工单范围。
    const issues = flow?.project?.github?.repo && (proposal?.createsIssues || proposal?.status === "submitted")
      ? proposal.issues ?? [] : [];
    renderDeliverySummary(flow, proposal?.status === "submitted" ? [...new Set(issues)] : [], reviews);
    renderDeliveryReviews(conversationDeliveryReviews, node, flow?.id, reviews, (issue, target) =>
      post(`/api/github/issues/${issue}/accept-repairs`, target));
    renderPublishedIssues(flow, issues);
    if (!flow) {
      conversationStatus.textContent = "";
      return;
    }
    const action = workflowAction(flow, proposal);
    resumeWorkflow.hidden = !live || member?.id === "reviewer" || !action;
    if (action) resumeWorkflow.textContent = action.label;
    resumeWorkflow.dataset.subject = flow.id;
    renderInterruptedDecisions(flow, requests);
    if (conversationMessage.textContent !== flow.prompt) conversationMessage.textContent = flow.prompt;
    const waiting = pending.some(request => request.flowId === flow.id);
    const deliveryStatus = { selecting: "正在根据开发计划准备工单…",
      reviewing: "正在复核项目文档和 GitHub 工单…",
      blocked: "GitHub 工单未通过质量校验。",
      pending: proposal?.createsIssues ? "新工单已复核。请在「待决策」核对建单和派发范围。" : "已选好 GitHub 工单。请在「待决策」确认授权范围。",
      authorizing: proposal?.createsIssues ? "授权已记录，正在创建并认领 GitHub Issue…" : "授权已记录，正在认领 GitHub 工单…",
      submitted: "已派发到 GitHub 工单，可查看会话、依赖和 PR 进度。",
      declined: "本轮 GitHub 工单未授权执行。",
      empty: "这轮计划暂无符合条件的未认领 GitHub 工单。",
      uncertain: proposal?.approved
        ? (proposal.error ? "" : "本批次的派发结果待核对，可沿用原授权继续派发。")
        : "GitHub 工单状态待核对，请重新准备并校验工单。",
    };
    const note = flow.status === "ready" ? [deliveryStatus[proposal?.status] ?? "项目文档已就绪。", proposal?.error, proposal?.sourceError].filter(Boolean).join(" ")
      : flow.status === "interrupted" ? "规划已中断，已完成的项目文档已保留。"
        : flow.status === "failed" ? "这项需求暂未完成。"
          : waiting ? "有一个问题需要你决定。" : "正在推进你的需求…";
    if (conversationStatus.textContent !== note) conversationStatus.textContent = note;
    renderProjectSources(flow);
    openArchive.hidden = !flow.outputs.some(output => output.artifacts.length) && !flow.planHistory?.length;
    openArchive.dataset.subject = flow.id;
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

    const byIssue = new Map(reviews.map(entry => [entry.number, entry]));
    const rows = issues.map(number => {
      const entry = byIssue.get(number);
      const matches = entry?.pull && entry.head && !entry.running && !entry.unavailable
        ? (entry.reviews ?? []).filter(({ current, key }) => current === true && key?.issue === number
          && key.repo === repo && key.pull === entry.pull && key.head === entry.head)
        : [];
      const matched = matches.length === 1 ? matches[0] : undefined;
      const proof = matched?.key.verification !== undefined;
      const implementation = matched?.implementation?.status;
      const criteria = matched?.requirements?.criteria;
      let requirements;
      if (criteria?.some(row => row.status === "block")) requirements = "block";
      else if (criteria?.length && criteria.every(row => row.status === "pass")) requirements = "pass";
      const blocked = matched?.status === "block" || implementation === "block" || requirements === "block";
      const passed = !proof && matched?.status === "pass" && implementation === "pass" && requirements === "pass";
      const status = blocked ? (proof ? "复核阻塞 · 附加证明待核对" : "复核阻塞")
        : passed ? "双项通过" : proof ? "附加证明待核对"
          : entry?.unavailable ? "复核回执不可用" : entry?.running ? "复核中" : "尚未复核";
      return { number, implementation: proof ? undefined : implementation, requirements: proof ? undefined : requirements,
        blocked, passed, status, proof };
    });
    const priority = row => row.blocked ? 0 : row.passed ? 2 : 1;
    rows.sort((left, right) => priority(left) - priority(right));
    const issueNumbers = items => items.map(row => `#${row.number}`).join("、");
    const blocked = rows.filter(row => row.blocked);
    const pending = rows.filter(row => !row.passed);
    const proofs = rows.filter(row => row.proof);
    const total = rows.length;
    const counts = total ? [
      "整批交付复核",
      `实现通过 ${rows.filter(row => row.implementation === "pass").length}/${total}`,
      `需求通过 ${rows.filter(row => row.requirements === "pass").length}/${total}`,
      `双项通过 ${rows.filter(row => row.passed).length}/${total}`,
    ].join(" · ") : "整批交付复核";
    const next = blocked.length ? `先处理 ${issueNumbers(blocked)} 的复核阻塞。`
      : pending.length ? `核对 ${issueNumbers(pending)} 的当前提交双项复核。`
        : total ? "全批双项复核通过，请核对验收记录。" : "";
    const proofText = proofs.length ? `附加证明 · ${issueNumbers(proofs)}` : "";
    const labels = rows.map(row => `#${row.number} · ${row.status}`);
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
        node("p", "archive-text", card.questions.map(question => question.prompt).join("\n")));
      return item;
    }));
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
    if (!project) return;
    const { repository, plan, github } = project;
    projectSources.replaceChildren(
      node("li", "", repository ? `仓库提交 ${repository.revision.slice(0, 8)}` : "仓库提交未能读取"),
      node("li", "", plan.status === "read" ? `计划 ${plan.path}` : plan.status === "unavailable" ? "计划未能读取" : "未配置项目计划"),
      node("li", "", github.status === "read" ? `GitHub · 最近 ${github.pullRequests?.length ?? 0} 条 PR`
        : github.status === "unavailable" ? "GitHub PR 未能读取" : "未配置 GitHub 仓库"),
    );
    for (const pr of github.pullRequests ?? []) {
      const link = node("a", "", `#${pr.number} ${pr.title} · ${{ OPEN: "开放", MERGED: "已合并", CLOSED: "已关闭" }[pr.state]}`);
      link.href = pr.url;
      link.target = "_blank";
      link.rel = "noreferrer";
      const item = node("li");
      item.append(link);
      projectSources.append(item);
    }
    for (const issue of project.relatedIssues ?? []) {
      const summary = issue.status === "read" ? `${issue.source.title} · ${issue.state === "CLOSED" ? "已关闭" : issue.assigned ? "已分配" : "开放"} · ${issue.source.revision.slice(0, 8)}`
        : "正文未能读取";
      const label = issue.status === "read" ? "关联 Issue" : "关联条目";
      const link = node("a", "", `${label} #${issue.number} · ${summary}`);
      link.href = issue.url;
      link.target = "_blank";
      link.rel = "noreferrer";
      const item = node("li");
      item.append(link);
      projectSources.append(item);
    }
    for (const pr of project.relatedPullRequests ?? []) {
      const label = { OPEN: "开放", MERGED: "已合并", CLOSED: "已关闭" }[pr.state];
      const link = node("a", "", `关联 PR #${pr.number} · ${pr.title} · ${label} · ${(pr.mergeCommit ?? pr.head).slice(0, 8)}`);
      link.href = pr.url;
      link.target = "_blank";
      link.rel = "noreferrer";
      const item = node("li");
      item.append(link);
      projectSources.append(item);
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
