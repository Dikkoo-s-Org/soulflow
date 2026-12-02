import { createArchive } from "./archive.mjs";
import { createArchiveReferences } from "./archive-references.mjs";
import { createAuditView } from "./audit.mjs";
import { createDispatchPanel } from "./dispatch.mjs";
import { createMonitorView } from "./dispatch-monitor.mjs";
import { createGithubPanel } from "./github-issues.mjs";
import { renderDeliveryReviews, renderQualityDetails } from "./quality-details.mjs";

const list = document.querySelector("#requests");
const queue = document.querySelector("#decision-queue");
const detail = document.querySelector("#detail");
const feedback = document.querySelector("#decision-feedback");
const decisionSaveWarning = document.querySelector("#decision-save-warning");
const errors = document.querySelectorAll(".error");
const count = document.querySelector("#count");
const reset = document.querySelector("#reset");
const modeLabel = document.querySelector("#mode");
const memberLabel = document.querySelector("#member-label");
const personalButton = document.querySelector("#open-personal");
const personalPanel = document.querySelector("#personal-home");
const personalTitle = document.querySelector("#personal-title");
const personalIdentity = document.querySelector("#personal-identity");
const personalStatus = document.querySelector("#personal-status");
const personalDevices = document.querySelector("#personal-devices");
const personalDeviceList = document.querySelector("#personal-device-list");
const personalDevicesEmpty = document.querySelector("#personal-devices-empty");
const personalHash = "#personal";
const start = document.querySelector("#start-session");
const submissions = document.querySelector("#workflow-submissions");
const conversationActivity = document.querySelector("#conversation-activity");
const promptBox = document.querySelector("#new-prompt");
const template = document.querySelector("#detail-template");
const welcome = document.querySelector("#welcome");
const conversation = document.querySelector("#conversation");
const conversationMessage = document.querySelector("#conversation-message");
const conversationStatus = document.querySelector("#conversation-status");
const conversationIssues = document.querySelector("#conversation-issues");
const conversationIssueList = document.querySelector("#conversation-issue-list");
const conversationQuality = document.querySelector("#conversation-quality");
const conversationDeliveryReviews = document.querySelector("#conversation-delivery-reviews");
const resumeWorkflow = document.querySelector("#resume-workflow");
const interruptedDecisions = document.querySelector("#interrupted-decisions");
const interruptedDecisionList = document.querySelector("#interrupted-decision-list");
const projectContext = document.querySelector("#project-context");
const projectSources = document.querySelector("#project-sources");
const sidebarToggle = document.querySelector("#toggle-conversations");
const sidebar = document.querySelector("#conversation-sidebar");
const sidebarScrim = document.querySelector("#sidebar-scrim");
const recent = document.querySelector("#recent-conversations");
const recentEmpty = document.querySelector("#recent-empty");
const compactLayout = matchMedia("(max-width: 680px)");
const openArchive = document.querySelector("#open-archive");
const dialog = document.querySelector("#decision-dialog");
const decisionBody = dialog.querySelector(".decision-body");
const auditButton = document.querySelector("#open-audit");
const auditPanel = document.querySelector("#audit");
const boardStatus = document.querySelector("#board-status");
const boardTabs = document.querySelector("#board-tabs");
const boardViews = {
  dispatch: { tab: document.querySelector("#tab-dispatch"), panel: document.querySelector("#monitor-dialog") },
  optimize: { tab: document.querySelector("#tab-optimize"), panel: document.querySelector("#board-optimize") },
};
const workspace = document.querySelector("#workspace");
const audit = createAuditView(node);
const archive = createArchive(node, reportView, post, entry => archiveReferences.register(entry));
const archiveReferences = createArchiveReferences(node, actionButton, archive,
  () => ({ memberReadState, flows, requests, selectedFlow }));
const dispatch = createDispatchPanel(node, post, openDecisions);
const monitor = createMonitorView(node, selectFlow, reportView);
const github = createGithubPanel(node, reportView);
const clock = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const drafts = new Map();
let requests = [];
let flows = [];
let dispatches = [];
let issuePlans = [];
let deliveryReviews = [];
let answerMaxLength;
let planMaxLength;
let selectedFlow;
let selected;
let renderedDetail;
let renderedQueue;
let busy = false;
let cycle = 0;
let poll;
let refreshing = 0;
let requestNumber = 0;
let latestResponse = 0;
let rejectedPoll;
let live = false;
let member;
let memberReadState = "loading";
let acceptanceNoteMaxLength;
let active = 0;
let auditOpen = false;
let selectedBoardTab;
let visibleBoardTab;
let recordedView = "home";
let actionError = false;
let composer = newComposerState();

function newComposerState() {
  return { version: 0, drafts: new Map(), histories: new Map() };
}

