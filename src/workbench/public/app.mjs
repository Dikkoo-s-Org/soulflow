import { createConversationView, workflowAction } from "./conversation/view.mjs";
import { createDecisionView, pendingDecisions } from "./decision-view.mjs";
import { createWorkflowComposer } from "./conversation/composer.mjs";
import { createArchive } from "./archive/view.mjs";
import { createArchiveReferences } from "./archive/references.mjs";
import { createAuditView } from "./audit.mjs";
import { createDispatchPanel } from "./dispatch.mjs";
import { createMonitorView } from "./monitor/view.mjs";
import { createGithubPanel } from "./issue/view.mjs";
import { renderDeliveryReviews, renderQualityDetails } from "./quality-details.mjs";
import { createWorkbenchSession } from "./session.mjs";
import { createTicketDraftView } from "./ticket-drafts/view.mjs";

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
const { state, post, refresh, rejectAuthentication, rejectWrite, nextRequest } = createWorkbenchSession({
  clearMemberState, showSnapshot, showUnauthorized, render: () => render(), setError, hasActionError: () => actionError,
  beginPost, finishPost,
});
const audit = createAuditView(node);
const archive = createArchive(node, reportView, post, entry => archiveReferences.register(entry));
const archiveReferences = createArchiveReferences(node, actionButton, archive,
  () => ({ memberReadState: state.memberReadState, flows: state.flows, requests: state.requests, selectedFlow }));
const dispatch = createDispatchPanel(node, post, openDecisions);
const monitor = createMonitorView(node, selectFlow, reportView);
const github = createGithubPanel(node, reportView);
const decisionView = createDecisionView(node, actionButton, post, { detail, feedback, dialog, queue, select(id) {
  if (selected !== id) decisionView.leave();
  selected = id;
  setError();
  render();
} });
const conversationView = createConversationView(node, actionButton, post, github, promptBox, resumeWorkflow, openArchive,
  renderQualityDetails, renderDeliveryReviews, (flowId, id) => openDecisions(undefined, { flowId, id }));
let workflowAdmission = false;
const workflowComposer = createWorkflowComposer(node, actionButton, start, promptBox, {
  post, refresh, rejectAuthentication, rejectWrite, nextRequest,
  currentMember: () => state.member, canSubmit: () => state.memberReadState === "ready",
  workflowAdmission: () => workflowAdmission,
  visibleFlow: () => state.member ? selectedFlow : undefined,
});
const ticketDrafts = createTicketDraftView(node, { state, refresh, rejectAuthentication, nextRequest });
let selectedFlow;
let followPostTarget;
let selected;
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
  const { memberReadState, live } = state;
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
  const { member, memberReadState } = state;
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
  ticketDrafts.render();
}

let pinnedDecision;
function openDecisions(kind, target) {
  const { requests, member } = state;
  const pending = pendingDecisions(requests, member, selectedFlow);
  if (target && (target.flowId !== selectedFlow || !pending.some(card => card.flowId === target.flowId && card.id === target.id))) return;
  pinnedDecision = target;
  selected = target?.id ?? (pending.find(item => item.kind === kind && item.flowId === selectedFlow) ?? pending[0])?.id;
  decisionView.leave();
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
  // 提交仍可更新快照，但用户的新选择优先于响应建议打开的对话。
  if (followPostTarget) followPostTarget = false;
  selectedFlow = id;
  if (compactLayout.matches) showSidebar(false);
  showAudit(false);
  if (!id) promptBox.focus();
  else if (compactLayout.matches) document.querySelector("#conversation-title").focus();
}

