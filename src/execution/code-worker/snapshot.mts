import type { CodeWorkerConfig } from "../../config/runtime.mts";
import { describePatchDiagnostics } from "../patch-diagnostics.mts";
import { isUnfinishedWorkerAttempt, type WorkerAttempt } from "./attempt.mts";
import { readCodexTiming, type CodeWorkerDevice, type CodexInterval } from "./protocol.mts";

type CodexSession = { device: string; thread: string; interval: CodexInterval };
type CodexComparison = { overlapMs: number } | { reason: "different-devices" | "different-processes" | "same-session" };
type CodexUnavailableReason = "not-started" | "missing-endpoint" | "legacy-receipt";

function compareCodexSessions(first: CodexSession, second: CodexSession): CodexComparison {
  if (first.device !== second.device) return { reason: "different-devices" };
  if (first.thread === second.thread) return { reason: "same-session" };
  if (first.interval.processId !== second.interval.processId) return { reason: "different-processes" };
  const start = Math.max(first.interval.startedMs, second.interval.startedMs);
  const finish = Math.min(first.interval.finishedMs, second.interval.finishedMs);
  return { overlapMs: Math.max(0, finish - start) };
}

function projectCodexComparisons(attempts: readonly WorkerAttempt[]) {
  const unavailable: Record<string, CodexUnavailableReason> = {};
  const sessions = new Map<string, CodexSession>();
  for (const { id, device, state, receipt } of attempts) {
    if (!receipt?.thread) unavailable[id] = "not-started";
    else if (state !== "tested") unavailable[id] = "missing-endpoint";
    else if (!receipt.codexInterval) unavailable[id] = "legacy-receipt";
    else sessions.set(id, { device, thread: receipt.thread, interval: receipt.codexInterval });
  }
  const pairs: Record<string, CodexComparison> = {};
  const entries = [...sessions];
  for (const [index, [firstId, first]] of entries.entries()) {
    for (const [secondId, second] of entries.slice(index)) {
      pairs[`${firstId}/${secondId}`] = compareCodexSessions(first, second);
    }
  }
  return { unavailable, pairs };
}

export function projectCodeWorkerSnapshot(rows: readonly WorkerAttempt[],
  devices: readonly (CodeWorkerDevice & { load: number; count: number; lastSeen: number })[],
  at: number, config: Pick<CodeWorkerConfig, "activityMs" | "offlineMs" | "recentAttempts">) {
  const visible = rows.filter((attempt, index) => isUnfinishedWorkerAttempt(attempt.state) || index >= rows.length - config.recentAttempts);
  return {
    activityMs: config.activityMs,
    devices: devices.map(({ instance: _instance, ...device }) => ({
      ...device, online: at - device.lastSeen <= config.offlineMs,
    })),
    codexComparisons: projectCodexComparisons(visible),
    attempts: visible.map(({ instance: _instance, ...attempt }) => {
      if (!attempt.receipt) return { ...attempt, patchDiagnosticSummary: undefined };
      const { candidatePatch: _candidatePatch, codexTiming: storedTiming, codexInterval: _codexInterval, ...receipt } = attempt.receipt;
      const timing = attempt.state === "tested" ? readCodexTiming(storedTiming, attempt.id, receipt.at) : undefined;
      return {
        ...attempt,
        receipt: {
          ...receipt, ...(timing && timing.thread === receipt.thread ? { codexTiming: timing } : {}),
        },
        ...(receipt.patchDiagnostics ? { patchDiagnosticSummary: describePatchDiagnostics(receipt.patchDiagnostics) } : {}),
      };
    }),
  };
}
