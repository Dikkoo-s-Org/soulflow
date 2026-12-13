import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { analyzeTrialEvidence, type TrialEvidenceInput } from "../../src/audit/report.mts";
import { openActivityStore } from "../../src/audit/store.mts";

type EvidenceRound = NonNullable<TrialEvidenceInput["baseline"]>;
type EvidenceSample = EvidenceRound["samples"][number];
type EvidenceEvent = EvidenceSample["events"][number];
type EvidenceAttempt = NonNullable<EvidenceSample["usage"]>[number]["direct"]["attempts"][number];

function evidenceEvent(id: number, at: number, kind: string, details: unknown = null,
  attemptId: string | null = "private-attempt"): EvidenceEvent {
  return { source: "private-source", row: { id, at, kind, details, attemptId, version: 1,
    flowId: "private-flow", subject: "private-subject" } };
}

function evidenceAttempt(id: string, tokens: number, overrides: Partial<EvidenceAttempt> = {}): EvidenceAttempt {
  return { id, origin: "host", stage: "development", startedAt: 1, status: "recorded", outcome: "completed",
    usage: { inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: tokens }, ...overrides };
}

function evidenceSample(id: string, interventions: number, overrides: Partial<EvidenceSample> = {}): EvidenceSample {
  return { id, pairId: id, outcome: "passed", evidence: `private-result-${id}`, events: [],
    usage: [{ issue: 386, direct: { attempts: [] } }],
    metrics: {
      interventions: { value: interventions, definition: "private-intervention-rule", unit: "count", evidence: "private-interventions" },
      rework: { value: 2, definition: "private-rework-rule", unit: "count", evidence: "private-rework" },
      totalCost: { value: 30, definition: "private-cost-rule", unit: "CNY", evidence: "private-cost", complete: true },
      quality: { value: 95, definition: "private-quality-rule", unit: "percent", evidence: "private-quality" },
    }, ...overrides };
}

function evidenceRound(id: string, samples: readonly EvidenceSample[], overrides: Partial<EvidenceRound> = {}): EvidenceRound {
  return { id, repository: "private-repository", scope: "private-scope", acceptanceVersion: "private-acceptance",
    acceptanceConditions: "private-conditions", fixed: { input: "private-input", model: "private-model", budget: "private-budget" },
    samples, ...overrides };
}

function pairedEvidence(before = evidenceSample("private-pair", 10), after = evidenceSample("private-pair", 3)): TrialEvidenceInput {
  return { baseline: evidenceRound("private-before", [before]), trial: evidenceRound("private-after", [after]) };
}

function withFinding(event: EvidenceEvent, reason: NonNullable<EvidenceEvent["finding"]>["reason"]): EvidenceEvent {
  return { ...event, finding: { reason, scope: "private-scope", policyVersion: "private-policy",
    links: { discovery: "private-discovery", experiment: "private-experiment", proposal: "private-proposal",
      issue: "private-issue", reverification: "private-reverification" } } };
}

function recordedZeroSample(id: string, interventions: number): EvidenceSample {
  return evidenceSample(id, interventions, {
    events: [
      evidenceEvent(1, 10, "request.submitted", { queued: true }, null),
      evidenceEvent(2, 10, "flow.resumed", { reason: "admission-claimed" }),
      evidenceEvent(3, 10, "phase.started"),
    ],
    usage: [{ issue: 386, direct: { attempts: [evidenceAttempt("zero", 0)] } }],
  });
}

test("AC-1 离线分析区分缺失的等待和用量记录与有凭据的零值", () => {
  const result = analyzeTrialEvidence(pairedEvidence(evidenceSample("pair", 10), recordedZeroSample("pair", 3)));
  assert.equal(result.baseline?.audit.waits.knownMs, 0);
  assert.equal(result.baseline?.audit.waits.totalMs, null);
  assert.equal(result.baseline?.audit.waits.queue.totalMs, null);
  assert.equal(result.baseline?.audit.waits.startup.totalMs, null);
  assert.equal(result.baseline?.audit.waits.human.totalMs, null);
  assert.ok(result.baseline?.audit.problems.includes("missing-event-history"));
  assert.equal(result.baseline?.modelUsage.known?.totalTokens, 0);
  assert.equal(result.baseline?.modelUsage.total, null);
  assert.ok(result.baseline?.modelUsage.problems.includes("missing-attempt-records"));
  assert.equal(result.trial?.audit.waits.totalMs, 0);
  assert.equal(result.trial?.audit.waits.pairs.length, 2);
  assert.equal(result.trial?.modelUsage.counts.recorded, 1);
  assert.equal(result.trial?.modelUsage.total?.totalTokens, 0);
});

