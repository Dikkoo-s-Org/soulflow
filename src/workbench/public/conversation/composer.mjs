function newComposerState() {
  return { version: 0, drafts: new Map(), histories: new Map() };
}

function sameMember(left, right) {
  if (!left || !right) return !left && !right;
  return left.id === right.id && left.login === right.login;
}

export function createWorkflowComposer(node, actionButton, start, promptBox, {
  post, refresh, rejectAuthentication, rejectWrite, nextRequest, currentMember, canSubmit, visibleFlow, workflowAdmission = () => false,
}) {
  const submissions = document.querySelector("#workflow-submissions");
  const discussion = document.querySelector("#discussion-only");
  const conversationActivity = document.querySelector("#conversation-activity");
  let composer = newComposerState();
  // 渲染缓存仅保存在内存中，避免把活动原文写入页面属性。
  const historyKeys = new WeakMap();

  promptBox.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing && !event.shiftKey) {
      event.preventDefault();
      start.requestSubmit();
    }
  });
  function draftInput() {
    return { prompt: promptBox.value, ...(discussion.checked ? { mode: "discussion" } : {}) };
  }

  function clearSent(scope, version) {
    if (scope !== composer || scope.version !== version) return;
    promptBox.value = "";
    discussion.checked = false;
    scope.version += 1;
  }

  function createSubmission(scope, member) {
    const row = node("li");
    const status = node("p");
    status.setAttribute("role", "status");
    status.tabIndex = -1;
    const history = node("details", "history project-context");
    history.hidden = true;
    history.append(node("summary", "", "活动与等待时间"), node("div"));
    history.addEventListener("toggle", updateWorkflowHistories);
    const draft = {
      ...draftInput(), version: scope.version, requestId: crypto.randomUUID(), status, history,
      actor: member ? { id: member.id, login: member.login } : undefined,
    };
    const retry = actionButton("重试", "", () => void sendSubmission(scope, draft));
    draft.prefix = draft.mode === "discussion" ? "只讨论 · " : "";
    draft.label = `${draft.prefix}「${draft.prompt.slice(0, 48)}」`;
    retry.setAttribute("aria-label", `重试发送：${draft.label}`);
    retry.hidden = true;
    draft.retry = retry;
    row.append(status, retry, history);
    submissions.append(row);
    submissions.hidden = false;
    scope.drafts.set(draft.version, draft);
    return draft;
  }

  async function sendSubmission(scope, draft) {
    const actor = draft.actor;
    const current = () => scope === composer && sameMember(actor, currentMember());
    if (!current() || actor?.id === "reviewer" || draft.sending || draft.flowId) return;
    if (!actor && (!canSubmit() || !workflowAdmission())) {
      draft.status.textContent = `${draft.label}暂时无法重试。受理服务恢复后可重试原请求。`;
      return;
    }
    const requestId = nextRequest();
    draft.sending = true;
    draft.retry.setAttribute("aria-disabled", "true");
    draft.status.textContent = `正在发送${draft.label}…`;
    try {
      const response = await fetch("/api/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: draft.prompt, requestId: draft.requestId, mode: draft.mode }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!current()) return;
      if (response.status === 401) {
        rejectAuthentication(requestId);
        if (!current()) return;
      }
      if (response.status === 403) rejectWrite(requestId);
      const receipt = await response.json();
      if (!current()) return;
      if (![200, 202].includes(response.status)) throw Error(receipt.error);
      if (typeof receipt.flowId !== "string" || !receipt.flowId
        || (receipt.requestId !== undefined && receipt.requestId !== draft.requestId)
        || (receipt.member && !sameMember(receipt.member, actor))) throw Error();

      // 旧版成功响应可能带整页快照。只取回执 ID，轮询负责更新工作台数据。
      draft.flowId = receipt.flowId;
      draft.status.textContent = `${draft.prefix}已受理 · ${draft.flowId}`;
      if (document.activeElement === draft.retry) draft.status.focus({ preventScroll: true });
      draft.retry.hidden = true;
      if (actor) showWorkflowHistory(draft.history, draft.flowId, draft);
      if (promptBox.value === draft.prompt) clearSent(scope, draft.version);
      void refresh();
    } catch (error) {
      if (!current()) return;
      const reason = error instanceof Error && error.message && !["TimeoutError", "AbortError", "TypeError", "SyntaxError"].includes(error.name)
        ? error.message : "未能确认受理回执。";
      draft.status.textContent = `${draft.label}${reason}可重试原请求。`;
      draft.retry.hidden = false;
    } finally {
      draft.sending = false;
      draft.retry.removeAttribute("aria-disabled");
    }
  }

  function updateWorkflowHistories() {
    const member = currentMember();
    showWorkflowHistory(conversationActivity, member ? visibleFlow() : undefined);
    if (!member) return;
    for (const draft of composer.drafts.values()) {
      if (draft.flowId && sameMember(draft.actor, member)) showWorkflowHistory(draft.history, draft.flowId, draft);
    }
  }

  function showWorkflowHistory(panel, flowId, draft) {
    const body = panel.lastElementChild;
    if (!body) return;
    panel.hidden = !flowId;
    if (panel.dataset.flow !== (flowId ?? "")) {
      panel.dataset.flow = flowId ?? "";
      panel.open = false;
      historyKeys.delete(body);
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
          if (!historyKeys.has(body)) body.replaceChildren();
          body.append(node("p", "workflow-history-error muted", "暂时无法读取工作台活动，正在重试。"));
        }
        return;
      }
      body.querySelector(".workflow-history-error")?.remove();
      renderWorkflowHistory(body, flowId, result, draft);
    });
  }

  function describeWorkflowFinish({ kind, details }) {
    const state = details?.status ?? details?.outcome;
    if (kind !== "flow.finished" || !["failed", "interrupted"].includes(state)) return "";
    // 旧记录可能没有阶段信息，不能用相邻活动推断本次失败发生在哪一阶段。
    const phase = ["调研", "需求澄清", "技术选型", "开发文档", "拆单"].includes(details.phase)
      ? `${details.phase}阶段 · ` : "";
    if (details.reconciliation === "start-unconfirmed") {
      return `${phase}启动尚未确认。请维护者核对原尝试编号和时间，确认前不要重复启动。`;
    }
    switch (details.reason) {
      case "before-claim-failed":
        return `${phase}领取前未能启动。请联系维护者核对启动条件，条件恢复后由原提交者从原需求继续。`;
      case "execution-failed":
        return `${phase}执行失败。请联系维护者核对执行记录。`;
      case "missing-output":
        return `${phase}未取得预期结果。请联系维护者核对结果生成情况。`;
      case "invalid-json":
        return `${phase}结果格式无法解析。请联系维护者核对输出格式。`;
      case "output-too-long":
        return `${phase}输出超过长度限制。请联系维护者核对长度限制。`;
      case "restart":
        return `${phase}工作台重启，规划中断。请查看活动记录并联系维护者核对。`;
      default:
        return `${phase}原因尚不明确。请查看活动记录并联系维护者核对。`;
    }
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

  function renderWorkflowHistory(body, flowId, { events, serverTime }, draft) {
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
    if (draft && label) {
      const text = `${draft.prefix}${label} · ${flowId}`;
      if (draft.status.textContent !== text) draft.status.textContent = text;
    }

    const waiting = [];
    if (queued) waiting.push(`首次入队至实际开始：${duration(queued.time, started?.time)}`);
    for (const [id, card] of cards) waiting.push(`决策卡 ${id} 发出至确认：${duration(card.start, card.end)}`);
    const entries = ordered.map(({ event, time, stage: eventStage }) => {
      const finished = event.kind === "flow.finished";
      // 结束事件只展示已知状态和固定说明，原因、输出及其他任意文本不进入视图。
      const fields = finished ? ["status", "outcome"] : ["decisionId", "cardId", "requestId", "issue", "issueNumber", "issues", "issueNumbers",
        "jobId", "pr", "pullRequest", "action", "status", "result", "outcome"];
      const details = fields.flatMap(field => {
        const value = event.details?.[field];
        if (finished && !["ready", "failed", "interrupted", "reset", "uncertain", "needs-reconciliation"].includes(value)) return [];
        const values = [value].flat().filter(item => ["string", "number", "boolean"].includes(typeof item));
        return values.length ? [`${field}=${values.join("、")}`] : [];
      });
      const mode = event.kind === "request.submitted" && event.details?.mode;
      const text = [activityLabels[eventStage], event.kind, mode === "discussion" ? "只讨论" : mode === "normal" ? "普通委托" : "",
        finished ? undefined : event.subject,
        event.attemptId, ...details, describeWorkflowFinish(event)].filter(Boolean).join(" · ");
      return { time, text };
    });
    const key = JSON.stringify([flowId, label, entries, waiting]);
    if (historyKeys.get(body) === key) return;
    const rows = node("ol");
    for (const { time, text } of entries) {
      const row = node("li");
      const stamp = node("time", "", new Date(time).toLocaleString("zh-CN"));
      stamp.dateTime = new Date(time).toISOString();
      row.append(stamp, document.createTextNode(` · ${text}`));
      rows.append(row);
    }
    const source = node("p", "muted", "来源为本机工作台活动记录。进行中的时长截至服务端响应时间。");
    body.replaceChildren(source, node("p", "", `${flowId} · ${label ?? "状态待核对"}`),
      ...waiting.map(text => node("p", "", text)), rows.childElementCount ? rows : node("p", "muted", "暂无带时间的活动记录。"));
    historyKeys.set(body, key);

    function duration(start, end) {
      if (end !== undefined) return `${(end - start) / 1_000} 秒`;
      if (!Number.isFinite(serverTime)) return "进行中";
      return `进行中 · ${Math.max(0, serverTime - start) / 1_000} 秒`;
    }
  }

  promptBox.addEventListener("input", () => { composer.version += 1; });
  discussion.addEventListener("change", () => { composer.version += 1; });
  conversationActivity.addEventListener("toggle", updateWorkflowHistories);
  start.addEventListener("submit", async event => {
    event.preventDefault();
    const member = currentMember();
    if (!canSubmit() || member?.id === "reviewer") return;
    const scope = composer;
    const draft = scope.drafts.get(scope.version);
    if (draft) {
      await sendSubmission(scope, draft);
      return;
    }
    if ((!member && !workflowAdmission()) || !globalThis.crypto?.randomUUID) {
      const version = scope.version;
      if (await post("/api/workflows", draftInput())) clearSent(scope, version);
      return;
    }
    if (!promptBox.value.trim()) return;
    await sendSubmission(scope, createSubmission(scope, member));
  });

  return {
    updateHistory: updateWorkflowHistories,
    clear() {
      composer = newComposerState();
      submissions.replaceChildren();
      submissions.hidden = true;
      showWorkflowHistory(conversationActivity);
      promptBox.value = "";
      discussion.checked = false;
    },
  };
}
