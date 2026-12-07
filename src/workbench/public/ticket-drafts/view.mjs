import { createTicketReleaseControls } from "./release.mjs";

export function createTicketDraftView(node, { state, refresh, rejectAuthentication, nextRequest }) {
  const ticketDraftPanel = document.querySelector("#ticket-drafts");
  const ticketDraftSave = document.querySelector("#save-ticket-drafts");
  const ticketDraftQuery = document.querySelector("#query-ticket-draft");
  const ticketDraftFeedback = document.querySelector("#ticket-draft-feedback");
  const ticketDraftResult = document.querySelector("#ticket-draft-result");
  let ticketDraftsEnabled = false;
  let ticketDraftOwner;
  let ticketDraftRequest;
  const releaseRows = new Map();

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
    releaseRows.clear();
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
    releaseRows.clear();
    const batch = node("p", undefined, `批次 ${data.batchId} · 提交 ${data.revision}`);
    batch.style.overflowWrap = "anywhere";
    const list = node("ul");
    for (const ticket of data.tickets ?? [data.ticket]) {
      const item = node("li");
      item.style.overflowWrap = "anywhere";
      item.append(node("strong", undefined, ticket.id));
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
      const release = createTicketReleaseControls(node, requestRelease, data.batchId, ticket);
      releaseRows.set(ticket.id, release.update);
      item.append(release.controls);
      list.append(item);
    }
    ticketDraftResult.replaceChildren(batch, list);
  }

  function requestRelease(path, options, success) {
    return requestTicketDrafts(path, options, success, ({ tickets }) => {
      for (const ticket of tickets) releaseRows.get(ticket.id)?.(ticket);
    });
  }

  async function requestTicketDrafts(path, options, success, render = renderTicketDrafts) {
    const owner = ticketDraftOwner;
    if (!owner || state.memberReadState !== "ready") return;
    cancelTicketDraftRequest();
    const controller = new AbortController();
    const requestId = nextRequest();
    ticketDraftRequest = controller;
    const current = () => ticketDraftRequest === controller && ticketDraftOwner === owner;
    if (render === renderTicketDrafts) ticketDraftResult.replaceChildren();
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
      if (response.ok) render(data);
      ticketDraftFeedback.textContent = response.ok ? success ?? "" : data.error ?? "暂时无法处理工单草稿。";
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

  return {
    clear() {
      ticketDraftsEnabled = false;
      clearTicketDrafts();
    },
    update(snapshot) {
      ticketDraftsEnabled = snapshot.ticketDraftsEnabled === true;
    },
    render: renderTicketDraftAccess,
  };
}
