import assert from "node:assert/strict";
import test from "node:test";
import { analyzeTrialEvidence, type TrialEvidenceInput } from "../../../src/audit/report.mts";
import {
  type EvidenceRound, type EvidenceSample, evidenceEvent, evidenceAttempt, evidenceSample, evidenceRound, pairedEvidence, recordedZeroSample,
} from "./fixtures.mts";

test("AC-2 离线分析保留失败配对样本，分别计算四项指标和 10 次降至 3 次的试验目标", () => {
  const before = evidenceSample("a", 7), after = evidenceSample("a", 2);
  const failedBefore = evidenceSample("b", 3, { outcome: "failed" });
  const failedAfter = evidenceSample("b", 1, { outcome: "failed" });
  const input = { baseline: evidenceRound("before", [before, failedBefore]),
    trial: evidenceRound("after", [failedAfter, after]) };
  const result = analyzeTrialEvidence(input);
  assert.equal(result.baseline?.failed, 1);
  assert.equal(result.trial?.failed, 1);
  assert.equal(result.comparison.comparable, true);
  assert.equal(result.comparison.metrics.interventions.before.value, 10);
  assert.equal(result.comparison.metrics.interventions.after.value, 3);
  assert.equal(result.comparison.metrics.interventions.delta, -7);
  assert.equal(result.comparison.reductionPercent, 70);
  assert.equal(result.comparison.experimentTargetPercent, 70);
  assert.equal(result.comparison.targetReached, true);
  assert.equal(result.comparison.metrics.rework.before.value, 4);
  assert.equal(result.comparison.metrics.totalCost.after.value, 60);
  assert.equal(result.comparison.metrics.quality.after.value, 95);
  assert.equal(result.comparison.metrics.quality.after.observations.length, 2);
  assert.deepEqual(result.comparison.regressions, []);
  assert.equal(result.automaticPromotion, false);
  assert.equal(result.automaticSwitch, false);
  assert.equal(result.acceptance, "pending-human-review");
});

test("AC-2 四项指标可比较时仍要求每个样本有事件历史和用量记录", () => {
  const before = recordedZeroSample("pair", 10);
  const after = recordedZeroSample("pair", 3);
  const complete = analyzeTrialEvidence(pairedEvidence(before, after));
  assert.equal(complete.evidenceComplete, true);

  const missingHistory = analyzeTrialEvidence(pairedEvidence(before, { ...after, events: [] }));
  assert.equal(missingHistory.trial?.modelUsage.total?.totalTokens, 0);
  assert.equal(missingHistory.comparison.comparable, true);
  assert.equal(missingHistory.evidenceComplete, false);

  const emptyProjection = { issue: 387, direct: { attempts: [] }, shared: { flowId: "flow", attempts: [] } };
  for (const usage of [[emptyProjection], [...(after.usage ?? []), emptyProjection]]) {
    const missingUsage = analyzeTrialEvidence(pairedEvidence(before, { ...after, usage }));
    assert.equal(missingUsage.trial?.audit.waits.totalMs, 0);
    assert.equal(missingUsage.trial?.modelUsage.total, null);
    assert.equal(missingUsage.comparison.comparable, true);
    assert.equal(missingUsage.evidenceComplete, false);
  }
});

test("AC-2 离线分析零基线不计算降幅，缺少整轮时保留已知单轮数据", () => {
  const zero = analyzeTrialEvidence(pairedEvidence(evidenceSample("private-pair", 0)));
  assert.equal(zero.comparison.reductionPercent, null);
  assert.equal(zero.comparison.reductionProblem, "zero-baseline");
  assert.equal(zero.comparison.targetReached, null);
  assert.equal(zero.comparison.metrics.interventions.delta, 3);
  assert.ok(zero.comparison.regressions.includes("interventions"));
  const missing = analyzeTrialEvidence({ baseline: evidenceRound("before", [evidenceSample("a", 10)]) });
  assert.equal(missing.comparison.metrics.interventions.before.value, 10);
  assert.equal(missing.comparison.metrics.interventions.after.value, null);
  assert.equal(missing.comparison.metrics.interventions.delta, null);
  assert.ok(missing.comparison.problems.includes("missing-round"));
});

