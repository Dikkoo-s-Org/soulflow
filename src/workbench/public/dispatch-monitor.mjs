import { createCodeComparison } from "./code-session-comparison.mjs";
import { createDispatchLinks } from "./dispatch-links.mjs";
import { createMonitorDetail } from "./dispatch-monitor-detail.mjs";
import { createMonitorLayout } from "./dispatch-monitor-layout.mjs";
import { codeActive, codeStages, jobKey } from "./dispatch-monitor-stages.mjs";
import { createRemoteWorkers, remoteTopologyJobs } from "./remote-workers.mjs";

const pollMs = 1500;
// 最近通信覆盖两个调度状态轮询周期，避免一次刷新间隔就让连线停下。
const remoteActivityMs = 2 * pollMs;

export function createMonitorView(node, selectFlow, onViewChange) {
  const dialog = document.querySelector("#monitor-dialog");
  const connection = document.querySelector("#monitor-link");
  const topology = document.querySelector("#monitor-topology");
  const work = document.querySelector("#monitor-work");
  const renderCodeComparison = createCodeComparison(node, work, jobKey);
  const links = createDispatchLinks(document.querySelector("#monitor-map"), document.querySelector("#monitor-connections"));
  const remoteWorkers = createRemoteWorkers(node);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let visible = false;
  let timer;
  let activityTimer;
  let latestData;
  let generation = 0;
  let rendered;

  const detail = createMonitorDetail(node, flowId => {
    setActive(false);
    selectFlow(flowId);
  }, key => {
    if (visible) layout.restoreFocus(key);
  });
  const layout = createMonitorLayout(node, { dialog, topology, work, links, openDetail: detail.open });

  function render(data) {
    latestData = data;
    clearTimeout(activityTimer);
    const at = Date.now();
    const foreground = document.visibilityState === "visible";
    let nextExpiry = Infinity;
    remoteWorkers(data.remote);
    const deviceStates = new Map(data.remote?.devices.map(device => [device.id, device.status]));
    const remoteJobs = (data.remote?.jobs ?? []).map(job => ({ ...job, deviceStatus: deviceStates.get(job.deviceId) }));
    const codeDevices = new Map((data.codeWorkers?.devices ?? []).map(device => [device.id, device]));
    const primaryDevice = [...codeDevices.values()].find(device => device.local);
    const primaryHost = primaryDevice && data.hosts.find(host => host.kind === "local");
    const codeAttempts = data.codeWorkers?.attempts ?? [];
    renderCodeComparison(codeAttempts, data.jobs, data.codeWorkers?.codexComparisons);
    const codeActivityMs = data.codeWorkers?.activityMs ?? remoteActivityMs;
    const remote = (data.remote?.devices ?? []).map(device => {
      const code = codeDevices.get(device.id);
      const status = code ? (code.online ? "online" : "offline") : device.status;
      const assigned = codeAttempts.filter(item => item.device === device.id);
      const expiresAt = Math.max((device.lastSeen ?? -Infinity) + remoteActivityMs,
        ...assigned.map(item => item.updatedAt + codeActivityMs));
      const communicating = status === "online" && expiresAt > at;
      if (communicating) nextExpiry = Math.min(nextExpiry, expiresAt);
      const animateLink = communicating && foreground && !reducedMotion.matches;
      const codeJobs = assigned.filter(item => codeActive.has(item.state)).map(item => ({
        id: item.id, ticketId: `#${item.issue}`, task: "开发与测试", label: codeStages[item.state],
        status: status === "online" ? "running" : "waiting",
        linkState: animateLink && item.updatedAt + codeActivityMs > at ? "running" : "idle",
      }));
      const onHost = primaryDevice?.id === device.id ? primaryHost : undefined;
      return {
        id: device.id, name: device.name, kind: "remote", status, communicating, animateLink, onHost: !!onHost,
        slots: code?.slots, count: code?.count,
        active: [...(onHost?.active ?? []), ...remoteTopologyJobs(remoteJobs, device.id, animateLink), ...codeJobs],
        recent: [],
      };
    });
    if (foreground && Number.isFinite(nextExpiry)) activityTimer = setTimeout(() => render(data), nextExpiry - at);
    const hosts = [...data.hosts.filter(host => host !== primaryHost), ...remote];
    const onlineHosts = hosts.filter(host => host.kind === "local" || host.onHost || host.status === "online");
    const agentCount = data.hosts.reduce((sum, host) => sum + host.active.length, 0) +
      codeAttempts.filter(item => item.state === "started" && codeDevices.get(item.device)?.online).length;
    const online = `${onlineHosts.length} 台设备在线 · ${agentCount} 个活动 Agent`;
    if (connection.textContent !== online) connection.textContent = online;
    dialog.dataset.connection = "online";
    links.setOnline(true);
    const key = JSON.stringify([hosts, data.jobs, remoteJobs, codeAttempts, data.localCodex]);
    if (rendered === key) return;
    rendered = key;
    const entries = field => data.hosts.flatMap(host => host[field].map(session => ({
      session, host: host.name, hostId: host === primaryHost ? primaryDevice.id : host.id ?? host.name,
    })));
    const rows = entries("active");
    const history = entries("recent");
    const jobs = new Map(data.jobs.map(job => [jobKey(job), job]));
    const bySession = new Map([...history.toReversed(), ...rows].filter(item => item.session.ticketId)
      .map(item => [jobKey(item.session), item.session]));
    layout.render(data, { hosts, jobs, bySession, codeAttempts, deviceStates });
    detail.update({ rows, history, jobs, bySession, remoteJobs, codeAttempts });
  }

  async function refresh(id) {
    try {
      const response = await fetch("/api/dispatch-status", { signal: AbortSignal.timeout(3000) });
      if (!visible || id !== generation) return;
      if (response.status === 401 || response.status === 403) {
        clearState();
        throw Error();
      }
      if (!response.ok) throw Error();
      const data = await response.json();
      if (visible && id === generation) render(data);
    } catch {
      if (visible && id === generation) {
        latestData = undefined;
        clearTimeout(activityTimer);
        dialog.dataset.connection = "offline";
        links.setOnline(false);
        connection.textContent = rendered ? "连接中断 · 下方为最后一次读取的状态" : "无法连接本机 souflow，正在重试";
      }
    }
    if (visible && id === generation) timer = setTimeout(() => void refresh(id), pollMs);
  }

  function updateRemoteMotion() {
    if (visible && latestData) render(latestData);
  }

  reducedMotion.addEventListener("change", updateRemoteMotion);
  document.addEventListener("visibilitychange", () => {
    updateRemoteMotion();
    if (visible && document.visibilityState === "visible") {
      clearTimeout(timer);
      void refresh(++generation);
    }
  });

  function setActive(active) {
    if (visible === active) return;
    visible = active;
    ++generation;
    if (visible) {
      connection.textContent = "正在读取调度状态…";
      dialog.dataset.connection = "loading";
      links.show();
      void refresh(generation);
    } else {
      clearTimeout(timer);
      clearTimeout(activityTimer);
      latestData = undefined;
      detail.close();
      links.hide();
      links.setOnline(false);
    }
    onViewChange();
  }

  function clearState() {
    remoteWorkers.invalidate();
    renderCodeComparison();
    latestData = rendered = undefined;
    detail.clear();
    topology.replaceChildren();
    work.replaceChildren();
    connection.textContent = "";
  }
  return {
    get visible() { return visible; },
    setActive,
    bindTabs(views, select, canDispatch) {
      for (const [name, { tab }] of Object.entries(views)) {
        tab.addEventListener("click", () => select(name));
        tab.addEventListener("keydown", event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) || !canDispatch()) return;
          event.preventDefault();
          const next = event.key === "Home" ? "dispatch" : event.key === "End" ? "optimize" : name === "dispatch" ? "optimize" : "dispatch";
          select(next);
          views[next].tab.focus();
        });
      }
    },
    invalidate() {
      setActive(false);
      clearState();
    },
  };
}
