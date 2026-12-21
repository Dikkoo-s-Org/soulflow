import type { Flow } from "./state.mts";

export function createConversationQueue(flows: readonly Flow[], limit: number,
  run: (flow: Flow, admitted?: boolean) => Promise<void>, interruptUnclaimed: (flow: Flow) => void) {
  const running = new Set<Promise<void>>();
  const launching = new Set<string>();
  // 受理同步落库，实际启动在微任务中进行。两者之间也必须占用同一个名额。
  const reserved = new Set<string>();
  const parked = new Set<string>();
  const managedLaunches = new Set<string>();
  const retryCounts = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let allowQueuedLaunch: (() => boolean) | undefined;
  let drainScheduled = false;

  function wakeQueued() {
    if (!allowQueuedLaunch || drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      if (!allowQueuedLaunch) return;
      for (const flow of flows) {
        if (atLimit() && !reserved.size) break;
        if (flow.status !== "queued" || launching.has(flow.id) || retryTimers.has(flow.id) || atLimit(flow.id)) continue;
        if (!allowQueuedLaunch()) break;
        launch(flow, true);
      }
    });
  }

  function retryBeforeClaim(flow: Flow) {
    const count = (retryCounts.get(flow.id) ?? 0) + 1;
    if (count < 3) {
      retryCounts.set(flow.id, count);
      retryTimers.set(flow.id, setTimeout(() => {
        retryTimers.delete(flow.id);
        wakeQueued();
      }, count * 250));
      return;
    }
    // 尚未领取，手动重试仍须经过共享执行位和持久化领取。
    retryCounts.delete(flow.id);
    try { interruptUnclaimed(flow); }
    finally { wakeQueued(); }
  }

  function launch(flow: Flow, admitted = false) {
    reserved.delete(flow.id);
    launching.add(flow.id);
    if (admitted) managedLaunches.add(flow.id);
    const operation = run(flow, admitted);
    running.add(operation);
    const settled = () => {
      running.delete(operation);
      launching.delete(flow.id);
      parked.delete(flow.id);
      managedLaunches.delete(flow.id);
      if (flow.status !== "queued") {
        retryCounts.delete(flow.id);
        wakeQueued();
      } else if (allowQueuedLaunch?.() && flows.includes(flow)) retryBeforeClaim(flow);
    };
    void operation.then(settled, settled);
  }

  function atLimit(flowId?: string) {
    // 预留任务启动时扣除自己的占位，其他任务仍须遵守执行上限和暂停任务总上限。
    const total = launching.size + reserved.size - (flowId && reserved.has(flowId) ? 1 : 0);
    return total - parked.size >= limit || total >= limit * 2;
  }

  return {
    atLimit,
    canAdmitNow: () => allowQueuedLaunch && !atLimit() && allowQueuedLaunch(),
    reserve(flowId: string) { reserved.add(flowId); },
    clearReservations: () => reserved.clear(),
    launch,
    managesAdmission: (id: string) => managedLaunches.has(id),
    wakeQueued,
    setParked(flowId: string | undefined, waiting: boolean) {
      if (flowId && launching.has(flowId)) {
        if (waiting) parked.add(flowId);
        else parked.delete(flowId);
      }
      if (waiting) wakeQueued();
    },
    openQueue(canLaunch: () => boolean) {
      allowQueuedLaunch = canLaunch;
      wakeQueued();
    },
    closeQueue() {
      allowQueuedLaunch = undefined;
      reserved.clear();
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      retryCounts.clear();
    },
    settled: () => Promise.allSettled(running),
  };
}
