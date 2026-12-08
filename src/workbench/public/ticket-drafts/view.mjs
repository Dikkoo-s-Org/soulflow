import { createTicketReleaseControls } from "./release.mjs";

const releaseStatuses = new Set([
  "needs-evidence", "awaiting-approval", "awaiting-launch", "waiting-dependency", "reviewing",
  "eligible", "running", "ready", "failed", "blocked",
]);
const artifactReviews = new Set(["accepted", "rejected", "invalid"]);

function readReleaseRows(tickets) {
  if (!Array.isArray(tickets) || tickets.length === 0) return;
  const rows = new Map();
  for (const row of tickets) {
    if (!row || typeof row.id !== "string" || !row.id || rows.has(row.id)
      || !releaseStatuses.has(row.status) || !Array.isArray(row.waitingOn)
      || row.waitingOn.some(id => typeof id !== "string" || !id)
      || (row.artifactReview !== undefined && !artifactReviews.has(row.artifactReview))
      || (row.problem !== undefined && typeof row.problem !== "string")
      || (row.finding !== undefined && typeof row.finding?.summary !== "string")) return;
    rows.set(row.id, row);
  }
  for (const row of rows.values()) {
    if (row.waitingOn.some(id => !rows.has(id))) return;
  }
  return rows;
}

export function createTicketDraftView(node, { state, refresh, rejectAuthentication, nextRequest }) {
  const ticketDraftPanel = document.querySelector("#ticket-drafts");
  const ticketDraftSave = document.querySelector("#save-ticket-drafts");
  const ticketDraftQuery = document.querySelector("#query-ticket-draft");
  const ticketDraftFeedback = document.querySelector("#ticket-draft-feedback");
  const ticketDraftResult = document.querySelector("#ticket-draft-result");
  let ticketDraftsEnabled = false;
  let ticketDraftOwner;
  let ticketDraftRequest;
  let renderedBatch;
  const releaseRows = new Map();

  function clearTicketDraftResult() {
    renderedBatch = undefined;
    releaseRows.clear();
    ticketDraftResult.replaceChildren();
  }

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
    clearTicketDraftResult();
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
    const tickets = data.tickets ?? [data.ticket];
    const batch = {
      id: data.batchId,
      owner: data.owner,
      complete: Array.isArray(data.tickets),
      ticketIds: new Set(tickets.flatMap(ticket => [ticket.id, ...ticket.dependsOn])),
    };
    renderedBatch = batch;
    const heading = node("p", undefined, `批次 ${data.batchId} · 提交 ${data.revision}`);
    heading.style.overflowWrap = "anywhere";
    const list = node("ul");
    for (const ticket of tickets) {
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
      const requestRelease = (path, options, success) =>
        requestTicketDrafts(path, options, success, { batch, ticketId: ticket.id });
      const release = createTicketReleaseControls(node, requestRelease, batch.id, ticket);
      releaseRows.set(ticket.id, release.update);
      item.append(release.controls);
      list.append(item);
    }
    ticketDraftResult.replaceChildren(heading, list);
  }

  function applyReleaseReceipt(data, { batch, ticketId }, ok) {
    if (data?.owner !== batch.owner || data.batchId !== batch.id) return false;
    if (!ok && typeof data.error !== "string") return false;
    const rows = readReleaseRows(data.tickets);
    if (!rows?.has(ticketId) || (batch.complete && rows.size !== batch.ticketIds.size)) return false;
    for (const id of batch.ticketIds) {
      if (!rows.has(id)) return false;
    }
    if (ok) {
      for (const [id, update] of releaseRows) update(rows.get(id));
    } else {
      releaseRows.get(ticketId)?.(rows.get(ticketId));
    }
    return true;
  }

  async function requestTicketDrafts(path, options, success, release) {
    const owner = ticketDraftOwner;
    if (!owner || state.memberReadState !== "ready") return;
    if (release && (release.batch !== renderedBatch || release.batch.owner !== owner || !releaseRows.has(release.ticketId))) return;
    cancelTicketDraftRequest();
    const controller = new AbortController();
    const requestId = nextRequest();
    ticketDraftRequest = controller;
    const current = () => ticketDraftRequest === controller && ticketDraftOwner === owner
      && (!release || release.batch === renderedBatch);
    if (!release) clearTicketDraftResult();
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
      if (!release && response.ok && data && data.owner !== owner) {
        rejectAuthentication(requestId);
        void refresh();
        return;
      }
      if (release) {
        const plainError = !response.ok && typeof data?.error === "string" && Object.keys(data).length === 1;
        if (!plainError && !applyReleaseReceipt(data, release, response.ok)) {
          ticketDraftFeedback.textContent = "暂时无法处理工单草稿，请重试。";
          if (response.ok && typeof data?.owner === "string" && data.owner.length > 0 && data.owner !== owner) {
            void refresh();
          }
          return;
        }
      } else if (response.ok) {
        renderTicketDrafts(data);
      }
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
      clearTicketDraftResult();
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
