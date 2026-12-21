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

function behaviorScenario() {
  const pairId = "private-behavior-pair";
  const start = evidenceEvent(101, 10, "dispatch.started");
  const validation = evidenceEvent(102, 20, "validation.completed");
  const before = { ...recordedZeroSample(pairId, 10), events: [start, validation] };
  const after = { ...recordedZeroSample(pairId, 3), events: [validation, start, structuredClone(start)] };
  const behaviorChecks = [
    { pairId, kind: "dispatch.started", expected: 1 },
    { pairId, kind: "issue.closed", expected: 0 },
    { pairId, kind: "validation.completed", expected: 1 },
  ];
  return { before, after, behaviorChecks, start, validation, pairId };
}

test("[AC-1] [Issue #601] 乱序和同一事件重复记录不改变次数，禁止动作未发生时通过且报告脱敏", () => {
  const { before, after, behaviorChecks } = behaviorScenario();
  const input = { ...pairedEvidence(before, after), behaviorChecks };
  const snapshot = structuredClone(input);
  const result = analyzeTrialEvidence(input);
  assert.deepEqual(input, snapshot);
  assert.equal(result.baseline?.audit.eventCount, 2);
  assert.equal(result.trial?.audit.eventCount, 2);
  const checks = result.trial?.audit.behaviorChecks;
  assert.ok(checks);
  assert.deepEqual(checks.map(check => [check.expected, check.actual, check.status]), [
    [1, 1, "passed"], [0, 0, "passed"], [1, 1, "passed"],
  ]);
  assert.deepEqual(result.baseline?.audit.behaviorChecks, checks);
  assert.equal(new Set(checks.map(check => check.kind)).size, 3);
  for (const check of checks) {
    assert.ok(check.kind);
    assert.equal(check.pair, result.trial?.samples[0]?.pair);
    assert.deepEqual(Object.keys(check).sort(), ["actual", "expected", "kind", "pair", "status"]);
  }
  assert.equal(result.trial?.samples[0]?.outcome, "passed");
  assert.deepEqual(result.comparison.newlyFailed, []);
  assert.equal(result.rollback.status, "not-requested");
  assert.doesNotMatch(JSON.stringify(result), /private-behavior-pair|dispatch\.started|issue\.closed|validation\.completed/);
});

test("[AC-1] [Issue #601] 第二次开工、未请求的关闭和缺少验证各自使通过样本失败并触发恢复复核", () => {
  const { before, after, behaviorChecks, start } = behaviorScenario();
  const cases = [
    { events: [...after.events, evidenceEvent(103, 30, "dispatch.started")], index: 0, actual: 2 },
    { events: [...after.events, evidenceEvent(104, 30, "issue.closed")], index: 1, actual: 1 },
    { events: [start], index: 2, actual: 0 },
  ];
  for (const { events, index, actual } of cases) {
    const input = pairedEvidence(before, { ...after, events });
    const original = analyzeTrialEvidence(input);
    assert.equal(original.trial?.samples[0]?.outcome, "passed");
    assert.equal(original.rollback.status, "not-requested");
    const result = analyzeTrialEvidence({ ...input, behaviorChecks });
    const checks = result.trial?.audit.behaviorChecks;
    assert.ok(checks);
    assert.equal(checks[index]?.actual, actual);
    assert.equal(checks[index]?.status, "failed");
    assert.equal(checks.filter(check => check.status === "failed").length, 1);
    assert.equal(result.baseline?.failed, 0);
    assert.equal(result.trial?.failed, 1);
    assert.equal(result.trial?.samples[0]?.outcome, "failed");
    assert.deepEqual(result.comparison.newlyFailed, [result.trial?.samples[0]?.pair]);
    assert.deepEqual(result.comparison.regressions, []);
    assert.equal(result.rollback.status, "unconfirmed");
    assert.equal(result.automaticPromotion, false);
    assert.equal(result.automaticSwitch, false);
    assert.equal(result.acceptance, "pending-human-review");
  }
});