function setError(message = "", fromAction = false) {
  actionError = fromAction;
  for (const error of errors) {
    error.textContent = message;
    error.hidden = !message;
  }
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}


function actionButton(text, style, handler) {
  const button = node("button", `button ${style}`, text);
  button.type = handler ? "button" : "submit";
  if (handler) button.addEventListener("click", handler);
  return button;
}

function view() {
  if (dialog.open) return "decisions";
  if (archive.visible) return "archive";
  if (monitor.visible) return "dispatch-monitor";
  if (github.visible) return "github-issues";
  if (auditOpen) return "audit";
  if (location.hash === personalHash) return "home";
  return selectedFlow ? "conversation" : "home";
}

function reportView() {
  const next = view();
  if (next === recordedView) return;
  audit.navigate(recordedView, next);
  recordedView = next;
}

function showAudit(visible, tab) {
  auditOpen = visible;
  selectedBoardTab = tab;
  if (location.hash === personalHash) {
    history.replaceState(history.state, "", `${location.pathname}${location.search}`);
  }
  render();
}

function renderBoard() {
  const known = memberReadState === "ready";
  const activeTab = !auditOpen || !known ? undefined : live ? (selectedBoardTab ?? "dispatch") : "optimize";
  boardStatus.hidden = !auditOpen || known;
  boardStatus.textContent = memberReadState === "unauthorized" ? "请登录后查看数据看板。" : "正在读取工作台模式…";
  boardTabs.hidden = !activeTab;
  boardViews.dispatch.tab.hidden = !live;
  for (const [name, { tab, panel }] of Object.entries(boardViews)) {
    const active = name === activeTab;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    panel.hidden = !active;
  }
  const was = visibleBoardTab;
  visibleBoardTab = activeTab;
  monitor.setActive?.(activeTab === "dispatch");
  if (activeTab === "optimize" && was !== "optimize") void audit.refresh();
}

function renderPage() {
  const personalOpen = location.hash === personalHash;
  workspace.hidden = auditOpen || personalOpen;
  auditPanel.hidden = !auditOpen;
  auditButton.setAttribute("aria-pressed", String(auditOpen));
  renderBoard();
  personalPanel.hidden = !personalOpen;
  personalButton.hidden = !member && !personalOpen;
  if (personalOpen) personalButton.setAttribute("aria-current", "page");
  else personalButton.removeAttribute("aria-current");

  const key = member?.login ?? member?.id;
  const label = member?.label ?? "";
  const identity = key && key !== label ? `${label}（${key}）` : label;
  memberLabel.hidden = !member;
  if (memberLabel.textContent !== label) memberLabel.textContent = label;
  personalIdentity.hidden = !member;
  if (personalIdentity.textContent !== identity) personalIdentity.textContent = identity;
  const status = {
    loading: "正在读取成员身份…",
    retrying: "暂时无法读取成员身份，正在自动重试…",
    unauthorized: "成员登录已失效，请重新登录。",
    ready: "当前没有成员身份。",
  }[memberReadState];
  personalStatus.hidden = !!member;
  if (personalStatus.textContent !== status) personalStatus.textContent = status;
  personalDevices.hidden = !member;
  personalDeviceList.hidden = !personalDeviceList.childElementCount;
  personalDevicesEmpty.hidden = !personalDeviceList.hidden;
  start.hidden = memberReadState === "unauthorized" || member?.id === "reviewer";
}

function openDecisions(kind) {
  const pending = pendingDecisions();
  selected = (pending.find(item => item.kind === kind && item.flowId === selectedFlow) ?? pending[0])?.id;
  feedback.textContent = "";
  setError();
  render();
  dialog.showModal();
  decisionBody.scrollTop = 0;
  queue.scrollTop = 0;
  reportView();
}

function updateSidebarOverlay() {
  const overlays = compactLayout.matches && !sidebar.hidden;
  sidebarScrim.hidden = !overlays;
  workspace.inert = overlays;
  auditPanel.inert = overlays;
  personalPanel.inert = overlays;
}

function showSidebar(visible) {
  sidebar.hidden = !visible;
  sidebarToggle.setAttribute("aria-expanded", String(visible));
  const label = visible ? "收起最近对话" : "展开最近对话";
  sidebarToggle.setAttribute("aria-label", label);
  sidebarToggle.title = label;
  updateSidebarOverlay();
}

function selectFlow(id) {
  selectedFlow = id;
  if (compactLayout.matches) showSidebar(false);
  showAudit(false);
  if (!id) promptBox.focus();
  else if (compactLayout.matches) document.querySelector("#conversation-title").focus();
}