test("AC-2 离线分析拒绝仓库、范围、验收、固定条件和样本配对错配", () => {
  const before = evidenceRound("before", [evidenceSample("a", 10)]);
  const after = evidenceRound("after", [evidenceSample("a", 3)]);
  const cases: Array<[Partial<EvidenceRound>, string]> = [
    [{ repository: "other" }, "mismatched-repository"], [{ scope: "other" }, "mismatched-scope"],
    [{ acceptanceVersion: "other" }, "mismatched-acceptanceVersion"],
    [{ acceptanceConditions: "other" }, "mismatched-acceptanceConditions"],
    [{ fixed: { ...after.fixed, input: "other" } }, "mismatched-fixed-input"],
    [{ fixed: { ...after.fixed, model: "other" } }, "mismatched-fixed-model"],
    [{ fixed: { ...after.fixed, budget: "other" } }, "mismatched-fixed-budget"],
    [{ fixed: {} }, "missing-fixed-model"],
    [{ samples: [evidenceSample("b", 3)] }, "mismatched-samples"],
    [{ samples: [evidenceSample("a", 3), evidenceSample("a", 3)] }, "duplicate-sample-or-pair"],
  ];
  for (const [change, reason] of cases) {
    const result = analyzeTrialEvidence({ baseline: before, trial: { ...after, ...change } });
    assert.ok(result.comparison.problems.includes(reason), reason);
    assert.equal(result.comparison.comparable, false);
    assert.equal(result.comparison.reductionPercent, null);
    assert.equal(result.comparison.metrics.interventions.before.value, 10);
    assert.equal(result.comparison.metrics.totalCost.delta, null);
    assert.equal(result.automaticPromotion, false);
  }
});

test("AC-2 离线分析缺少完整成本或质量凭据时保留其他指标，模型用量不能填补成本", () => {
  const sample = evidenceSample("private-pair", 3);
  const { totalCost, quality, ...remaining } = sample.metrics;
  assert.ok(totalCost && quality);
  const trial = { ...sample, metrics: remaining, usage: [{ issue: 386, direct: { attempts: [evidenceAttempt("usage", 100)] } }] };
  const missing = analyzeTrialEvidence(pairedEvidence(undefined, trial));
  assert.equal(missing.trial?.modelUsage.total?.totalTokens, 100);
  assert.equal(missing.comparison.metrics.totalCost.after.value, null);
  assert.equal(missing.comparison.metrics.quality.delta, null);
  assert.equal(missing.comparison.metrics.interventions.delta, -7);
  assert.equal(missing.comparison.comparable, false);
  assert.equal(missing.evidenceComplete, false);
  const incomplete = analyzeTrialEvidence(pairedEvidence(undefined, { ...sample, metrics: { ...sample.metrics,
    totalCost: { ...totalCost, complete: false }, quality: { ...quality, evidence: "" } } }));
  assert.ok(incomplete.comparison.metrics.totalCost.problems.includes("incomplete-cost"));
  assert.ok(incomplete.comparison.metrics.quality.problems.includes("missing-metric-evidence"));
  assert.equal(incomplete.comparison.metrics.totalCost.after.value, null);
  assert.equal(incomplete.automaticPromotion, false);
});

test("AC-2 显式不完整的指标不参与比较，不影响其余指标", () => {
  const sample = evidenceSample("private-pair", 3);
  for (const name of ["quality", "interventions", "rework"] as const) {
    const metric = sample.metrics[name];
    assert.ok(metric);
    const result = analyzeTrialEvidence(pairedEvidence(undefined, { ...sample,
      metrics: { ...sample.metrics, [name]: { ...metric, complete: false } } }));
    const compared = result.comparison.metrics[name];
    assert.ok(compared.problems.includes("incomplete-metric"));
    assert.equal(compared.after.value, null);
    assert.equal(compared.delta, null);
    assert.equal(result.evidenceComplete, false);
    assert.notEqual(result.comparison.metrics.totalCost.delta, null);
  }
});

test("AC-2 离线分析逐项检查指标定义、单位和质量方向，错配时不计算对应变化", () => {
  const sample = evidenceSample("private-pair", 3);
  const { interventions, rework, totalCost, quality } = sample.metrics;
  assert.ok(interventions && rework && totalCost && quality);
  const result = analyzeTrialEvidence(pairedEvidence(undefined, { ...sample, metrics: {
    interventions: { ...interventions, definition: "changed-rule" }, rework: { ...rework, unit: "minutes" },
    totalCost: { ...totalCost, unit: "USD" }, quality: { ...quality, direction: "lower" },
  } }));
  assert.ok(result.comparison.metrics.interventions.problems.includes("mismatched-metric-definition"));
  assert.ok(result.comparison.metrics.rework.problems.includes("mismatched-unit"));
  assert.ok(result.comparison.metrics.totalCost.problems.includes("mismatched-unit"));
  assert.ok(result.comparison.metrics.quality.problems.includes("mismatched-direction"));
  assert.equal(result.comparison.reductionPercent, null);
  assert.equal(result.comparison.metrics.quality.degraded, null);
});

