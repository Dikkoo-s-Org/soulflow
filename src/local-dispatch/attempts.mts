import { codexTaskTimeoutMs } from "../config/runtime.mts";
import { codexDeadline } from "../execution/codex/admission.mts";
import type { startCodexReadOnlyTask } from "../execution/codex/attempt.mts";
import type { DispatchMonitor } from "../execution/dispatch-monitor.mts";

type Start = typeof startCodexReadOnlyTask;

export type RunDispatchAttempt = (start: () => ReturnType<Start>, session?: ReturnType<DispatchMonitor["begin"]>) =>
  Promise<string | undefined>;

export class LocalDispatchError extends Error {}

export class DispatchTimeoutError extends LocalDispatchError {}

export function createLocalDispatchAttempts() {
  const attempts = new Set<ReturnType<Start>>();

  async function run(start: () => ReturnType<Start>, session?: ReturnType<DispatchMonitor["begin"]>) {
    let attempt: ReturnType<Start> | undefined;
    let cancelDeadline: (() => void) | undefined;
    try {
      const timeoutMs = codexTaskTimeoutMs();
      const current = start();
      attempt = current;
      attempts.add(current);
      let timedOut = false;
      cancelDeadline = codexDeadline(current, timeoutMs, () => {
        // close 后的终态也可能由主动取消或普通失败产生。
        timedOut = true;
        current.close();
      });
      const outcome = await current.finished;
      session?.finish(outcome);
      if (timedOut) throw new DispatchTimeoutError("本机 Codex 未正常完成工单。");
      if (outcome !== "completed") throw new LocalDispatchError("本机 Codex 未正常完成工单。");
      return current.output();
    } finally {
      session?.finish("failed");
      if (attempt) attempts.delete(attempt);
      cancelDeadline?.();
    }
  }

  return {
    run,
    close() {
      for (const attempt of attempts) attempt.close();
    },
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function readDispatchReply(text: string | undefined) {
  try { return text ? object(JSON.parse(text)) : undefined; } catch { return undefined; }
}