function renderRecent() {
  const ids = flows.map(flow => flow.id).join(",");
  if (recent.dataset.ids !== ids) {
    recent.dataset.ids = ids;
    recentEmpty.hidden = flows.length > 0;
    const focusedId = recent.contains(document.activeElement) ? document.activeElement.dataset.subject : undefined;
    recent.replaceChildren(...flows.toReversed().map(flow => {
      const entry = node("li");
      const button = node("button", "recent-entry", flow.title);
      button.type = "button";
      button.title = flow.title;
      button.dataset.track = "select-flow";
      button.dataset.subject = flow.id;
      button.addEventListener("click", () => selectFlow(flow.id));
      entry.append(button);
      return entry;
    }));
    if (focusedId) [...recent.querySelectorAll("button")].find(button => button.dataset.subject === focusedId)?.focus({ preventScroll: true });
  }
  for (const button of recent.querySelectorAll("button")) {
    if (button.dataset.subject === selectedFlow) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }
}

function renderQueue(pending) {
  const queueKey = JSON.stringify(pending.map(request => request.id));
  if (queueKey !== renderedQueue) {
    renderedQueue = queueKey;
    if (count.textContent !== String(pending.length)) count.textContent = String(pending.length);
    queue.hidden = !pending.length;
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.subject : undefined;
    list.replaceChildren(...pending.map(decisionRow));
    if (focused) [...list.querySelectorAll("button")].find(button => button.dataset.subject === focused)?.focus({ preventScroll: true });
  }
  for (const button of list.querySelectorAll("button")) {
    if (button.dataset.subject === selected) button.setAttribute("aria-current", "true");
    else button.removeAttribute("aria-current");
  }

  function decisionRow(request) {
    const item = node("li");
    const button = node("button", "request-button");
    button.type = "button";
    button.dataset.track = "select-decision";
    button.dataset.subject = request.id;
    button.addEventListener("click", () => {
      selected = request.id;
      setError();
      render();
    });
    const summary = node("span");
    summary.append(
      node("strong", "request-title", request.title),
      node("span", "row-key", `${request.session} · ${request.questions[0]?.prompt ?? "待回答"}`),
    );
    const arrow = node("span", "row-arrow", "›");
    arrow.setAttribute("aria-hidden", "true");
    button.append(summary, arrow);
    item.append(button);
    return item;
  }
}

function pendingDecisions() {
  const pending = requests.filter(request => request.status === "pending"
    && (!member || (request.kind === "code-review") === (member.id === "reviewer")));
  return selectedFlow ? pending.sort((a, b) => Number(b.flowId === selectedFlow) - Number(a.flowId === selectedFlow)) : pending;
}

function render() {
  const reference = archiveReferences.current();
  if (reference) selectedFlow = reference.source.flow.id;
  renderPage();
  reportView();
  decisionSaveWarning.hidden = !requests.some(card => card.terminalSavePending);
  const pending = pendingDecisions();
  const current = pending.find(request => request.id === selected) ?? pending[0];
  selected = current?.id;
  renderQueue(pending);
  renderRecent();
  const flow = flows.find(entry => entry.id === selectedFlow);
  renderConversation(flow, pending);
  updateWorkflowHistories();
  const canEdit = member?.id !== "reviewer" && !issuePlans.some(plan => plan.flowId === flow?.id && plan.approved) && !dispatches.some(run => run.flowId === flow?.id
    && ["submitted", "accepted"].includes(run.acceptance?.at(-1)?.decision));
  archive.update(flow, planMaxLength, canEdit);
  archiveReferences.render(reference);
  dispatch.update(flow, dispatches, live, pending.some(item => item.kind === "code-review" && item.flowId === flow?.id),
    member, acceptanceNoteMaxLength);
  // 另一会话收到回执时，保留当前会话表单的焦点及正在输入的文字。
  const detailKey = current ? `${current.id}:${current.timeline.length}` : "empty";
  if (detailKey === renderedDetail) return;
  renderedDetail = detailKey;
  if (!current) {
    const empty = node("p", "muted", "目前没有待决策事项。");
    empty.tabIndex = -1;
    detail.replaceChildren(empty);
    return;
  }
  renderDetail(current);
}

function workflowAction(flow, proposal) {
  if (flow?.canReplan) return { path: "replan", label: "按当前版本重新规划" };
  if (proposal?.status === "uncertain" && proposal.approved) {
    return { path: "github-publication/resume", label: proposal.createsIssues ? "核对建单并继续派发" : "核对认领并继续派发" };
  }
  if (["uncertain", "blocked"].includes(proposal?.status) && !proposal.approved) {
    return { path: "github-selection/retry", label: "重新准备并校验工单" };
  }
  if (flow?.status === "interrupted") return { path: "resume", label: "继续规划" };
}

