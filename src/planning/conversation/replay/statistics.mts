import { replayUsage } from "./receipts.mts";
import type { ReplayGroup } from "./group.mts";

function replayQuality(groups: readonly ReplayGroup[]) {
  const verdicts = groups.flatMap(group => group.firstReview ? [group.firstReview.verdict] : []);
  const passed = verdicts.filter(verdict => verdict === "pass").length;
  const revised = verdicts.filter(verdict => verdict === "revise").length;
  return { conclusions: verdicts.length, passed, revised, blocked: verdicts.length - passed - revised,
    passRate: verdicts.length ? passed / verdicts.length : null,
    reworkRate: verdicts.length ? revised / verdicts.length : null };
}

function replayMedian(groups: readonly ReplayGroup[]) {
  const values = groups.flatMap(group => group.elapsedMs === null ? [] : [group.elapsedMs]).sort((a, b) => a - b);
  if (!values.length || values.length !== groups.length) return null;
  const lower = values[Math.floor((values.length - 1) / 2)];
  const upper = values[Math.floor(values.length / 2)];
  return lower === undefined || upper === undefined ? null : (lower + upper) / 2;
}

function replayArmUsage(groups: readonly ReplayGroup[]) {
  const calls = groups.flatMap(group => group.attempts.flatMap(attempt => attempt.calls));
  return { total: replayUsage(calls), planning: replayUsage(calls.filter(call => call.role === "planning")),
    review: replayUsage(calls.filter(call => call.role === "review")) };
}

function replayComparison(pairs: readonly { baseline: ReplayGroup; experiment: ReplayGroup }[]) {
  const baseline = pairs.map(pair => pair.baseline), experiment = pairs.map(pair => pair.experiment);
  const baselineMs = replayMedian(baseline), experimentMs = replayMedian(experiment);
  return { count: pairs.length, baselineMs, experimentMs,
    reduction: baselineMs !== null && baselineMs > 0 && experimentMs !== null ? (baselineMs - experimentMs) / baselineMs : null,
    baselineQuality: replayQuality(baseline), experimentQuality: replayQuality(experiment),
    usage: { baseline: replayArmUsage(baseline), experiment: replayArmUsage(experiment) } };
}

export type ReplayPair = { id: string; eligible: boolean; reasons: string[]; baseline: ReplayGroup; experiment: ReplayGroup };

export function replayStatistics(pairs: readonly ReplayPair[], aborted: boolean) {
  const groups = pairs.flatMap(pair => [pair.baseline, pair.experiment]);
  // 先统计全部副本，避免未准入、失败或缺证的同号样本被提前排除。
  const idCounts = new Map<string, number>();
  for (const { id } of pairs) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  function idProblem(id: string) {
    if (id.trim().length === 0) return "会话编号为空白";
    return idCounts.get(id) === 1 ? null : "本批会话编号重复";
  }
  const valid = pairs.filter(pair => idProblem(pair.id) === null && pair.eligible && [pair.baseline, pair.experiment].every(group =>
    group.completed && group.missing.length === 0 && group.elapsedMs !== null && group.usage.totalTokens !== null));
  const comparison = replayComparison(valid);
  const withoutFallback = replayComparison(valid.filter(pair => !pair.experiment.fallback));
  const eligible = pairs.filter(pair => pair.eligible).length;
  const failures = pairs.flatMap(pair => (["baseline", "experiment"] as const).flatMap(arm =>
    pair[arm].attempts.flatMap((attempt, index) => attempt.failure
      ? [{ id: pair.id, arm, attempt: index + 1, reason: attempt.failure }] : [])));
  const missing = pairs.flatMap(pair => {
    const problem = idProblem(pair.id);
    return (["baseline", "experiment"] as const).flatMap(arm => {
      const reasons = problem === null ? pair[arm].missing : [...pair[arm].missing, problem];
      return reasons.map(reason => ({ id: pair.id, arm, reason }));
    });
  });
  const fallbackAttempts = pairs.flatMap(pair => pair.experiment.attempts.slice(1));
  const qualityMaintained = comparison.experimentQuality.passed > 0
    && comparison.experimentQuality.passed >= comparison.baselineQuality.passed
    && comparison.experimentQuality.revised <= comparison.baselineQuality.revised
    && comparison.experimentQuality.blocked <= comparison.baselineQuality.blocked;
  return { total: pairs.length, eligible, validPairs: valid.length,
    compactCompleted: pairs.filter(pair => pair.eligible && pair.experiment.completed && !pair.experiment.fallback).length,
    fallbackCount: fallbackAttempts.length, failed: groups.filter(group => !group.completed).length, failures, missing,
    comparison, withoutFallback, usage: {
      baseline: replayArmUsage(pairs.map(pair => pair.baseline)), experiment: replayArmUsage(pairs.map(pair => pair.experiment)),
      total: replayUsage(groups.flatMap(group => group.attempts.flatMap(attempt => attempt.calls))),
      fallback: replayUsage(fallbackAttempts.flatMap(attempt => attempt.calls)) },
    fallbackElapsedMs: fallbackAttempts.reduce((sum, attempt) => sum + attempt.elapsedMs, 0),
    targetReduction: 0.5, recommendExpansion: !aborted && missing.length === 0 && eligible === valid.length
      && groups.every(group => group.completed && group.attempts.every(attempt => !attempt.drift?.length))
      && fallbackAttempts.every(attempt => attempt.review?.verdict !== "block")
      && qualityMaintained && comparison.reduction !== null && comparison.reduction >= 0.5 };
}
