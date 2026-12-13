import type { ReplaySample, ReplayRun, ReplayReview } from "./contracts.mts";
import { replayAdmission } from "./scope.mts";
import { markDuplicateReceipts, replayGroup } from "./group.mts";
import { type ReplayPair, replayStatistics } from "./statistics.mts";

/** 在调用方完成预检后回放冻结样本，不读取工作区、不发布或修改原会话。 */
export async function replayPlanning(samples: readonly ReplaySample[], run: ReplayRun, review: ReplayReview,
  signal: AbortSignal = new AbortController().signal) {
  const frozen = structuredClone(samples);
  const pairs: ReplayPair[] = [];
  for (const sample of frozen) {
    const admission = replayAdmission(sample);
    const baseline = await replayGroup(sample, admission, false, run, review, signal);
    const experiment = await replayGroup(sample, admission, admission.eligible, run, review, signal);
    pairs.push({ id: sample.flow.id, eligible: admission.eligible, reasons: admission.reasons, baseline, experiment });
  }
  markDuplicateReceipts(pairs.flatMap(pair => [pair.baseline, pair.experiment]));
  return { pairs, statistics: replayStatistics(pairs, signal.aborted) };
}