function renderConversation(flow, pending) {
  welcome.hidden = !!flow;
  conversation.hidden = !flow;
  promptBox.placeholder = flow ? "发起另一项需求…" : "描述你的需求…";
  const proposal = issuePlans.find(item => item.flowId === flow?.id);
  renderQualityDetails(conversationQuality, node, flow?.status === "ready" ? proposal?.quality : undefined,
    proposal?.batchAcceptance, proposal?.sourceFindings);
  renderDeliveryReviews(conversationDeliveryReviews, node, flow?.id,
    deliveryReviews.find(entry => entry.flowId === flow?.id)?.reviews ?? [], (issue, target) =>
      post(`/api/github/issues/${issue}/accept-repairs`, target));
  if (!flow) return;
  const action = workflowAction(flow, proposal);
  resumeWorkflow.hidden = !live || member?.id === "reviewer" || !action;
  if (action) resumeWorkflow.textContent = action.label;
  resumeWorkflow.dataset.subject = flow.id;
  renderInterruptedDecisions(flow);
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
  renderPublishedIssues(flow, proposal);
  renderProjectSources(flow);
  openArchive.hidden = !flow.outputs.some(output => output.artifacts.length) && !flow.planHistory?.length;
  openArchive.dataset.subject = flow.id;
}

function renderPublishedIssues(flow, proposal) {
  const repo = flow.project?.github.repo;
  const issues = proposal?.createsIssues ? proposal.issues : [];
  conversationIssues.hidden = !repo || !issues.length;
  const canViewIssues = !!repo && !!issues.length && github.available;
  const key = JSON.stringify([flow.id, repo, issues, canViewIssues]);
  if (conversationIssues.dataset.key === key) return;
  conversationIssues.dataset.key = key;
  if (conversationIssues.dataset.flow !== flow.id) conversationIssues.open = false;
  conversationIssues.dataset.flow = flow.id;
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
    action.append(actionButton("查看工作台工单", "", () => github.showIssues(repo, issues)));
    conversationIssueList.append(action);
  }
}

function renderInterruptedDecisions(flow) {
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

function renderDetail(current) {
  const fragment = template.content.cloneNode(true);
  fragment.querySelector(".ticket-key").textContent = current.session;
  fragment.querySelector(".ticket-title").textContent = current.title;
  fragment.querySelector(".source-message").textContent = current.prompt;

  const form = fragment.querySelector("form");
  const actions = fragment.querySelector(".actions");
  const questions = fragment.querySelector(".questions");
  fragment.querySelector(".history summary").dataset.subject = current.id;
  const path = ["/api/decisions", current.id].join("/");
  const draft = drafts.get(current.id) ?? new Map();
  drafts.set(current.id, draft);
  const readers = current.questions.map(question => addQuestion(questions, question, draft));
  const send = actionButton(current.kind === "code-review" ? "提交验收" : current.kind === "github-authorization" ? "确认交付决定" : "发送回答", "button-primary");
  send.dataset.track = "send-answer";
  send.dataset.subject = current.id;
  actions.append(send);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    feedback.textContent = "";
    const answers = Object.fromEntries(current.questions.map((question, index) => [question.id, readers[index]()]));
    if (await post(`${path}/answer`, answers) && dialog.open) {
      feedback.textContent = current.kind === "code-review" ? "验收已记录。" : "回答已提交。";
      if (!dialog.contains(document.activeElement)) detail.querySelector('[tabindex="-1"]')?.focus();
    }
  });
  if (!live) {
    const disconnect = actionButton("模拟断线", "disconnect", () => void post(`${path}/disconnect`));
    disconnect.dataset.track = "simulation-disconnect";
    disconnect.dataset.subject = current.id;
    actions.append(disconnect);
  }
  const timeline = fragment.querySelector(".timeline");
  for (const entry of current.timeline) {
    const row = node("li");
    const stamp = node("time", "", clock.format(new Date(entry.at)));
    stamp.dateTime = entry.at;
    row.append(node("b", "", entry.label), stamp);
    timeline.append(row);
  }
  detail.replaceChildren(fragment);
}

