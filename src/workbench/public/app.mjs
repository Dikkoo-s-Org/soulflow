import { createConversationView, workflowAction } from "./conversation/view.mjs";
import { createDecisionView, pendingDecisions } from "./decision-view.mjs";
import { createWorkflowComposer } from "./conversation/composer.mjs";
import { createArchive } from "./archive/view.mjs";
import { createArchiveReferences } from "./archive/references.mjs";
import { createAuditView } from "./audit.mjs";
import { createDispatchPanel } from "./dispatch.mjs";
import { createMonitorView } from "./monitor/view.mjs";
import { createGithubPanel } from "./github-issues.mjs";
import { renderDeliveryReviews, renderQualityDetails } from "./quality-details.mjs";

const queue = document.querySelector("#decision-queue");
const detail = document.querySelector("#detail");
const feedback = document.querySelector("#decision-feedback");
const decisionSaveWarning = document.querySelector("#decision-save-warning");
const errors = document.querySelectorAll(".error");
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
const promptBox = document.querySelector("#new-prompt");
const resumeWorkflow = document.querySelector("#resume-workflow");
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
const decisionView = createDecisionView(node, actionButton, post, { detail, feedback, dialog, queue, select(id) {
  selected = id;
  setError();
  render();
} });
const conversationView = createConversationView(node, actionButton, post, github, promptBox, resumeWorkflow, openArchive,
  renderQualityDetails, renderDeliveryReviews);
const workflowComposer = createWorkflowComposer(node, actionButton, start, promptBox, {
  post, refresh, rejectAuthentication, nextRequest: () => ++requestNumber,
  currentMember: () => member, canSubmit: () => memberReadState === "ready",
  visibleFlow: () => member ? selectedFlow : undefined,
});
let requests = [];
let flows = [];
let dispatches = [];
let issuePlans = [];
let deliveryReviews = [];
let answerMaxLength;
let planMaxLength;
let selectedFlow;
let selected;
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
  const pending = pendingDecisions(requests, member, selectedFlow);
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

function render() {
  const reference = archiveReferences.current();
  if (reference) selectedFlow = reference.source.flow.id;
  renderPage();
  reportView();
  decisionSaveWarning.hidden = !requests.some(card => card.terminalSavePending);
  const pending = pendingDecisions(requests, member, selectedFlow);
  const current = pending.find(request => request.id === selected) ?? pending[0];
  selected = current?.id;
  decisionView.renderQueue(pending, selected);
  renderRecent();
  const flow = flows.find(entry => entry.id === selectedFlow);
  conversationView.render(flow, pending, { issuePlans, deliveryReviews, requests, live, member });
  workflowComposer.updateHistory();
  const canEdit = member?.id !== "reviewer" && !issuePlans.some(plan => plan.flowId === flow?.id && plan.approved) && !dispatches.some(run => run.flowId === flow?.id
    && ["submitted", "accepted"].includes(run.acceptance?.at(-1)?.decision));
  archive.update(flow, planMaxLength, canEdit);
  archiveReferences.render(reference);
  dispatch.update(flow, dispatches, live, pending.some(item => item.kind === "code-review" && item.flowId === flow?.id),
    member, acceptanceNoteMaxLength);
  decisionView.renderDetail(current, live, answerMaxLength);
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
  workflowComposer.clear();
  personalDeviceList.replaceChildren();
  decisionView.clear();
  selected = undefined;
  selectedFlow = undefined;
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
    decisionView.retain(pending);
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
renderPage();
void refresh();
