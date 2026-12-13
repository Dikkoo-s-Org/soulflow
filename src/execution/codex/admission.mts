import type { CodexAttempt, CodexOutcome } from "./attempt.mts";

type Entry = { start(): void; close(): void };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export function createCodexAdmission(capacity: number) {
  const pending = new Map<string | symbol, Set<Entry>>();
  const active = new Set<Entry>();
  const entries = new Set<Entry>();
  const activeByGroup = new Map<string | symbol, number>();
  let lastGroup: string | symbol | undefined;
  let closed = false;

  function drain() {
    while (!closed && active.size < capacity && pending.size) {
      let next: [string | symbol, Set<Entry>] | undefined;
      // 优先给占位较少的对话，同一对话按提交顺序取任务。
      for (const candidate of pending) {
        const load = activeByGroup.get(candidate[0]) ?? 0;
        const selectedLoad = next ? activeByGroup.get(next[0]) ?? 0 : Infinity;
        if (load < selectedLoad || (load === selectedLoad && next?.[0] === lastGroup && candidate[0] !== lastGroup)) {
          next = candidate;
        }
      }
      if (!next) return;
      const [group, queue] = next;
      const entry = queue.values().next().value;
      if (!entry) return;
      queue.delete(entry);
      pending.delete(group);
      if (queue.size) pending.set(group, queue);
      active.add(entry);
      activeByGroup.set(group, (activeByGroup.get(group) ?? 0) + 1);
      lastGroup = group;
      entry.start();
    }
  }

  return {
    snapshot: () => ({ capacity, active: active.size, queued: [...pending.values()].reduce((sum, queue) => sum + queue.size, 0) }),
    schedule<T extends CodexAttempt>(group: string | undefined, start: () => T) {
      const key = group ?? Symbol();
      let attempt: T | undefined;
      let begun = false;
      let closing = false;
      let resumeWork: (() => void) | undefined;
      const { promise: started, resolve: markStarted } = deferred<boolean>();
      const { promise: finished, resolve: finish } = deferred<CodexOutcome>();
      const entry: Entry = {
        start() {
          if (begun) {
            const run = resumeWork;
            resumeWork = undefined;
            try { run?.(); } catch { entry.close(); }
            return;
          }
          begun = true;
          try {
            attempt = start();
            markStarted(true);
            void attempt.finished.then(settle, () => settle("failed"));
            if (closing) attempt.close();
          } catch {
            markStarted(false);
            settle("failed");
          }
        },
        close() {
          if (closing || !entries.has(entry)) return;
          closing = true;
          cancelResume();
          if (begun) return attempt?.close();
          dequeue();
          entries.delete(entry);
          markStarted(false);
          finish("interrupted");
        },
      };
      function enqueue() {
        const queue = pending.get(key) ?? new Set<Entry>();
        queue.add(entry);
        pending.set(key, queue);
        queueMicrotask(drain);
      }
      function dequeue() {
        const queue = pending.get(key);
        queue?.delete(entry);
        if (!queue?.size) pending.delete(key);
      }
      function releaseSlot() {
        if (!active.delete(entry)) return false;
        const remaining = (activeByGroup.get(key) ?? 1) - 1;
        if (remaining) activeByGroup.set(key, remaining);
        else activeByGroup.delete(key);
        return true;
      }
      function yieldSlot() {
        if (closed || closing || !releaseSlot()) return false;
        queueMicrotask(drain);
        return true;
      }
      function resumeSlot(run: () => void) {
        if (closed || closing || !begun || !entries.has(entry) || active.has(entry) || resumeWork) return false;
        resumeWork = run;
        enqueue();
        return true;
      }
      function cancelResume() {
        if (!resumeWork) return;
        resumeWork = undefined;
        dequeue();
      }
      function settle(outcome: CodexOutcome) {
        if (!entries.delete(entry)) return;
        cancelResume();
        const released = releaseSlot();
        finish(outcome);
        if (released) queueMicrotask(drain);
      }
      entries.add(entry);
      if (closed) entry.close();
      else enqueue();
      return { started, finished, close: entry.close, yieldSlot, resumeSlot, cancelResume,
        get attempt() { return attempt; } };
    },
    close() {
      closed = true;
      for (const entry of entries) entry.close();
    },
  };
}

export function codexDeadline(attempt: CodexAttempt, milliseconds: number, onTimeout = attempt.close) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleared = false;
  if (attempt.started) {
    void attempt.started.then(started => {
      if (started && !cleared) timer = setTimeout(onTimeout, milliseconds);
    });
  } else timer = setTimeout(onTimeout, milliseconds);
  return () => {
    cleared = true;
    clearTimeout(timer);
  };
}

export async function finishCodexTask(attempt: CodexAttempt, signal: AbortSignal, timeoutMs: number,
  readResult: (outcome: CodexOutcome) => string | undefined) {
  const cancelDeadline = codexDeadline(attempt, timeoutMs);
  const stop = () => attempt.close();
  signal.addEventListener("abort", stop, { once: true });
  try {
    // 创建任务时也可能收到取消，此时监听器收不到已经发生的事件。
    if (signal.aborted) stop();
    return readResult(await attempt.finished);
  } finally {
    cancelDeadline();
    signal.removeEventListener("abort", stop);
  }
}
