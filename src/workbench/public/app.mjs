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
import { createWorkbenchSession } from "./session.mjs";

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
const { state, post, refresh, rejectAuthentication, nextRequest } = createWorkbenchSession({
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
  selected = id;
  setError();
  render();
} });
const conversationView = createConversationView(node, actionButton, post, github, promptBox, resumeWorkflow, openArchive,
  renderQualityDetails, renderDeliveryReviews);
const workflowComposer = createWorkflowComposer(node, actionButton, start, promptBox, {
  post, refresh, rejectAuthentication, nextRequest,
  currentMember: () => state.member, canSubmit: () => state.memberReadState === "ready",
  visibleFlow: () => state.member ? selectedFlow : undefined,
});
let selectedFlow;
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

const ticketDraftPanel = document.querySelector("#ticket-drafts");
const ticketDraftSave = document.querySelector("#save-ticket-drafts");
const ticketDraftQuery = document.querySelector("#query-ticket-draft");
const ticketDraftFeedback = document.querySelector("#ticket-draft-feedback");
const ticketDraftResult = document.querySelector("#ticket-draft-result");
let ticketDraftsEnabled = false;
let ticketDraftOwner;
let ticketDraftRequest;

function cancelTicketDraftRequest() {
  ticketDraftRequest?.abort();
  ticketDraftRequest = undefined;
}

function clearTicketDrafts() {
  cancelTicketDraftRequest();
  if (!ticketDraftPanel || ticketDraftOwner === undefined) return;
  ticketDraftOwner = undefined;
  ticketDraftSave.reset();
  ticketDraftQuery.reset();
  ticketDraftFeedback.textContent = "";
  ticketDraftResult.replaceChildren();
  ticketDraftPanel.open = false;
  ticketDraftPanel.hidden = true;
}

function renderTicketDraftAccess() {
  if (!ticketDraftPanel) return;
  const { member } = state;
  const owner = ticketDraftsEnabled && member?.id === "implementer" ? member.login ?? member.id : undefined;
  if (owner !== ticketDraftOwner) {
    clearTicketDrafts();
    ticketDraftOwner = owner;
  }
  ticketDraftPanel.hidden = !owner;
}

function renderTicketDrafts(data) {
  const batch = node("p", undefined, `批次 ${data.batchId} · 提交 ${data.revision}`);
  batch.style.overflowWrap = "anywhere";
  const list = node("ul");
  for (const ticket of data.tickets ?? [data.ticket]) {
    const item = node("li");
    item.style.overflowWrap = "anywhere";
    item.append(node("strong", undefined, `${ticket.id} · ${ticket.status === "pending-review" ? "待复核" : ticket.status}`));
    for (const [label, values] of [
      ["编辑范围", ticket.files],
      ["验收条件", ticket.criteria.map(criterion => criterion.text)],
      ["依赖", ticket.dependsOn.length ? ticket.dependsOn : ["无"]],
    ]) {
      const entries = node("ul");
      for (const value of values) {
        const entry = node("li", undefined, value);
        entry.style.whiteSpace = "pre-wrap";
        entries.append(entry);
      }
      item.append(node("p", undefined, label), entries);
    }
    list.append(item);
  }
  ticketDraftResult.replaceChildren(batch, list);
}

async function requestTicketDrafts(path, options, success) {
  const owner = ticketDraftOwner;
  if (!owner || state.memberReadState !== "ready") return;
  cancelTicketDraftRequest();
  const controller = new AbortController();
  const requestId = nextRequest();
  ticketDraftRequest = controller;
  const current = () => ticketDraftRequest === controller && ticketDraftOwner === owner;
  ticketDraftResult.replaceChildren();
  ticketDraftFeedback.textContent = "正在处理工单草稿…";
  try {
    const response = await fetch(path, { ...options, signal: controller.signal });
    if (!current()) return;
    if (response.status === 401 || response.status === 403) {
      rejectAuthentication(requestId);
      void refresh();
      return;
    }
    const data = await response.json();
    if (!current()) return;
    if (response.ok && data.owner !== owner) {
      rejectAuthentication(requestId);
      void refresh();
      return;
    }
    if (response.ok) renderTicketDrafts(data);
    ticketDraftFeedback.textContent = response.ok ? success : data.error ?? "暂时无法处理工单草稿。";
  } catch {
    if (current()) ticketDraftFeedback.textContent = "暂时无法处理工单草稿，请重试。";
  } finally {
    if (current()) ticketDraftRequest = undefined;
  }
}

ticketDraftSave?.addEventListener("submit", event => {
  event.preventDefault();
  const body = new FormData(ticketDraftSave).get("batch");
  try {
    JSON.parse(body);
  } catch {
    cancelTicketDraftRequest();
    ticketDraftResult.replaceChildren();
    ticketDraftFeedback.textContent = "批次 JSON 格式有误，请修正后再保存。";
    return;
  }
  void requestTicketDrafts("/api/ticket-drafts", {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  }, "草稿批次已保存。");
});

ticketDraftQuery?.addEventListener("submit", event => {
  event.preventDefault();
  const fields = new FormData(ticketDraftQuery);
  const revision = encodeURIComponent(fields.get("revision").trim());
  const ticketId = encodeURIComponent(fields.get("ticketId").trim());
  void requestTicketDrafts(`/api/ticket-drafts/${revision}/${ticketId}`, {}, "已找到草稿。");
});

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
  renderTicketDraftAccess();
}

function openDecisions(kind) {
  const { requests, member } = state;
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
  const { flows } = state;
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
  const { requests, member, flows, issuePlans, deliveryReviews, dispatches, live, planMaxLength, acceptanceNoteMaxLength, answerMaxLength } = state;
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

function clearMemberState() {
  ticketDraftsEnabled = false;
  clearTicketDrafts();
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

function showUnauthorized() {
  reset.hidden = true;
  setError();
  render();
}

function showSnapshot(snapshot) {
  ticketDraftsEnabled = snapshot.ticketDraftsEnabled === true;
  promptBox.maxLength = snapshot.inputLimits.promptMaxLength;
  if (snapshot.flowId) selectedFlow = snapshot.flowId;
  if (selectedFlow && !state.flows.some(flow => flow.id === selectedFlow)) selectedFlow = undefined;
  github.setAvailable(snapshot.githubEnabled === true);
  modeLabel.textContent = state.live ? "Codex · 规划" : "本地演示";
  reset.hidden = state.live;
  const pending = new Set(state.requests.filter(request => request.status === "pending").map(request => request.id));
  decisionView.retain(pending);
}

function beginPost() {
  reset.disabled = true;
  start.querySelector("button").disabled = true;
  detail.inert = true;
}

function finishPost() {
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
