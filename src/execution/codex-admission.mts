import type { CodexAttempt, CodexOutcome } from "./codex-command-attempt.mts";

type Entry = { start(): void; close(): void };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export function createCodexAdmission(capacity: number) {
  const pending = new Map<string | symbol, Set<Entry>>();
  const active = new Set<Entry>();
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
      const { promise: started, resolve: markStarted } = deferred<boolean>();
      const { promise: finished, resolve: finish } = deferred<CodexOutcome>();
      const entry: Entry = {
        start() {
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
          if (closing) return;
          closing = true;
          if (begun) return attempt?.close();
          const queue = pending.get(key);
          queue?.delete(entry);
          if (!queue?.size) pending.delete(key);
          markStarted(false);
          finish("interrupted");
        },
      };
      function settle(outcome: CodexOutcome) {
        if (!active.delete(entry)) return;
        const remaining = (activeByGroup.get(key) ?? 1) - 1;
        if (remaining) activeByGroup.set(key, remaining);
        else activeByGroup.delete(key);
        finish(outcome);
        queueMicrotask(drain);
      }
      if (closed) entry.close();
      else {
        const queue = pending.get(key) ?? new Set<Entry>();
        queue.add(entry);
        pending.set(key, queue);
        queueMicrotask(drain);
      }
      return { started, finished, close: entry.close, get attempt() { return attempt; } };
    },
    close() {
      closed = true;
      for (const queue of pending.values()) for (const entry of queue) entry.close();
      for (const entry of active) entry.close();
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
