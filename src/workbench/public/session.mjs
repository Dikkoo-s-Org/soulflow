export function createWorkbenchSession({ clearMemberState, showSnapshot, showUnauthorized, render, setError, hasActionError, beginPost, finishPost }) {
  const state = {
    requests: [], flows: [], dispatches: [], issuePlans: [], deliveryReviews: [],
    answerMaxLength: undefined, planMaxLength: undefined, acceptanceNoteMaxLength: undefined,
    live: false, member: undefined, memberReadState: "loading", active: 0,
  };
  let busy = false;
  let cycle = 0;
  let poll;
  let refreshing = 0;
  let requestNumber = 0;
  let latestResponse = 0;
  let deniedThrough = 0;
  let rejectedPoll;

  function later() {
    clearTimeout(poll);
    const { active, flows, requests, issuePlans, dispatches } = state;
    const waitingForWork = active > 0 || flows.some(flow => flow.status === "running")
      || requests.some(request => request.status === "submitted")
      || issuePlans.some(item => ["selecting", "reviewing", "authorizing"].includes(item.status))
      || dispatches.some(run => ["preparing", "running", "waiting"].includes(run.status));
    poll = setTimeout(() => void refresh(), waitingForWork ? 400 : 1500);
  }

  function acceptResponse(requestId) {
    if (requestId <= latestResponse) return false;
    latestResponse = requestId;
    return true;
  }

  function rejectAuthentication(requestId, fromPoll = false) {
    if (!acceptResponse(requestId)) return;
    // 只丢弃身份失效前已发出的同一成员快照，其他成员可用自己的快照进入。
    if (fromPoll) rejectedPoll = { through: requestNumber, member: state.member?.login ?? state.member?.id ?? rejectedPoll?.member };
    else cycle += 1;
    clearMemberState();
    Object.assign(state, { memberReadState: "unauthorized", member: undefined, requests: [], flows: [], dispatches: [],
      issuePlans: [], deliveryReviews: [], active: 0 });
    showUnauthorized();
  }

  function rejectWrite(requestId) {
    if (!acceptResponse(requestId)) return false;
    // 写入被拒时保留会话和输入。只由拒绝后发起的读取恢复任务证据和操作入口。
    deniedThrough = requestNumber;
    state.flows = state.flows.map(({ preparationUsage: _usage, ...flow }) => flow);
    Object.assign(state, { issuePlans: [], deliveryReviews: [], requests: [], denied: true });
    render();
    return true;
  }

  function applySnapshot(snapshot, requestId) {
    if (!snapshot.requests) return;
    const { member, memberReadState } = state;
    const nextMember = snapshot.member;
    const sameMember = member?.login === nextMember?.login && member?.id === nextMember?.id;
    if (sameMember && requestId <= deniedThrough) return;
    if (memberReadState === "ready" && !sameMember) {
      rejectedPoll = { through: requestNumber, member: member?.login ?? member?.id };
      clearMemberState();
    } else {
      // 已应用的新快照提高了响应序号，先前的同成员快照仍会被序号拦下。
      rejectedPoll = undefined;
    }
    const flows = snapshot.flows ?? [];
    Object.assign(state, {
      member: nextMember, memberReadState: "ready", answerMaxLength: snapshot.inputLimits.answerMaxLength,
      planMaxLength: snapshot.planMaxLength, requests: snapshot.requests,
      flows, denied: false,
      dispatches: snapshot.dispatches ?? [], issuePlans: snapshot.issuePlans ?? [], deliveryReviews: snapshot.deliveryReviews ?? [],
      live: snapshot.mode === "codex", acceptanceNoteMaxLength: snapshot.acceptanceNoteMaxLength,
      active: snapshot.active ?? 0,
    });
    showSnapshot(snapshot);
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
      if (response.status === 401 || response.status === 403) {
        rejectAuthentication(requestId, true);
        return;
      }
      if (!response.ok) throw Error();
      const snapshot = await response.json();
      if (revision !== cycle) return;
      if (rejectedPoll && requestId <= rejectedPoll.through
        && (snapshot.member?.login ?? snapshot.member?.id) === rejectedPoll.member) return;
      if (!acceptResponse(requestId)) return;
      applySnapshot(snapshot, requestId);
      if (!hasActionError()) setError();
      render();
    } catch {
      if (revision !== cycle || requestId <= latestResponse) return;
      if (state.memberReadState === "loading" || state.memberReadState === "retrying") {
        // 首次读取失败后，较早发出的轮询不能恢复身份。
        acceptResponse(requestId);
        state.memberReadState = "retrying";
      }
      if (!hasActionError()) setError("无法读取会话提问，请重新加载页面。");
      if (!state.requests.length) render();
    } finally {
      refreshing -= 1;
    }
  }

  async function post(path, answers, owns = () => true) {
    if (busy) return;
    busy = true;
    cycle += 1;
    const requestId = ++requestNumber;
    beginPost();
    try {
      const options = answers ? {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(answers),
      } : { method: "POST" };
      const response = await fetch(path, options);
      if (response.status === 401) {
        rejectAuthentication(requestId);
        return false;
      }
      if (response.status === 403) {
        if (!rejectWrite(requestId)) return false;
        const denied = await response.json().catch(() => undefined);
        if (requestId === latestResponse && owns()) setError(denied?.error || "当前操作未获授权。", true);
        return false;
      }
      const snapshot = await response.json();
      if (!acceptResponse(requestId)) return false;
      applySnapshot(snapshot, requestId);
      // 应用快照可能切换成员，更新提示前需要再次确认操作归属。
      if (owns()) setError(response.ok ? "" : snapshot.error, !response.ok);
      return response.ok;
    } catch {
      if (requestId > latestResponse && owns()) setError("发送失败，请刷新页面核对答复状态。", true);
      return false;
    } finally {
      busy = false;
      finishPost();
      later();
    }
  }

  return { state, refresh, post, rejectAuthentication, rejectWrite, nextRequest: () => ++requestNumber };
}