function addQuestion(container, question, draft) {
  const current = draft.get(question.id) ?? { choice: "", text: "", optionIds: new Map() };
  draft.set(question.id, current);
  const fieldset = node("fieldset", "question");
  const legend = node("legend", "", question.prompt);
  fieldset.append(legend);
  const options = node("div", "options");
  const choices = question.options.map(option => option.label);
  const hasFreeText = choices.length === 0;
  const custom = node("input", "custom-answer");
  custom.type = "text";
  custom.maxLength = answerMaxLength;
  custom.value = current.text;
  custom.placeholder = "填写你的回答";
  custom.setAttribute("aria-label", `${question.prompt} 自定义回答`);
  custom.addEventListener("input", () => { current.text = custom.value; });

  const showCustom = () => {
    const visible = hasFreeText || current.choice === "custom";
    custom.hidden = !visible;
    custom.required = visible;
  };

  for (const [index, label] of choices.entries()) {
    options.append(choiceRow(String(index), label, question.options[index].description));
  }
  if (question.allowCustom && !hasFreeText) options.append(choiceRow("custom", "其他", ""));
  if (!hasFreeText) fieldset.append(options);
  if (question.allowCustom || hasFreeText) fieldset.append(custom);
  showCustom();
  container.append(fieldset);
  return () => hasFreeText || current.choice === "custom" ? current.text : choices[Number(current.choice)];

  function choiceRow(value, label, description) {
    const row = node("label", "option");
    const radio = node("input");
    radio.type = "radio";
    radio.name = question.id;
    radio.value = value;
    if (!current.optionIds.has(value)) current.optionIds.set(value, crypto.randomUUID());
    radio.dataset.track = "select-option";
    radio.dataset.subject = current.optionIds.get(value);
    radio.required = true;
    radio.checked = current.choice === value;
    radio.addEventListener("change", () => {
      current.choice = value;
      showCustom();
    });
    row.append(radio, node("strong", "", label));
    if (description) row.append(node("span", "option-description", description));
    return row;
  }
}

function later() {
  clearTimeout(poll);
  if (active > 0 || flows.some(flow => flow.status === "running") || requests.some(request => request.status === "submitted")
    || issuePlans.some(item => ["selecting", "reviewing", "authorizing"].includes(item.status))
    || dispatches.some(run => ["preparing", "running", "waiting"].includes(run.status))) {
    poll = setTimeout(() => void refresh(), 400);
  } else {
    poll = setTimeout(() => void refresh(), 1500);
  }
}

function acceptResponse(requestId) {
  if (requestId <= latestResponse) return false;
  latestResponse = requestId;
  return true;
}

function clearMemberState() {
  archiveReferences.clearMemberState();
  audit.invalidate?.();
  monitor.setActive?.(false);
  monitor.invalidate?.();
  github.setAvailable(false);
  visibleBoardTab = undefined;
  composer = newComposerState();
  submissions.replaceChildren();
  submissions.hidden = true;
  showWorkflowHistory(conversationActivity);
  promptBox.value = "";
  personalDeviceList.replaceChildren();
  drafts.clear();
  selected = undefined;
  selectedFlow = undefined;
  renderedDetail = undefined;
  feedback.textContent = "";
}

function rejectAuthentication(requestId, fromPoll = false) {
  if (!acceptResponse(requestId)) return;
  // 只丢弃身份失效前已发出的同一成员快照，其他成员可用自己的快照进入。
  if (fromPoll) rejectedPoll = { through: requestNumber, member: member?.login ?? member?.id ?? rejectedPoll?.member };
  else cycle += 1;
  clearMemberState();
  memberReadState = "unauthorized";
  member = undefined;
  requests = [];
  flows = [];
  dispatches = [];
  issuePlans = [];
  deliveryReviews = [];
  active = 0;
  reset.hidden = true;
  setError();
  render();
}

function applySnapshot(snapshot) {
  if (snapshot.requests) {
    const nextMember = snapshot.member;
    if (memberReadState === "ready" && (member?.login !== nextMember?.login || member?.id !== nextMember?.id)) {
      rejectedPoll = { through: requestNumber, member: member?.login ?? member?.id };
      clearMemberState();
    } else {
      // 已应用的新快照提高了响应序号，先前的同成员快照仍会被序号拦下。
      rejectedPoll = undefined;
    }
    member = nextMember;
    memberReadState = "ready";
    promptBox.maxLength = snapshot.inputLimits.promptMaxLength;
    answerMaxLength = snapshot.inputLimits.answerMaxLength;
    planMaxLength = snapshot.planMaxLength;
    requests = snapshot.requests;
    flows = snapshot.flows ?? [];
    dispatches = snapshot.dispatches ?? [];
    issuePlans = snapshot.issuePlans ?? [];
    deliveryReviews = snapshot.deliveryReviews ?? [];
    if (snapshot.flowId) selectedFlow = snapshot.flowId;
    if (selectedFlow && !flows.some(flow => flow.id === selectedFlow)) selectedFlow = undefined;
    live = snapshot.mode === "codex";
    acceptanceNoteMaxLength = snapshot.acceptanceNoteMaxLength;
    github.setAvailable(snapshot.githubEnabled === true);
    active = snapshot.active ?? 0;
    modeLabel.textContent = live ? "Codex · 规划" : "本地演示";
    reset.hidden = live;
    const pending = new Set(requests.filter(request => request.status === "pending").map(request => request.id));
    for (const id of drafts.keys()) if (!pending.has(id)) drafts.delete(id);
  }
}