test("AC-1 离线分析按事件身份去重，区分排队、领取后启动和显式人工响应，并合并交叠时间", () => {
  const queued = withFinding(evidenceEvent(1, 0, "request.submitted", { queued: true, text: "private-dialogue" }, null), "planning-wait");
  const events: EvidenceEvent[] = [queued, structuredClone(queued),
    evidenceEvent(2, 10, "flow.resumed", { reason: "admission-claimed" }),
    evidenceEvent(3, 15, "phase.started"),
    { ...evidenceEvent(4, 12, "review.pending"), human: { role: "pending", evidence: "private-pending-a" } },
    { ...evidenceEvent(5, 17, "review.pending"), human: { role: "pending", evidence: "private-pending-b" } },
    { ...evidenceEvent(6, 22, "review.responded"), human: { role: "response", pendingId: 4, evidence: "private-response-a" } },
    { ...evidenceEvent(7, 25, "review.responded"), human: { role: "response", pendingId: 5, evidence: "private-response-b" } },
    withFinding(evidenceEvent(8, 26, "validation.failed", { token: "private-credential" }), "validation-failed"),
    withFinding(evidenceEvent(9, 27, "validation.failed"), "validation-failed"),
    withFinding(evidenceEvent(10, 28, "worker.redispatched"), "redispatch"),
    withFinding(evidenceEvent(11, 29, "review.evidence-requested"), "evidence-gap"),
  ];
  const input = pairedEvidence(evidenceSample("private-pair", 10, { events }));
  const snapshot = structuredClone(input);
  const result = analyzeTrialEvidence(input);
  assert.deepEqual(result, analyzeTrialEvidence(input));
  assert.deepEqual(input, snapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  const audit = result.baseline?.audit;
  assert.ok(audit);
  assert.equal(audit.eventCount, 11);
  assert.equal(audit.waits.queue.totalMs, 10);
  assert.equal(audit.waits.startup.totalMs, 5);
  assert.equal(audit.waits.human.totalMs, 13);
  assert.equal(audit.waits.totalMs, 25);
  assert.equal(audit.waits.pairs.length, 4);
  assert.equal(audit.findings.length, 4);
  const failures = audit.findings.find(group => group.reason === "validation-failed");
  assert.equal(failures?.count, 2);
  assert.notEqual(failures?.occurrences[0]?.event, failures?.occurrences[1]?.event);
  assert.deepEqual(failures?.occurrences[0]?.missingLinks, []);
  assert.equal(Object.keys(failures?.occurrences[0]?.links ?? {}).length, 5);
  assert.equal(failures?.occurrences[0]?.sample, result.baseline?.samples[0]?.id);
});

test("AC-1 离线分析按范围和策略版本隔离同类审计发现", () => {
  const original = withFinding(evidenceEvent(1, 10, "validation.failed"), "validation-failed");
  assert.ok(original.finding);
  const events: EvidenceEvent[] = [
    original,
    { ...original, row: evidenceEvent(2, 11, "validation.failed").row },
    { ...evidenceEvent(3, 12, "validation.failed"), finding: { ...original.finding, scope: "another-scope" } },
    { ...evidenceEvent(4, 13, "validation.failed"), finding: { ...original.finding, policyVersion: "another-policy" } },
  ];
  const result = analyzeTrialEvidence(pairedEvidence(evidenceSample("pair", 10, { events })));
  const groups = result.baseline?.audit.findings;
  assert.ok(groups);
  assert.deepEqual(groups.map(group => group.count), [2, 1, 1]);
  const [originalGroup, otherScope, otherPolicy] = groups;
  assert.ok(originalGroup && otherScope && otherPolicy);
  assert.notEqual(originalGroup.scope, otherScope.scope);
  assert.equal(originalGroup.policyVersion, otherScope.policyVersion);
  assert.equal(originalGroup.scope, otherPolicy.scope);
  assert.notEqual(originalGroup.policyVersion, otherPolicy.policyVersion);
});

test("AC-1 离线分析标记身份冲突、缺失关联、倒置时间及未确认的等待端点", () => {
  const conflict = evidenceEvent(1, 10, "validation.failed");
  const events: EvidenceEvent[] = [conflict, evidenceEvent(1, 11, "validation.failed"),
    { ...conflict, source: "another-source" },
    evidenceEvent(2, 50, "request.submitted", { status: "queued" }),
    evidenceEvent(3, 40, "flow.resumed", { reason: "admission-claimed" }),
    evidenceEvent(4, 60, "phase.started", null, "different-attempt"),
    evidenceEvent(5, 61, "flow.resumed", { reason: "start-unconfirmed" }),
    evidenceEvent(6, 62, "request.submitted", { queued: true }),
    evidenceEvent(7, 63, "flow.resumed", { reason: "before-claim-failed" }),
    evidenceEvent(8, 64, "request.submitted", { queued: true }),
    { ...evidenceEvent(9, 65, "review.pending"), human: { role: "pending", evidence: "pending" } },
    { ...evidenceEvent(10, 66, "review.responded"), human: { role: "response", pendingId: 999, evidence: "response" } },
    { ...evidenceEvent(11, 67, "review.evidence-requested"), finding: { reason: "evidence-gap", scope: "scope",
      policyVersion: "v1", links: { discovery: "discovery" } } },
  ];
  const result = analyzeTrialEvidence(pairedEvidence(evidenceSample("private-pair", 10, { events })));
  const audit = result.baseline?.audit;
  assert.ok(audit);
  assert.equal(audit.conflicts.length, 1);
  assert.equal(audit.eventCount, 11);
  assert.equal(audit.waits.totalMs, null);
  assert.equal(audit.waits.knownMs, 0);
  const reasons = audit.waits.unknown.map(item => item.reason);
  for (const reason of ["invalid-time-order", "missing-claim", "start-unconfirmed", "before-claim-failed", "missing-response", "missing-pending"]) {
    assert.ok(reasons.includes(reason), reason);
  }
  assert.equal(audit.findings[0]?.occurrences[0]?.links.reverification, null);
  assert.ok(audit.findings[0]?.occurrences[0]?.missingLinks.includes("reverification"));
  assert.ok(audit.problems.includes("event-conflict"));
});

test("AC-1 离线分析跨工单共享回执只计一次，保留设备、纠正、失败续派和记录为零的尝试", () => {
  const shared = { flowId: "private-flow", attempts: [evidenceAttempt("shared", 20)] };
  const direct = [evidenceAttempt("first", 10), evidenceAttempt("first", 10),
    evidenceAttempt("correction", 4, { stage: "correction" }),
    evidenceAttempt("redispatch", 6, { outcome: "failed", stage: "development" }),
    evidenceAttempt("first", 3, { origin: "device" }), evidenceAttempt("zero", 0)];
  const sample = evidenceSample("private-pair", 10, { usage: [
    { issue: 386, direct: { attempts: direct }, shared },
    { issue: 387, direct: { attempts: [evidenceAttempt("first", 2)] }, shared: structuredClone(shared) },
  ] });
  const result = analyzeTrialEvidence(pairedEvidence(sample, { ...sample, metrics: evidenceSample("private-pair", 3).metrics }));
  const usage = result.baseline?.modelUsage;
  assert.ok(usage);
  assert.equal(usage.counts.recorded, 7);
  assert.equal(usage.total?.totalTokens, 45);
  assert.equal(result.trial?.modelUsage.total?.totalTokens, 45);
  assert.equal(usage.attempts.filter(attempt => attempt.kind === "shared").length, 1);
  assert.equal(usage.attempts.filter(attempt => attempt.origin === "device").length, 1);
  assert.equal(usage.attempts.filter(attempt => attempt.outcome === "failed").length, 1);
  assert.ok(usage.attempts.some(attempt => attempt.status === "recorded" && attempt.usage?.totalTokens === 0));
  assert.equal(result.comparison.metrics.totalCost.before.value, 30);
});

test("AC-1 离线分析将保存中、运行中、缺失及冲突用量与已知小计分开", () => {
  const incomplete = (["missing", "running", "saving"] as const).map(status => ({
    id: status, status, stage: "development", origin: "host" as const, startedAt: 1,
  }));
  const attempts = [...incomplete, evidenceAttempt("known", 8), evidenceAttempt("conflict", 1), evidenceAttempt("conflict", 2)];
  const sample = evidenceSample("private-pair", 10, { usage: [{ issue: 386, direct: { attempts } }] });
  const result = analyzeTrialEvidence(pairedEvidence(sample));
  const usage = result.baseline?.modelUsage;
  assert.ok(usage);
  assert.deepEqual(usage.counts, { recorded: 1, missing: 1, running: 1, saving: 1, conflict: 1, invalid: 0 });
  assert.equal(usage.known?.totalTokens, 8);
  assert.equal(usage.total, null);
  assert.equal(result.evidenceComplete, false);
});

test("AC-1 离线分析使用显式完整历史，原审计报告仍只展示最近 60 条业务事件", t => {
  const store = openActivityStore(":memory:", () => 1000);
  t.after(() => store.close());
  for (let index = 0; index < 65; index++) {
    assert.equal(store.record({ kind: "validation.failed", flowId: "flow" }), true);
  }
  const original = store.report(7);
  const events = store.readFlowHistory("flow").map(row => withFinding({ source: "audit", row }, "validation-failed"));
  const result = analyzeTrialEvidence(pairedEvidence(evidenceSample("private-pair", 10, { events })));
  assert.equal(original.recent.length, 60);
  assert.equal(result.baseline?.audit.findings[0]?.count, 65);
  assert.deepEqual(store.report(7), original);
  assert.equal(store.readFlowHistory("flow").length, 65);
});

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

class AuditElement extends EventTarget {
  children: AuditElement[] = [];
  dataset: Record<string, string> = {};
  hidden = false;
  open = false;
  value = "";
  private text: string;

  constructor(text = "") {
    super();
    this.text = text;
  }

  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(text: string) { this.replaceChildren(); this.text = text; }
  append(...children: AuditElement[]) { this.children.push(...children); }
  replaceChildren(...children: AuditElement[]) { this.children = children; this.text = ""; }
  querySelectorAll(_selector: string) { return this.children.flatMap(row => row.children.filter(child => child.open)); }
  setAttribute() {}
}

async function auditViewFixture(t: TestContext) {
  const elements = new Map<string, AuditElement>();
  function element(selector: string) {
    let current = elements.get(selector);
    if (!current) {
      current = new AuditElement();
      elements.set(selector, current);
    }
    return current;
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: element } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });

  const range = element("#audit-range");
  const logType = element("#audit-log-type");
  range.value = "7";
  logType.value = "business";
  const queries = new Map<string, Array<(response: Response) => void>>();
  t.mock.method(globalThis, "fetch", (input: unknown) => {
    if (input === "/api/activity") return Promise.resolve(new Response(null, { status: 200 }));
    const url = new URL(String(input), "http://workbench.invalid");
    assert.equal(url.pathname, "/api/audit");
    const days = url.searchParams.get("days");
    assert.ok(days);
    const pending = queries.get(days) ?? [];
    queries.set(days, pending);
    return new Promise<Response>(resolve => { pending.push(resolve); });
  });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  async function select(days: string, index = 0) {
    await flush();
    const resolve = queries.get(days)?.splice(index, 1)[0];
    assert.ok(resolve, `缺少 ${days} 天的查询`);
    return resolve;
  }
  async function respond(days: string, ...result: [count: number, label: string] | [status: 403]) {
    const resolve = await select(days);
    if (result.length === 1) {
      resolve(new Response(null, { status: 403 }));
      return flush();
    }
    const [count, label] = result;
    resolve(Response.json({
      generatedAt: 1000, missed: false,
      thresholds: { repeatClickMs: 600, quickReturnMs: 1500, insightMinCount: 2 },
      totals: { "request.submitted": count }, clicks: [], transitions: [],
      recent: [{ id: 1, at: 1000, kind: "request.submitted", details: { text: `流程 ${label}` } }],
      interactions: [{ id: 2, at: 1000, kind: "ui.click", view: "home", control: "open-audit", subject: `操作 ${label}` }],
    }));
    await flush();
  }
  function assertReport(count: number, log: string) {
    assert.equal(element("#audit-totals").children[0]?.children[1]?.textContent, String(count));
    assert.ok(element("#audit-events").textContent.includes(log));
    assert.equal(element("#audit-log-count").textContent, "显示 1 条");
  }
  function assertEmpty() {
    for (const selector of ["#audit-totals", "#audit-clicks", "#audit-paths", "#audit-insights", "#audit-events",
      "#audit-log-count", "#audit-status", "#audit-click-rule", "#audit-return-rule"]) {
      assert.equal(element(selector).textContent, "", selector);
    }
  }
  const { createAuditView } = await import(new URL("../../src/workbench/public/audit.mjs", import.meta.url).href);
  const view = createAuditView((_tag: string, _className?: string, text?: string) => new AuditElement(text));
  return { view, element, range, logType, select, respond, flush, assertReport, assertEmpty };
}

