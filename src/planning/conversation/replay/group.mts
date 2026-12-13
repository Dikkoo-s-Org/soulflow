import type { ReplaySample, ReplayRun, ReplayReview } from "./contracts.mts";
import { replayScopeComplete, type ReplayAdmission } from "./scope.mts";
import { replayNonBlankString, replayReceiptHasId, replayUsage } from "./receipts.mts";
import { replayAttempt } from "./attempt.mts";

export async function replayGroup(sample: ReplaySample, admission: ReplayAdmission, compact: boolean,
  run: ReplayRun, review: ReplayReview, signal: AbortSignal) {
  const start = performance.now();
  const first = await replayAttempt(structuredClone(sample), admission, compact ? "compact" : "full", run, review, signal, start);
  const attempts = [first];
  if (compact && first.drift?.length && !signal.aborted) {
    attempts.push(await replayAttempt(structuredClone(sample), admission, "full", run, review, signal, start));
  }
  // 首次复核按实际发起的调用确定，结论无效时仍保留这次调用的位置。
  const firstReviewAttempt = attempts.find(attempt => attempt.calls.some(call => call.role === "review"));
  const firstReview = firstReviewAttempt?.review;
  const calls = attempts.flatMap(attempt => attempt.calls);
  const fallback = attempts[1];
  const missing: string[] = [];
  if (!replayNonBlankString(sample.preflight?.planning) || !replayNonBlankString(sample.preflight?.review)) {
    missing.push("缺少调用方预检配置");
  }
  for (const [index, call] of calls.entries()) {
    const prefix = `${call.role} 第 ${index + 1} 次调用`;
    if (!replayReceiptHasId(call.receipt)) missing.push(`${prefix}缺少有效凭据 ID`);
    if (call.receipt?.source !== "real") missing.push(`${prefix}没有真实调用证据`);
    const configuration = call.receipt?.configuration;
    if (!replayNonBlankString(configuration) || configuration !== sample.preflight?.[call.role]) {
      missing.push(`${prefix}配置未核对或发生变化`);
    }
    if (replayUsage([call]).totalTokens === null) missing.push(`${prefix}缺少有效用量`);
    if (call.role === "review" && !replayScopeComplete(call.scope)) missing.push(`${prefix}缺少独立范围复核证据`);
  }
  if (!firstReview) missing.push(firstReviewAttempt ? "首次独立复核缺少有效结论" : "缺少首次独立复核结论");
  const last = fallback ?? first;
  return { attempts, firstReview, elapsedMs: firstReview?.elapsedMs ?? null, missing,
    completed: !last.failure && !!last.review, usage: replayUsage(calls),
    fallback: fallback ? { elapsedMs: fallback.elapsedMs, usage: replayUsage(fallback.calls) } : null };
}

export type ReplayGroup = Awaited<ReturnType<typeof replayGroup>>;

// 同一凭据只能归属一次调用。两组都完成后才能识别跨组或跨样本的重复。
export function markDuplicateReceipts(groups: readonly ReplayGroup[]) {
  const owners = new Map<string, ReplayGroup>();
  for (const group of groups) {
    for (const call of group.attempts.flatMap(attempt => attempt.calls)) {
      if (!replayReceiptHasId(call.receipt)) continue;
      const { id } = call.receipt;
      const previous = owners.get(id);
      if (previous) {
        if (!previous.missing.includes("调用凭据重复")) previous.missing.push("调用凭据重复");
        if (!group.missing.includes("调用凭据重复")) group.missing.push("调用凭据重复");
      } else owners.set(id, group);
    }
  }
}