async function refresh() {
  if (busy) return;
  // 即使上一条快照滞留，下一轮也能读取最新的认证状态。
  later();
  if (refreshing >= 2) return;
  const revision = cycle;
  const requestId = ++requestNumber;
  refreshing += 1;
  try {
    const response = await fetch("/api/decisions", { signal: AbortSignal.timeout(10_000) });
    if (revision !== cycle) return;
    if (response.status === 401) {
      rejectAuthentication(requestId, true);
      return;
    }
    if (!response.ok) throw Error();
    const snapshot = await response.json();
    if (revision !== cycle) return;
    if (rejectedPoll && requestId <= rejectedPoll.through
      && (snapshot.member?.login ?? snapshot.member?.id) === rejectedPoll.member) return;
    if (!acceptResponse(requestId)) return;
    applySnapshot(snapshot);
    if (!actionError) setError();
    render();
  } catch {
    if (revision !== cycle || requestId <= latestResponse) return;
    if (memberReadState === "loading" || memberReadState === "retrying") {
      // 首次读取失败后，较早发出的轮询不能恢复身份。
      acceptResponse(requestId);
      memberReadState = "retrying";
    }
    if (!actionError) setError("无法读取会话提问，请重新加载页面。");
    if (!requests.length) render();
  } finally {
    refreshing -= 1;
  }
}

async function post(path, answers) {
  if (busy) return;
  busy = true;
  cycle += 1;
  const requestId = ++requestNumber;
  reset.disabled = true;
  start.querySelector("button").disabled = true;
  detail.inert = true;
  try {
    const options = answers ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(answers),
    } : { method: "POST" };
    const response = await fetch(path, options);
    if (response.status === 401) {
      rejectAuthentication(requestId);
      return false;
    }
    const snapshot = await response.json();
    if (!acceptResponse(requestId)) return false;
    applySnapshot(snapshot);
    setError(response.ok ? "" : snapshot.error, !response.ok);
    return response.ok;
  } catch {
    if (requestId > latestResponse) setError("发送失败，请刷新页面核对答复状态。", true);
    return false;
  } finally {
    busy = false;
    reset.disabled = false;
    start.querySelector("button").disabled = false;
    render();
    detail.inert = false;
    later();
  }
}

reset.addEventListener("click", async () => {
  if (await post("/api/demo/reset")) dialog.close();
});
document.addEventListener("click", event => {
  const control = event.target.closest?.("[data-track]");
  if (control) audit.click(view(), control.dataset.track, control.dataset.subject);
}, { capture: true });
document.querySelector("#home").addEventListener("click", () => selectFlow());
sidebarToggle.addEventListener("click", () => showSidebar(sidebar.hidden));
sidebarScrim.addEventListener("click", () => { showSidebar(false); sidebarToggle.focus(); });
compactLayout.addEventListener("change", updateSidebarOverlay);
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !sidebar.hidden && !dialog.open && !archive.visible && !dispatch.visible && !monitor.visible && !github.visible) {
    showSidebar(false);
    sidebarToggle.focus();
  }
});
personalButton.addEventListener("click", () => {
  if (location.hash === personalHash) personalTitle.focus();
  else location.hash = personalHash;
});
window.addEventListener("hashchange", () => {
  const personalOpen = location.hash === personalHash;
  if (personalOpen) {
    if (compactLayout.matches) showSidebar(false);
    archiveReferences.leavePersonalView();
    auditOpen = false;
  }
  render();
  if (personalOpen) personalTitle.focus();
});
function openBoard(tab) {
  if (compactLayout.matches) showSidebar(false);
  showAudit(true, tab);
  document.querySelector("#audit-title").focus();
}

auditButton.addEventListener("click", () => {
  if (auditOpen) showAudit(false);
  else openBoard();
});
document.querySelector("#open-monitor").addEventListener("click", () => openBoard("dispatch"));
monitor.bindTabs?.(boardViews, tab => showAudit(true, tab), () => live);
document.querySelector("#open-decisions").addEventListener("click", () => {
  if (compactLayout.matches) showSidebar(false);
  openDecisions();
});
document.querySelector("#close-decision").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => {
  reportView();
  if (visibleBoardTab === "optimize") void audit.refresh();
});
resumeWorkflow.addEventListener("click", () => {
  const flow = flows.find(item => item.id === selectedFlow);
  const proposal = issuePlans.find(item => item.flowId === selectedFlow);
  const action = workflowAction(flow, proposal);
  if (flow && action) void post(`/api/workflows/${flow.id}/${action.path}`);
});
openArchive.addEventListener("click", () => archive.show(flows.find(entry => entry.id === selectedFlow)));
promptBox.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.isComposing && !event.shiftKey) {
    event.preventDefault();
    start.requestSubmit();
  }
});
function createSubmission(scope) {
  const row = node("li");
  const status = node("p");
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  const history = node("details", "history project-context");
  history.hidden = true;
  history.append(node("summary", "", "活动与等待时间"), node("div"));
  history.addEventListener("toggle", updateWorkflowHistories);
  const draft = { prompt: promptBox.value, version: scope.version, requestId: crypto.randomUUID(), status, history };
  const retry = actionButton("重试", "", () => void sendSubmission(scope, draft));
  retry.setAttribute("aria-label", `重试发送：${draft.prompt.slice(0, 48)}`);
  retry.hidden = true;
  draft.retry = retry;
  row.append(status, retry, history);
  submissions.append(row);
  submissions.hidden = false;
  scope.drafts.set(draft.version, draft);
  return draft;
}

