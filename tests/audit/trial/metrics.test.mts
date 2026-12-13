import assert from "node:assert/strict";
import test from "node:test";
import { analyzeTrialEvidence } from "../../../src/audit/report.mts";
import { type EvidenceSample, evidenceSample, evidenceRound } from "./fixtures.mts";

function costSample(id: string, value: number): EvidenceSample {
  const sample = evidenceSample(id, 1);
  const totalCost = sample.metrics.totalCost;
  assert.ok(totalCost);
  return { ...sample, metrics: { ...sample.metrics, totalCost: { ...totalCost, value } } };
}

test("AC-2 小数成本样本重排后差值为零且无需回滚复核", () => {
  const samples = [costSample("a", 0.3), costSample("b", 0.2), costSample("c", 0.1)];
  const result = analyzeTrialEvidence({ baseline: evidenceRound("before", samples),
    trial: evidenceRound("after", [...samples].reverse()) });
  const cost = result.comparison.metrics.totalCost;
  assert.equal(cost.before.value, 0.6);
  assert.equal(cost.after.value, 0.6);
  assert.equal(cost.delta, 0);
  assert.equal(cost.degraded, false);
  assert.deepEqual(result.comparison.regressions, []);
  assert.equal(result.rollback.status, "not-requested");
});

test("AC-2 半分成本逐样本四舍五入并按整数分计算差值", () => {
  const baseline = evidenceRound("before", [costSample("a", 1.005), costSample("b", 0.005)]);
  const trial = evidenceRound("after", [costSample("a", 1.015), costSample("b", 0.005)]);
  const cost = analyzeTrialEvidence({ baseline, trial }).comparison.metrics.totalCost;
  assert.equal(cost.before.value, 1.02);
  assert.equal(cost.after.value, 1.03);
  assert.equal(cost.delta, 0.01);
  assert.equal(cost.degraded, true);
});

function durationAndQualitySample(id: string, minutes: number, score: number): EvidenceSample {
  const sample = evidenceSample(id, 1);
  return { ...sample, metrics: { ...sample.metrics,
    rework: { value: minutes, definition: "返工总时长", unit: "minutes", evidence: "返工记录" },
    quality: { value: score, definition: "验收评分", unit: "score", evidence: "评分记录" },
  } };
}

test("AC-2 小数返工时长和质量评分样本重排后差值为零且无需回滚复核", () => {
  const samples = [durationAndQualitySample("a", 0.3, 0.1), durationAndQualitySample("b", 0.2, 0.2),
    durationAndQualitySample("c", 0.1, 0.3)];
  const result = analyzeTrialEvidence({ baseline: evidenceRound("before", samples),
    trial: evidenceRound("after", [...samples].reverse()) });
  const { rework, quality } = result.comparison.metrics;
  assert.equal(rework.before.value, 0.6);
  assert.equal(rework.after.value, 0.6);
  assert.equal(rework.delta, 0);
  assert.equal(rework.degraded, false);
  assert.equal(quality.before.value, 0.2);
  assert.equal(quality.after.value, 0.2);
  assert.equal(quality.delta, 0);
  assert.equal(quality.degraded, false);
  assert.deepEqual(result.comparison.regressions, []);
  assert.equal(result.rollback.status, "not-requested");
});

test("AC-2 返工时长微增和质量均分微降仍触发回滚复核", () => {
  const baseline = evidenceRound("before", [durationAndQualitySample("a", 0.3, 0.1),
    durationAndQualitySample("b", 0.2, 0.2), durationAndQualitySample("c", 0.1, 0.3)]);
  const trial = evidenceRound("after", [durationAndQualitySample("c", 0.1, 0.3),
    durationAndQualitySample("b", 0.2, 0.2), durationAndQualitySample("a", 0.30000000000000004, 0.09999999999999999)]);
  const result = analyzeTrialEvidence({ baseline, trial });
  const { rework, quality } = result.comparison.metrics;
  assert.equal(rework.delta, 4e-17);
  assert.equal(rework.degraded, true);
  assert.equal(quality.delta, -1e-17 / 3);
  assert.equal(quality.degraded, true);
  assert.deepEqual(result.comparison.regressions, ["rework", "quality"]);
  assert.equal(result.rollback.status, "unconfirmed");
});