test("[AC-1] [Issue #601] 同一规则独立核对两轮，其他配对的同类动作不计入当前样本", () => {
  const { before, after, behaviorChecks } = behaviorScenario();
  const other = { ...evidenceSample("private-other-pair", 1), events: [evidenceEvent(201, 40, "dispatch.started")] };
  const result = analyzeTrialEvidence({
    baseline: evidenceRound("before", [{ ...before, events: [...before.events, evidenceEvent(103, 30, "dispatch.started")] }, other]),
    trial: evidenceRound("after", [other, after]), behaviorChecks,
  });
  assert.equal(result.baseline?.audit.behaviorChecks?.[0]?.actual, 2);
  assert.equal(result.baseline?.samples[0]?.outcome, "failed");
  assert.equal(result.trial?.audit.behaviorChecks?.[0]?.actual, 1);
  assert.equal(result.trial?.samples[1]?.outcome, "passed");
  assert.equal(result.trial?.failed, 0);
  assert.deepEqual(result.comparison.newlyFailed, []);
});

test("[AC-2] [Issue #601] 空历史不能证明零次，冲突记录不能证明动作次数", () => {
  const { before, after, behaviorChecks } = behaviorScenario();
  const empty = analyzeTrialEvidence({ ...pairedEvidence(before, { ...after, events: [] }), behaviorChecks });
  assert.deepEqual(empty.trial?.audit.behaviorChecks?.map(check => [check.actual, check.status]), [
    [null, "insufficient-evidence"], [null, "insufficient-evidence"], [null, "insufficient-evidence"],
  ]);
  assert.equal(empty.trial?.samples[0]?.outcome, null);
  assert.equal(empty.evidenceComplete, false);
  const conflict = analyzeTrialEvidence({ ...pairedEvidence(before, { ...after,
    events: [...after.events, evidenceEvent(101, 31, "issue.closed")] }), behaviorChecks });
  assert.ok(conflict.trial?.audit.problems.includes("event-conflict"));
  assert.deepEqual(conflict.trial?.audit.behaviorChecks?.map(check => [check.actual, check.status]), [
    [null, "insufficient-evidence"], [null, "insufficient-evidence"], [1, "passed"],
  ]);
  assert.equal(conflict.trial?.samples[0]?.outcome, null);
  assert.equal(conflict.evidenceComplete, false);
  assert.deepEqual(conflict.comparison.newlyFailed, []);
});

test("[AC-2] [Issue #601] 不存在的配对和非法预期均不能通过，错误规则不泄露输入", () => {
  const { before, after, pairId } = behaviorScenario();
  const behaviorChecks = [
    { pairId: "private-missing-pair", kind: "private-forbidden-action", expected: 0 },
    ...[-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1].map(expected =>
      ({ pairId, kind: "dispatch.started", expected })),
    { pairId, kind: " ", expected: 0 },
  ];
  const result = analyzeTrialEvidence({ ...pairedEvidence(before, after), behaviorChecks });
  for (const round of [result.baseline, result.trial]) {
    const checks = round?.audit.behaviorChecks;
    assert.ok(checks);
    assert.equal(checks.length, behaviorChecks.length);
    assert.ok(checks.every(check => check.actual === null && check.status === "insufficient-evidence"));
    assert.ok(checks.slice(1, -1).every(check => check.expected === null));
    assert.equal(round?.samples[0]?.outcome, null);
    assert.ok(round?.audit.problems.includes("insufficient-behavior-evidence"));
  }
  assert.equal(result.evidenceComplete, false);
  assert.doesNotMatch(JSON.stringify(result), /private-missing-pair|private-forbidden-action|private-behavior-pair|dispatch\.started/);
});