test("AC-1 审计刷新收到 403 后清空已显示报告", async t => {
  const { view, respond, assertReport, assertEmpty } = await auditViewFixture(t);
  const initial = view.refresh();
  await respond("7", 17, "AC-1 合成审计记录");
  await initial;
  assertReport(17, "流程 AC-1 合成审计记录");

  const refresh = view.refresh();
  await respond("7", 403);
  await refresh;
  assertEmpty();
});

test("成员切换清空旧审计报告，旧请求迟到的 403 不影响新报告", async t => {
  const { view, element, range, select, respond, assertReport, assertEmpty } = await auditViewFixture(t);
  const initial = view.refresh();
  await respond("7", 17, "旧成员审计记录");
  await initial;
  assertReport(17, "流程 旧成员审计记录");

  const oldRefresh = view.refresh();
  const resolveOld = await select("7");
  view.invalidate();
  assertEmpty();

  range.value = "1";
  const newRefresh = view.refresh();
  await respond("1", 1, "新成员一天审计记录");
  await newRefresh;
  assertReport(1, "流程 新成员一天审计记录");

  resolveOld(new Response(null, { status: 403 }));
  await oldRefresh;
  assertReport(1, "流程 新成员一天审计记录");
  assert.ok(!element("#audit-events").textContent.includes("旧成员审计记录"));
});

