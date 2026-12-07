function newComposerState() {
  return { version: 0, drafts: new Map(), histories: new Map() };
}

export function createWorkflowComposer(node, actionButton, start, promptBox, { post, refresh, rejectAuthentication, nextRequest, currentMember, canSubmit, visibleFlow }) {
  const submissions = document.querySelector("#workflow-submissions");
  const conversationActivity = document.querySelector("#conversation-activity");
  let composer = newComposerState();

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
    const actor = currentMember();
    if (scope !== composer || !actor || actor.id === "reviewer" || draft.sending || draft.flowId) return;
    const requestId = nextRequest();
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
    showWorkflowHistory(conversationActivity, visibleFlow());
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
    const member = currentMember();
    if (!canSubmit() || member?.id === "reviewer") return;
    if (!member || !globalThis.crypto?.randomUUID) {
      if (await post("/api/workflows", { prompt: promptBox.value })) start.reset();
      return;
    }
    if (!promptBox.value.trim()) return;
    const scope = composer;
    await sendSubmission(scope, scope.drafts.get(scope.version) ?? createSubmission(scope));
  });

  return {
    updateHistory: updateWorkflowHistories,
    clear() {
      composer = newComposerState();
      submissions.replaceChildren();
      submissions.hidden = true;
      showWorkflowHistory(conversationActivity);
      promptBox.value = "";
    },
  };
}