function renderRecent() {
  const { flows } = state;
  const ids = JSON.stringify(flows.map(flow => [flow.id, flow.title]));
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
  const { requests, member, flows, issuePlans, deliveryReviews, dispatches, live, planMaxLength, acceptanceNoteMaxLength, answerMaxLength } = state;
  const reference = archiveReferences.current();
  if (reference) selectedFlow = reference.source.flow.id;
  renderPage();
  reportView();
  decisionSaveWarning.hidden = !requests.some(card => card.terminalSavePending);
  const pending = pendingDecisions(requests, member, selectedFlow);
  // 原卡消失时不能让下一张卡接管当前表单。全局收件箱仍可在卡片间切换。
  const visible = pinnedDecision ? pending.filter(card => card.flowId === selectedFlow
    && card.flowId === pinnedDecision.flowId && card.id === pinnedDecision.id) : pending;
  const current = visible.find(request => request.id === selected) ?? visible[0];
  selected = current?.id;
  decisionView.renderQueue(visible, selected, pending.length);
  renderRecent();
  const flow = flows.find(entry => entry.id === selectedFlow);
  conversationView.render(flow, pending, { issuePlans, deliveryReviews, requests, live, member, denied: state.denied });
  workflowComposer.updateHistory();
  const canEdit = !state.denied && member?.id !== "reviewer" && !issuePlans.some(plan => plan.flowId === flow?.id && plan.approved) && !dispatches.some(run => run.flowId === flow?.id
    && ["submitted", "accepted"].includes(run.acceptance?.at(-1)?.decision));
  archive.update(flow, planMaxLength, canEdit);
  archiveReferences.render(reference);
  dispatch.update(flow, dispatches, live, pending.some(item => item.kind === "code-review" && item.flowId === flow?.id),
    member, acceptanceNoteMaxLength);
  decisionView.renderDetail(current, live, answerMaxLength, !!pinnedDecision);
}

function clearMemberState() {
  pinnedDecision = undefined;
  setError();
  ticketDrafts.clear();
  archive.clearMemberState?.();
  archiveReferences.clearMemberState();
  audit.invalidate?.();
  monitor.setActive?.(false);
  monitor.invalidate?.();
  github.setAvailable(false);
  visibleBoardTab = undefined;
  workflowAdmission = false;
  workflowComposer.clear();
  personalDeviceList.replaceChildren();
  decisionView.clear();
  selected = undefined;
  selectedFlow = undefined;
}

function showUnauthorized() {
  reset.hidden = true;
  setError();
  render();
}

function showSnapshot(snapshot) {
  workflowAdmission = snapshot.workflowAdmission === true;
  ticketDrafts.update(snapshot);
  promptBox.maxLength = snapshot.inputLimits.promptMaxLength;
  if (snapshot.flowId && followPostTarget !== false) selectedFlow = snapshot.flowId;
  if (selectedFlow && !state.flows.some(flow => flow.id === selectedFlow)) selectedFlow = undefined;
  github.setAvailable(snapshot.githubEnabled === true);
  modeLabel.textContent = state.live ? "Codex · 自动规划" : "本地演示";
  modeLabel.title = state.live ? "按需求选择规划步骤。也可以在需求中写明「只调研，不开发」或「深度规划」。" : "";
  reset.hidden = state.live;
  const pending = new Set(state.requests.filter(request => request.status === "pending").map(request => request.id));
  decisionView.retain(pending);
}

function beginPost() {
  followPostTarget = true;
  reset.disabled = true;
  start.querySelector("button").disabled = true;
  detail.inert = true;
}

function finishPost() {
  followPostTarget = undefined;
  reset.disabled = false;
  start.querySelector("button").disabled = false;
  render();
  detail.inert = false;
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
monitor.bindTabs?.(boardViews, tab => showAudit(true, tab), () => state.live);
document.querySelector("#open-decisions").addEventListener("click", () => {
  if (compactLayout.matches) showSidebar(false);
  openDecisions();
});
document.querySelector("#close-decision").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => {
  // 浏览器可能在弹窗重新打开后才派发上一次的关闭事件。
  if (!dialog.open) {
    pinnedDecision = undefined;
    decisionView.leave();
  }
  reportView();
  if (visibleBoardTab === "optimize") void audit.refresh();
});
resumeWorkflow.addEventListener("click", () => {
  const { flows, issuePlans } = state;
  const flow = flows.find(item => item.id === selectedFlow);
  const proposal = issuePlans.find(item => item.flowId === selectedFlow);
  const action = workflowAction(flow, proposal);
  if (flow && action) void post(`/api/workflows/${flow.id}/${action.path}`);
});
openArchive.addEventListener("click", () => archive.show(state.flows.find(entry => entry.id === selectedFlow)));
renderPage();
void refresh();