async function sendSubmission(scope, draft) {
  if (scope !== composer || !member || member.id === "reviewer" || draft.sending || draft.flowId) return;
  const actor = member;
  const requestId = ++requestNumber;
  draft.sending = true;
  draft.retry.setAttribute("aria-disabled", "true");
  draft.status.textContent = `正在发送「${draft.prompt.slice(0, 48)}」…`;
  try {
    const response = await fetch("/api/workflows", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: draft.prompt, requestId: draft.requestId }),
      signal: AbortSignal.timeout(10_000),
    });
    if (scope !== composer) return;
    if (response.status === 401) {
      rejectAuthentication(requestId);
      if (scope !== composer) return;
    }
    const receipt = await response.json();
    if (scope !== composer) return;
    if (![200, 202].includes(response.status)) throw Error(receipt.error);
    if (typeof receipt.flowId !== "string" || !receipt.flowId
      || (receipt.requestId !== undefined && receipt.requestId !== draft.requestId)
      || (receipt.member && (receipt.member.id !== actor.id || receipt.member.login !== actor.login))) throw Error();

    // 旧版成功响应可能带整页快照。只取回执 ID，轮询负责更新工作台数据。
    draft.flowId = receipt.flowId;
    draft.status.textContent = `已受理 · ${draft.flowId}`;
    if (document.activeElement === draft.retry) draft.status.focus({ preventScroll: true });
    draft.retry.hidden = true;
    showWorkflowHistory(draft.history, draft.flowId, draft.status);
    if (scope.version === draft.version && promptBox.value === draft.prompt) {
      promptBox.value = "";
      scope.version += 1;
    }
    void refresh();
  } catch (error) {
    if (scope !== composer) return;
    const reason = error instanceof Error && error.message && !["TimeoutError", "AbortError", "TypeError", "SyntaxError"].includes(error.name)
      ? error.message : "未能确认受理回执。";
    draft.status.textContent = `「${draft.prompt.slice(0, 48)}」${reason}可重试原请求。`;
    draft.retry.hidden = false;
  } finally {
    draft.sending = false;
    draft.retry.removeAttribute("aria-disabled");
  }
}

function updateWorkflowHistories() {
  showWorkflowHistory(conversationActivity, member ? selectedFlow : undefined);
  for (const draft of composer.drafts.values()) {
    if (draft.flowId) showWorkflowHistory(draft.history, draft.flowId, draft.status);
  }
}

function showWorkflowHistory(panel, flowId, status) {
  const body = panel.lastElementChild;
  if (!body) return;
  panel.hidden = !flowId;
  if (panel.dataset.flow !== (flowId ?? "")) {
    panel.dataset.flow = flowId ?? "";
    panel.open = false;
    delete body.dataset.key;
    body.textContent = flowId ? "正在读取工作台活动…" : "";
  }
  if (!flowId || !panel.open) return;
  const scope = composer;
  let history = scope.histories.get(flowId);
  if (!history || (history.finished && Date.now() - history.startedAt >= 1_000)) {
    history = { startedAt: Date.now() };
    scope.histories.set(flowId, history);
    const current = history;
    current.result = fetch(`/api/workflows/${encodeURIComponent(flowId)}/history`, {
      signal: AbortSignal.timeout(10_000),
    }).then(async response => {
      if (!response.ok) throw Error();
      const snapshot = await response.json();
      if (snapshot.flowId !== flowId || !Array.isArray(snapshot.events)) throw Error();
      return { events: snapshot.events, serverTime: Date.parse(response.headers.get("Date")) };
    }).catch(() => undefined).finally(() => { current.finished = true; });
  }
  void history.result.then(result => {
    if (scope !== composer || panel.dataset.flow !== flowId || scope.histories.get(flowId) !== history) return;
    if (!result) {
      if (!body.querySelector(".workflow-history-error")) {
        if (!body.dataset.key) body.replaceChildren();
        body.append(node("p", "workflow-history-error muted", "暂时无法读取工作台活动，正在重试。"));
      }
      return;
    }
    body.querySelector(".workflow-history-error")?.remove();
    renderWorkflowHistory(body, flowId, result, status);
  });
}

