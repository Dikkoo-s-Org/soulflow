import type { Flow } from "./state.mts";

export function createConversationQueue(flows: readonly Flow[], limit: number,
  run: (flow: Flow, admitted?: boolean) => Promise<void>, interruptUnclaimed: (flow: Flow) => void) {
  const running = new Set<Promise<void>>();
  const launching = new Set<string>();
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
        if (atLimit()) break;
        if (flow.status !== "queued" || launching.has(flow.id) || retryTimers.has(flow.id)) continue;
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

  function atLimit() {
    // 暂停的对话让出执行位，仍计入同时保留的对话总数。
    return launching.size - parked.size >= limit || launching.size >= limit * 2;
  }

  return {
    atLimit,
    // 回调存在表示队列开放，回调结果只决定当前能否启动。
    isOpen: () => allowQueuedLaunch !== undefined,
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
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      retryCounts.clear();
    },
    settled: () => Promise.allSettled(running),
  };
}
