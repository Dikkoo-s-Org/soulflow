import { metricNames, type TrialRound, type TrialEvidenceInput } from "./contracts.mts";
import { type Alias, present, identity, trialAliases, indexEvidence } from "./evidence.mts";
import { trialUsage } from "./usage.mts";
import { trialEvents } from "./events.mts";
import { compareMetrics } from "./metrics.mts";

function trialRoundSummary(round: TrialRound | undefined, alias: Alias, checks?: TrialEvidenceInput["behaviorChecks"]) {
  if (!round) return null;
  const ids = new Set<string>(), pairs = new Set<string>(), problems = new Set<string>();
  const samples = round.samples.map(sample => {
    if (!present(sample.id) || !present(sample.pairId) || !present(sample.evidence)) problems.add("missing-sample-evidence");
    if (ids.has(sample.id) || pairs.has(sample.pairId)) problems.add("duplicate-sample-or-pair");
    ids.add(sample.id);
    pairs.add(sample.pairId);
    const outcome = sample.outcome === "passed" || sample.outcome === "failed" ? sample.outcome : null;
    if (!outcome) problems.add("missing-sample-outcome");
    return { id: alias("sample", identity(round.id, round.repository, sample.id)), pair: alias("pair", sample.pairId),
      outcome, evidence: alias("evidence", sample.evidence) };
  });
  const audit = trialEvents(round, alias, checks), modelUsage = trialUsage(round, alias);
  if (audit.behaviorChecks) {
    const failed = new Set<string>(), insufficient = new Set<string>();
    for (const check of audit.behaviorChecks) {
      if (check.pair === null) continue;
      if (check.status === "failed") failed.add(check.pair);
      if (check.status === "insufficient-evidence") insufficient.add(check.pair);
    }
    for (const sample of samples) {
      if (sample.pair === null || sample.outcome === "failed") continue;
      if (failed.has(sample.pair)) sample.outcome = "failed";
      else if (insufficient.has(sample.pair)) sample.outcome = null;
    }
  }
  return { id: alias("round", round.id), repository: alias("repository", round.repository), scope: alias("scope", round.scope),
    acceptanceVersion: alias("acceptance", round.acceptanceVersion), conditions: alias("conditions", round.acceptanceConditions),
    samples, failed: samples.filter(sample => sample.outcome === "failed").length, problems: [...problems], audit, modelUsage };
}

function comparisonProblems(input: TrialEvidenceInput) {
  const { baseline, trial } = input;
  const problems = new Set<string>();
  if (!baseline || !trial) return ["missing-round"];
  if (!present(baseline.id) || !present(trial.id) || baseline.id === trial.id) problems.add("invalid-round-identity");
  for (const field of ["repository", "scope", "acceptanceVersion", "acceptanceConditions"] as const) {
    if (!present(baseline[field]) || !present(trial[field])) problems.add(`missing-${field}`);
    else if (baseline[field] !== trial[field]) problems.add(`mismatched-${field}`);
  }
  for (const field of ["input", "model", "budget"] as const) {
    const left = baseline.fixed?.[field], right = trial.fixed?.[field];
    if (left === undefined && right === undefined) continue;
    if (!present(left) || !present(right)) problems.add(`missing-fixed-${field}`);
    else if (left !== right) problems.add(`mismatched-fixed-${field}`);
  }
  const pairs = new Set(baseline.samples.map(sample => sample.pairId));
  if (!pairs.size || baseline.samples.length !== trial.samples.length || trial.samples.some(sample => !pairs.has(sample.pairId))) {
    problems.add("mismatched-samples");
  }
  return [...problems];
}

/** 仅分析调用方明确提供的完整证据。所有可回查标识只在本次结果内有效。 */
export function analyzeTrialEvidence(input: TrialEvidenceInput) {
  const alias = trialAliases();
  const baseline = trialRoundSummary(input.baseline, alias, input.behaviorChecks);
  const trial = trialRoundSummary(input.trial, alias, input.behaviorChecks);
  const problems = new Set(comparisonProblems(input));
  for (const round of [baseline, trial]) {
    if (!round) continue;
    for (const problem of round.problems) problems.add(problem);
  }
  const metrics = compareMetrics(input, alias, problems);
  const interventions = metrics.interventions;
  const base = interventions.before.value;
  const reductionPercent = interventions.delta !== null && base !== null && base > 0
    ? -interventions.delta / base * 100 : null;
  const regressions = metricNames.filter(name => metrics[name].degraded === true);
  const previous = new Map(baseline?.samples.map(sample => [sample.pair, sample.outcome] as const));
  // 分别核对原始结果和每项规则，防止一项证据不足掩盖另一项已确认的回归。
  const regressionsByPair = new Set<string | null>();
  if (input.behaviorChecks?.length && !problems.size) {
    const passed = new Set(input.baseline?.samples.filter(sample => sample.outcome === "passed").map(sample => sample.pairId));
    for (const sample of input.trial?.samples ?? []) {
      if (sample.outcome === "failed" && passed.has(sample.pairId)) regressionsByPair.add(alias("pair", sample.pairId));
    }
    // 两轮按同一份规则数组生成结果，事件和样本顺序均不参与匹配。
    for (const [index, check] of trial?.audit.behaviorChecks?.entries() ?? []) {
      if (check.status === "failed" && baseline?.audit.behaviorChecks?.[index]?.status === "passed") {
        regressionsByPair.add(check.pair);
      }
    }
  }
  const newlyFailed = problems.size ? [] : (trial?.samples ?? []).filter(sample =>
    sample.outcome === "failed" && (previous.get(sample.pair) === "passed" || regressionsByPair.has(sample.pair)))
    .map(sample => sample.pair);
  const needsRollbackReview = regressions.length > 0 || newlyFailed.length > 0;
  const candidates = new Map<string, { value: NonNullable<TrialEvidenceInput["rollbackVersions"]>[number]; conflict: boolean }>();
  for (const candidate of input.rollbackVersions ?? []) {
    if (present(candidate.version)) indexEvidence(candidates, candidate.version, candidate);
  }
  const versions = [];
  if (needsRollbackReview && present(input.currentRulesVersion)) {
    for (const { value, conflict } of candidates.values()) {
      if (conflict || value.rulesVersion !== input.currentRulesVersion || value.compliant !== true || value.verified !== true
        || !present(value.complianceEvidence) || !present(value.verificationEvidence)) continue;
      versions.push({ version: alias("policy", value.version), compliance: alias("evidence", value.complianceEvidence),
        verification: alias("evidence", value.verificationEvidence) });
    }
  }
  const comparable = metricNames.every(name => metrics[name].delta !== null);
  const evidenceComplete = comparable && [baseline, trial].every(round => round && !round.audit.problems.length
    && round.audit.waits.totalMs !== null && round.modelUsage.total !== null);
  return { baseline, trial, comparison: { comparable, problems: [...problems], metrics, regressions, newlyFailed,
    reductionPercent, reductionProblem: reductionPercent !== null ? null : base === 0 ? "zero-baseline" : "insufficient-evidence",
    experimentTargetPercent: 70, targetReached: reductionPercent === null ? null : reductionPercent >= 70 },
    rollback: { status: !needsRollbackReview ? "not-requested" : versions.length ? "review-verified-versions" : "unconfirmed", versions },
    evidenceComplete, acceptance: "pending-human-review", permissionChangesRequireApproval: true,
    acceptanceChangesRequireApproval: true, automaticPromotion: false, automaticSwitch: false };
}