test("AC-3 审计区重开保留 30 天和记录类型，迟到的 7 天报告不覆盖结果", async t => {
  const { view, element, range, logType, respond, flush, assertReport } = await auditViewFixture(t);
  const sevenDays = view.refresh();
  await flush();
  range.value = "30";
  range.dispatchEvent(new Event("change"));
  logType.value = "interaction";
  logType.dispatchEvent(new Event("change"));
  await respond("30", 30, "最近 30 天");
  assertReport(30, "操作 最近 30 天");

  const panel = element("#audit");
  panel.hidden = true;
  await flush();
  panel.hidden = false;
  const reopened = view.refresh();
  assert.equal(range.value, "30");
  assert.equal(logType.value, "interaction");
  assertReport(30, "操作 最近 30 天");
  await respond("30", 31, "重开后的 30 天");
  await reopened;
  await respond("7", 7, "迟到的 7 天");
  await sevenDays;
  assertReport(31, "操作 重开后的 30 天");
  assert.equal(range.value, "30");
  assert.equal(logType.value, "interaction");
});

test("AC-5 切换成员或登录失效时立即清空审计区，迟到的成功查询无法恢复旧报告", async t => {
  for (const reason of ["切换成员", "登录失效"]) {
    await t.test(reason, async t => {
      const { view, element, logType, respond, assertReport, assertEmpty } = await auditViewFixture(t);
      const initial = view.refresh();
      await respond("7", 2, "原成员");
      await initial;
      assertReport(2, "流程 原成员");
      assert.ok(element("#audit-status").textContent);

      const held = view.refresh();
      await Promise.resolve();
      view.invalidate();
      assertEmpty();
      logType.value = "interaction";
      logType.dispatchEvent(new Event("change"));
      assertEmpty();
      if (reason === "切换成员") {
        const current = view.refresh();
        // 两次查询的范围相同，先放行旧请求，验证它在新报告到达前也不能填回页面。
        await respond("7", 99, "迟到的原成员");
        await held;
        assertEmpty();
        await respond("7", 3, "当前成员");
        await current;
        assertReport(3, "操作 当前成员");
      } else {
        await respond("7", 99, "迟到的原成员");
        await held;
        assertEmpty();
      }
    });
  }
});
