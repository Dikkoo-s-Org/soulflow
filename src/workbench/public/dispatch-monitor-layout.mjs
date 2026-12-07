import { accountLabel } from "./account-assignment.mjs";
import { codeActive, codeStages, jobKey, labels, stageFor, stageLabel } from "./dispatch-monitor-stages.mjs";
import { remoteJobStatus, remoteProgress } from "./remote-workers.mjs";

export function createMonitorLayout(node, { dialog, topology, work, links, openDetail }) {
  function topologyNode(kind, id, title, subtitle, description, state) {
    const button = node("button", "monitor-node");
    button.type = "button";
    button.dataset.kind = kind;
    button.dataset.state = state;
    button.setAttribute("aria-haspopup", "dialog");
    const icon = node("span", kind === "hub" ? "monitor-node-icon brand-mark" : "monitor-node-icon", kind === "hub" ? "✦" : "");
    icon.setAttribute("aria-hidden", "true");
    const text = node("span", "monitor-node-text");
    text.append(node("strong", "", title), node("span", "monitor-node-subtitle", subtitle));
    if (description) text.append(node("span", "monitor-node-note", description));
    button.append(icon, text);
    const name = { hub: "调度器", device: "设备", agent: "Agent", job: "工单" }[kind];
    button.dataset.nodeKey = `${kind}/${id}`;
    button.addEventListener("click", () => openDetail({ kind: name, id, title }));
    return button;
  }

  function render({ localCodex, overview: items }, { hosts, jobs, bySession, codeAttempts, deviceStates }) {
    const selectedKey = topology.contains(document.activeElement) || work.contains(document.activeElement)
      ? document.activeElement.dataset.nodeKey : undefined;
    const { active: localActive, capacity: localCapacity, queued: localQueued } = localCodex ?? {};
    const hasLocalCapacity = Number.isFinite(localActive) && Number.isFinite(localCapacity) && Number.isFinite(localQueued);
    const localSlots = hasLocalCapacity ? `本机 Codex · 占用 ${localActive}/${localCapacity}` : "本机执行位未知";
    const localWait = hasLocalCapacity ? `空位 ${Math.max(0, localCapacity - localActive)} · 排队 ${localQueued}` : "";
    const hub = topologyNode("hub", "", "souflow", localSlots, localWait, "idle");
    const machines = node("div", "monitor-machines");
    const routes = [];
    for (const host of hosts) {
      const group = node("div", "monitor-machine");
      const remoteStates = { online: host.communicating ? "局域网在线 · 近期收发" : "局域网在线 · 空闲",
        pending: "待接入", offline: "局域网离线" };
      const state = host.onHost ? `本机 · 连接器${host.status === "online" ? "在线" : "离线"}`
        : host.kind === "local" ? "本机" : remoteStates[host.status];
      const { slots, count } = host;
      let capacity = "执行位未知";
      if (host.status === "offline") {
        capacity = "离线";
      } else if (host.status === "online" && Number.isFinite(slots) && Number.isFinite(count)) {
        capacity = `占用 ${count}/${slots} · 空位 ${Math.max(0, slots - count)}`;
      }
      const device = topologyNode("device", host.id ?? host.name, host.name, `执行设备 · ${capacity}`, state, "idle");
      const agents = node("div", "monitor-agents");
      const running = host.animateLink || host.active.some(session => !session.linkState && session.status === "running");
      routes.push({ from: hub, to: device, state: running ? "running" : "idle", trunk: true });
      for (const session of host.active) {
        const remoteJob = !!session.linkState;
        const title = remoteJob ? "设备工单"
          : session.threadId ? `Codex Agent · …${session.threadId.slice(-8)}` : "Codex Agent";
        const stage = stageFor(jobs.get(jobKey(session)), session);
        const task = [session.ticketId, session.task].filter(Boolean).join(" · ");
        const agent = topologyNode(remoteJob ? "job" : "agent", session.id, title, task,
          remoteJob ? session.label : `${labels[stage]} · ${accountLabel(session)}`, session.status);
        const routeState = remoteJob ? session.linkState : session.status;
        routes.push({ from: device, to: agent, state: routeState });
        agents.append(agent);
      }
      if (!host.active.length) agents.append(node("p", "monitor-idle", host.kind === "remote" ? "暂无执行中工单" : "暂无活动 Agent"));
      group.append(device, agents);
      machines.append(group);
    }
    topology.replaceChildren(hub, machines);
    links.setRoutes(routes);
    const deliveries = codeAttempts.map(job => {
      const row = node("li");
      const title = `GitHub #${job.issue} · ${job.name}`;
      const button = node("button", "monitor-job");
      button.type = "button";
      button.dataset.state = codeActive.has(job.state) ? "running" : job.state === "tested" ? "completed" : "failed";
      button.dataset.nodeKey = `job/${job.id}`;
      button.setAttribute("aria-haspopup", "dialog");
      button.append(node("strong", "", title), node("span", "monitor-badge", codeStages[job.state]));
      button.addEventListener("click", () => openDetail({ kind: "工单", id: job.id, title }));
      row.append(button);
      return row;
    });
    work.replaceChildren(...deliveries, ...items.map(job => {
      const row = node("li");
      if (job.deviceId) {
        const title = `文件核验 · ${job.deviceName}`;
        const button = node("button", "monitor-job");
        button.type = "button";
        button.dataset.state = job.status;
        button.dataset.nodeKey = `job/${job.id}`;
        button.setAttribute("aria-haspopup", "dialog");
        button.append(node("strong", "", title), node("span", "monitor-badge", remoteJobStatus({ ...job, deviceStatus: deviceStates.get(job.deviceId) })),
          node("span", "monitor-meta", remoteProgress(job)));
        button.addEventListener("click", () => openDetail({ kind: "工单", id: job.id, title }));
        row.append(button);
        return row;
      }
      const session = bySession.get(jobKey(job));
      const state = stageFor(job, session);
      const button = node("button", "monitor-job");
      button.type = "button";
      button.dataset.state = state;
      button.dataset.nodeKey = `job/${jobKey(job)}`;
      button.setAttribute("aria-haspopup", "dialog");
      button.append(node("strong", "", `${job.ticketId} · ${job.task}`), node("span", "monitor-badge", stageLabel(state, job)));
      if (state === "dependencies") button.append(node("span", "monitor-meta", job.waitingOn.join("、")));
      if (job.accountAssignment) button.append(node("span", "monitor-meta", accountLabel(job)));
      button.addEventListener("click", () => openDetail({ kind: "工单", id: jobKey(job), title: `${job.ticketId} · ${job.task}` }));
      row.append(button);
      return row;
    }));
    if (!items.length && !deliveries.length) work.append(node("li", "monitor-empty", "暂无已派发工单。"));
    if (selectedKey) [...dialog.querySelectorAll("[data-node-key]")].find(item => item.dataset.nodeKey === selectedKey)?.focus();
  }

  return {
    render,
    restoreFocus(key) {
      const match = [...dialog.querySelectorAll("[data-node-key]")].find(item => item.dataset.nodeKey === key);
      (match ?? topology.querySelector("button"))?.focus();
    },
  };
}