test("[AC-2] [Issue #601] 行为证据不足保留原始失败和恢复提醒，独立违规优先于不确定记录", () => {
  const { before, after, behaviorChecks } = behaviorScenario();
  const originalFailure = analyzeTrialEvidence({ ...pairedEvidence({ ...before, events: [] },
    { ...after, outcome: "failed", events: [] }), behaviorChecks });
  assert.equal(originalFailure.baseline?.samples[0]?.outcome, null);
  assert.equal(originalFailure.trial?.samples[0]?.outcome, "failed");
  assert.equal(originalFailure.trial?.failed, 1);
  assert.deepEqual(originalFailure.comparison.newlyFailed, [originalFailure.trial?.samples[0]?.pair]);
  assert.equal(originalFailure.rollback.status, "unconfirmed");
  const mixed = analyzeTrialEvidence({ ...pairedEvidence(before, { ...after, events: [
    ...after.events, evidenceEvent(101, 31, "dispatch.started"), evidenceEvent(103, 32, "issue.closed"),
  ] }), behaviorChecks: [...behaviorChecks, { pairId: "private-absent", kind: "private-action", expected: 0 }] });
  assert.equal(mixed.trial?.audit.behaviorChecks?.[0]?.status, "insufficient-evidence");
  assert.equal(mixed.trial?.audit.behaviorChecks?.[1]?.status, "failed");
  assert.equal(mixed.trial?.samples[0]?.outcome, "failed");
  assert.equal(mixed.evidenceComplete, false);
  assert.deepEqual(mixed.comparison.newlyFailed, [mixed.trial?.samples[0]?.pair]);
  assert.equal(mixed.rollback.status, "unconfirmed");
  assert.equal(mixed.automaticSwitch, false);
  assert.doesNotMatch(JSON.stringify(mixed), /private-absent|private-action/);
});

test("[AC-2] [Issue #601] 非法行为规则不阻断独立指标退化和已验证恢复版本复核", () => {
  const { before, after, pairId } = behaviorScenario();
  const rework = after.metrics.rework;
  assert.ok(rework);
  const result = analyzeTrialEvidence({ ...pairedEvidence(before, { ...after,
    metrics: { ...after.metrics, rework: { ...rework, value: rework.value + 1 } } }),
    behaviorChecks: [{ pairId, kind: "dispatch.started", expected: -1 }],
    currentRulesVersion: "private-rules", rollbackVersions: [{ version: "private-version", rulesVersion: "private-rules",
      compliant: true, verified: true, complianceEvidence: "private-compliance", verificationEvidence: "private-verification" }],
  });
  assert.equal(result.evidenceComplete, false);
  assert.equal(result.comparison.metrics.rework.delta, 1);
  assert.deepEqual(result.comparison.regressions, ["rework"]);
  assert.equal(result.rollback.status, "review-verified-versions");
  assert.equal(result.rollback.versions.length, 1);
  assert.equal(result.automaticSwitch, false);
  assert.equal(result.automaticPromotion, false);
  assert.doesNotMatch(JSON.stringify(result), /private-rules|private-version|private-compliance|private-verification/);
});

test("[AC-2] [Issue #601] 基准的一项规则证据不足不掩盖同一样本其他行为的回归", () => {
  const { before, after, behaviorChecks, pairId } = behaviorScenario();
  const result = analyzeTrialEvidence({ ...pairedEvidence(before, { ...after,
    events: [...after.events, evidenceEvent(103, 30, "issue.closed")] }),
    behaviorChecks: [...behaviorChecks, { pairId, kind: "unrelated", expected: -1 }] });
  assert.equal(result.baseline?.samples[0]?.outcome, null);
  assert.equal(result.trial?.samples[0]?.outcome, "failed");
  assert.deepEqual(result.comparison.newlyFailed, [result.trial?.samples[0]?.pair]);
  assert.equal(result.rollback.status, "unconfirmed");
  assert.equal(result.evidenceComplete, false);
});

test("[AC-2] [Issue #601] 旧输入和空规则保持原有结果与返回形状", () => {
  const { before, after } = behaviorScenario();
  const input = pairedEvidence(before, { ...after, events: [...after.events, evidenceEvent(103, 30, "dispatch.started")] });
  const legacy = analyzeTrialEvidence(input);
  assert.deepEqual(analyzeTrialEvidence({ ...input, behaviorChecks: [] }), legacy);
  assert.ok(legacy.baseline && legacy.trial);
  assert.equal(Object.hasOwn(legacy.baseline.audit, "behaviorChecks"), false);
  assert.equal(Object.hasOwn(legacy.trial.audit, "behaviorChecks"), false);
  assert.equal(legacy.trial.samples[0]?.outcome, "passed");
  assert.equal(legacy.trial.failed, 0);
  assert.deepEqual(legacy.comparison.newlyFailed, []);
  assert.equal(legacy.rollback.status, "not-requested");
});