test("AC-2 审计事件冲突时，新增失败仍触发回滚复核", () => {
  const before = recordedZeroSample("pair", 10);
  const after = recordedZeroSample("pair", 3);
  const result = analyzeTrialEvidence(pairedEvidence(before, {
    ...after,
    outcome: "failed",
    events: [...after.events,
      evidenceEvent(4, 11, "validation.failed"),
      evidenceEvent(4, 12, "validation.failed"),
    ],
  }));

  assert.ok(result.trial?.audit.problems.includes("event-conflict"));
  assert.equal(result.trial?.audit.waits.totalMs, null);
  assert.equal(result.evidenceComplete, false);
  assert.equal(result.comparison.comparable, true);
  assert.equal(result.comparison.reductionPercent, 70);
  assert.deepEqual(result.comparison.regressions, []);
  const pair = result.trial?.samples[0]?.pair;
  assert.ok(pair);
  assert.deepEqual(result.comparison.newlyFailed, [pair]);
  assert.equal(result.rollback.status, "unconfirmed");
});

test("AC-2 用量冲突时，新增失败和指标退化仍各自触发回滚复核", () => {
  const before = recordedZeroSample("pair", 10);
  const after: EvidenceSample = { ...recordedZeroSample("pair", 3),
    usage: [{ issue: 386, direct: { attempts: [evidenceAttempt("same-attempt", 1), evidenceAttempt("same-attempt", 2)] } }],
  };
  const failure = analyzeTrialEvidence(pairedEvidence(before, { ...after, outcome: "failed" }));
  assert.equal(failure.trial?.modelUsage.counts.conflict, 1);
  assert.equal(failure.trial?.modelUsage.total, null);
  assert.equal(failure.evidenceComplete, false);
  assert.equal(failure.comparison.comparable, true);
  assert.deepEqual(failure.comparison.newlyFailed, [failure.trial?.samples[0]?.pair]);
  assert.deepEqual(failure.comparison.regressions, []);
  assert.equal(failure.rollback.status, "unconfirmed");

  const rework = after.metrics.rework;
  assert.ok(rework);
  const regression = analyzeTrialEvidence(pairedEvidence(before, {
    ...after, metrics: { ...after.metrics, rework: { ...rework, value: rework.value + 1 } },
  }));
  assert.equal(regression.trial?.modelUsage.counts.conflict, 1);
  assert.deepEqual(regression.comparison.newlyFailed, []);
  assert.equal(regression.comparison.metrics.rework.delta, 1);
  assert.deepEqual(regression.comparison.regressions, ["rework"]);
  assert.equal(regression.rollback.status, "unconfirmed");
});

test("AC-2 离线分析达到干预目标仍提示质量、返工和成本退化，仅列出当前合规且有验证依据的版本", () => {
  const sample = evidenceSample("private-pair", 3);
  const { rework, totalCost, quality } = sample.metrics;
  assert.ok(rework && totalCost && quality);
  const after: EvidenceSample = { ...sample, outcome: "failed", metrics: { ...sample.metrics,
    rework: { ...rework, value: 4 }, totalCost: { ...totalCost, value: 35 }, quality: { ...quality, value: 80 } } };
  const candidate = { version: "private-policy", rulesVersion: "private-current", compliant: true, verified: true,
    complianceEvidence: "private-compliance-proof", verificationEvidence: "private-verification-proof" };
  const input: TrialEvidenceInput = { ...pairedEvidence(undefined, after), currentRulesVersion: "private-current",
    rollbackVersions: [candidate, { ...candidate, version: "expired", rulesVersion: "old" },
      { ...candidate, version: "unverified", verified: false }, { ...candidate, version: "forbidden", compliant: false },
      { ...candidate, version: "missing", verificationEvidence: "" }, { ...candidate, version: "contradictory" },
      { ...candidate, version: "contradictory", compliant: false }] };
  const snapshot = structuredClone(input);
  const result = analyzeTrialEvidence(input);
  assert.deepEqual(input, snapshot);
  assert.equal(result.comparison.targetReached, true);
  assert.deepEqual(result.comparison.regressions, ["rework", "totalCost", "quality"]);
  assert.equal(result.comparison.metrics.quality.delta, -15);
  assert.equal(result.comparison.metrics.rework.delta, 2);
  assert.equal(result.comparison.metrics.totalCost.delta, 5);
  assert.equal(result.comparison.newlyFailed.length, 1);
  assert.equal(result.rollback.status, "review-verified-versions");
  assert.equal(result.rollback.versions.length, 1);
  assert.ok(result.rollback.versions[0]?.verification);
  assert.ok(result.rollback.versions[0]?.compliance);
  assert.equal(result.permissionChangesRequireApproval, true);
  assert.equal(result.acceptanceChangesRequireApproval, true);
  assert.equal(result.automaticSwitch, false);
  assert.equal(result.automaticPromotion, false);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  const unavailable = analyzeTrialEvidence({ ...input, rollbackVersions: input.rollbackVersions?.slice(1) ?? [] });
  assert.equal(unavailable.rollback.status, "unconfirmed");
  assert.deepEqual(unavailable.rollback.versions, []);
});