function readWorkflowActivity({ kind, details }) {
  const state = details?.status ?? details?.outcome;
  if (state === "failed") return "failed";
  if (["uncertain", "interrupted", "needs-reconciliation"].includes(state)) return "uncertain";
  if (kind === "request.submitted" && state === "queued") return "queued";
  if (kind === "phase.started") return "planning";
  if (kind === "decision.opened") return "decision";
  if (kind === "decision.updated" && state === "closed") return "confirmed";
  if (kind === "flow.finished" && state === "ready") return "planned";
  if (kind === "dispatch.started") return "executing";
  if (kind === "dispatch.finished") return "completed";
}

const activityLabels = {
  queued: "排队中", planning: "规划中", decision: "待决策", confirmed: "决策已确认", executing: "执行中",
  completed: "执行结束", planned: "规划完成", failed: "失败", uncertain: "待核对",
};

function renderWorkflowHistory(body, flowId, { events, serverTime }, status) {
  const ordered = events.filter(event => event && Number.isFinite(event.at))
    .map(event => ({ event, time: event.at, stage: readWorkflowActivity(event) }));
  const queued = ordered.find(item => item.stage === "queued");
  const started = queued && ordered.find(item => item.stage === "planning" && item.time >= queued.time);
  const cards = new Map();
  for (const { event, time, stage } of ordered) {
    if (stage !== "decision" && stage !== "confirmed") continue;
    const id = event.details?.decisionId ?? event.details?.cardId ?? event.subject ?? event.details?.requestId;
    if (id === undefined || id === flowId) continue;
    const card = cards.get(id);
    if (stage === "decision" && !card) cards.set(id, { start: time });
    if (stage === "confirmed" && card && card.end === undefined) card.end = time;
  }
  const stage = ordered.findLast(item => item.stage)?.stage;
  const label = activityLabels[stage];
  if (status && label && status.textContent !== `${label} · ${flowId}`) status.textContent = `${label} · ${flowId}`;

  const waiting = [];
  if (queued) waiting.push(`首次入队至实际开始：${duration(queued.time, started?.time)}`);
  for (const [id, card] of cards) waiting.push(`决策卡 ${id} 发出至确认：${duration(card.start, card.end)}`);
  const key = JSON.stringify([events, waiting]);
  if (body.dataset.key === key) return;
  body.dataset.key = key;
  const rows = node("ol");
  for (const { event, time, stage: eventStage } of ordered) {
    const row = node("li");
    const stamp = node("time", "", new Date(time).toLocaleString("zh-CN"));
    stamp.dateTime = new Date(time).toISOString();
    const fields = ["decisionId", "cardId", "requestId", "issue", "issueNumber", "issues", "issueNumbers",
      "jobId", "pr", "pullRequest", "action", "status", "result", "outcome"];
    const details = fields.flatMap(field => {
      const values = [event.details?.[field]].flat().filter(value => ["string", "number", "boolean"].includes(typeof value));
      return values.length ? [`${field}=${values.join("、")}`] : [];
    });
    row.append(stamp, document.createTextNode(` · ${[activityLabels[eventStage], event.kind, event.subject, event.attemptId, ...details].filter(Boolean).join(" · ")}`));
    rows.append(row);
  }
  const source = node("p", "muted", "来源为本机工作台活动记录。进行中的时长截至服务端响应时间。");
  body.replaceChildren(source, node("p", "", `${flowId} · ${label ?? "状态待核对"}`),
    ...waiting.map(text => node("p", "", text)), rows.childElementCount ? rows : node("p", "muted", "暂无带时间的活动记录。"));

  function duration(start, end) {
    if (end !== undefined) return `${(end - start) / 1_000} 秒`;
    if (!Number.isFinite(serverTime)) return "进行中";
    return `进行中 · ${Math.max(0, serverTime - start) / 1_000} 秒`;
  }
}

promptBox.addEventListener("input", () => { composer.version += 1; });
conversationActivity.addEventListener("toggle", updateWorkflowHistories);
start.addEventListener("submit", async event => {
  event.preventDefault();
  if (memberReadState !== "ready" || member?.id === "reviewer") return;
  if (!member || !globalThis.crypto?.randomUUID) {
    if (await post("/api/workflows", { prompt: promptBox.value })) start.reset();
    return;
  }
  if (!promptBox.value.trim()) return;
  const scope = composer;
  await sendSubmission(scope, scope.drafts.get(scope.version) ?? createSubmission(scope));
});
renderPage();
void refresh();
