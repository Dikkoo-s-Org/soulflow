import assert from "node:assert/strict";
import test from "node:test";
import { analyzeTrialEvidence } from "../../../src/audit/report.mts";
import { openActivityStore } from "../../../src/audit/store.mts";
import {
  type EvidenceEvent, evidenceEvent, evidenceAttempt, evidenceSample, pairedEvidence, withFinding, recordedZeroSample,
} from "./fixtures.mts";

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

function trialTokenUsage(inputTokens: number, cachedInputTokens: number, outputTokens: number,
  reasoningOutputTokens: number, totalTokens: number) {
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

const boundaryUsage = trialTokenUsage(10, 10, 4, 4, 14);
const contradictoryUsages = [
  { name: "缓存输入超过输入", usage: trialTokenUsage(10, 11, 4, 4, 14) },
  { name: "推理输出超过输出", usage: trialTokenUsage(10, 10, 4, 5, 14) },
  { name: "总数与输入输出之和不符", usage: trialTokenUsage(0, 0, 0, 0, 1234) },
];

function trialTokenAttempt(id: string, usage: ReturnType<typeof trialTokenUsage>) {
  return { ...evidenceAttempt(id, usage.totalTokens), usage };
}

function analyzeTokenAttempts(attempts: ReturnType<typeof trialTokenAttempt>[]) {
  const sample = { ...recordedZeroSample("pair", 10), usage: [{ issue: 386, direct: { attempts } }] };
  return analyzeTrialEvidence(pairedEvidence(sample, recordedZeroSample("pair", 3)));
}

for (const { name, usage } of contradictoryUsages) {
  test(`[AC-1] [Issue #588] ${name}时排除异常尝试并保留合法小计`, () => {
    const valid = trialTokenAttempt("valid", boundaryUsage);
    const control = analyzeTokenAttempts([valid]);
    const complete = control.baseline?.modelUsage;
    assert.ok(complete);
    assert.equal(complete.counts.recorded, 1);
    assert.equal(complete.counts.invalid, 0);
    assert.equal(complete.attempts[0]?.status, "recorded");
    assert.deepEqual(complete.attempts[0]?.usage, boundaryUsage);
    assert.deepEqual(complete.known, boundaryUsage);
    assert.deepEqual(complete.total, boundaryUsage);
    assert.equal(control.evidenceComplete, true);

    const result = analyzeTokenAttempts([valid, trialTokenAttempt("invalid", usage)]);
    const modelUsage = result.baseline?.modelUsage;
    assert.ok(modelUsage);
    assert.equal(modelUsage.attempts.length, 2);
    assert.equal(modelUsage.counts.recorded, 1);
    assert.equal(modelUsage.counts.invalid, 1);
    assert.equal(modelUsage.attempts[0]?.status, "recorded");
    assert.deepEqual(modelUsage.attempts[0]?.usage, boundaryUsage);
    assert.equal(modelUsage.attempts[1]?.status, "invalid");
    assert.equal(modelUsage.attempts[1]?.usage, null);
    assert.ok(modelUsage.problems.includes("usage-invalid"));
    assert.deepEqual(modelUsage.known, boundaryUsage);
    assert.equal(modelUsage.total, null);
    assert.equal(result.evidenceComplete, false);
  });

  test(`[AC-2] [Issue #588] 同身份回执出现${name}时优先判为冲突`, () => {
    const result = analyzeTokenAttempts([
      trialTokenAttempt("valid", boundaryUsage),
      trialTokenAttempt("conflict", boundaryUsage),
      trialTokenAttempt("conflict", usage),
    ]);
    const modelUsage = result.baseline?.modelUsage;
    assert.ok(modelUsage);
    assert.equal(modelUsage.attempts.length, 2);
    assert.equal(modelUsage.counts.recorded, 1);
    assert.equal(modelUsage.counts.conflict, 1);
    assert.equal(modelUsage.counts.invalid, 0);
    assert.equal(modelUsage.attempts[1]?.status, "conflict");
    assert.equal(modelUsage.attempts[1]?.usage, null);
    assert.ok(modelUsage.problems.includes("usage-conflict"));
    assert.ok(!modelUsage.problems.includes("usage-invalid"));
    assert.deepEqual(modelUsage.known, boundaryUsage);
    assert.equal(modelUsage.total, null);
    assert.equal(result.evidenceComplete, false);
  });
}

test("[AC-2] [Issue #588] 缓存和推理相等边界及五项全零均保留为已记录用量", () => {
  const zero = trialTokenUsage(0, 0, 0, 0, 0);
  const result = analyzeTokenAttempts([trialTokenAttempt("boundary", boundaryUsage), trialTokenAttempt("zero", zero)]);
  const modelUsage = result.baseline?.modelUsage;
  assert.ok(modelUsage);
  assert.equal(modelUsage.counts.recorded, 2);
  assert.equal(modelUsage.counts.invalid, 0);
  assert.deepEqual(modelUsage.attempts.map(attempt => attempt.status), ["recorded", "recorded"]);
  assert.deepEqual(modelUsage.attempts.map(attempt => attempt.usage), [boundaryUsage, zero]);
  assert.deepEqual(modelUsage.known, boundaryUsage);
  assert.deepEqual(modelUsage.total, boundaryUsage);
  assert.equal(result.evidenceComplete, true);
});

test("[AC-2] [Issue #588] 两个工单投影只累计一次共享尝试并保留各自直接用量", () => {
  const shared = { flowId: "shared-flow", attempts: [trialTokenAttempt("shared", boundaryUsage)] };
  const sample = { ...recordedZeroSample("pair", 10), usage: [
    { issue: 386, direct: { attempts: [trialTokenAttempt("direct", trialTokenUsage(2, 1, 1, 0, 3))] }, shared },
    { issue: 387, direct: { attempts: [trialTokenAttempt("direct", trialTokenUsage(3, 0, 2, 1, 5))] },
      shared: structuredClone(shared) },
  ] };
  const result = analyzeTrialEvidence(pairedEvidence(sample, recordedZeroSample("pair", 3)));
  const modelUsage = result.baseline?.modelUsage;
  assert.ok(modelUsage);
  assert.equal(modelUsage.counts.recorded, 3);
  assert.equal(modelUsage.attempts.filter(attempt => attempt.kind === "shared").length, 1);
  assert.equal(modelUsage.attempts.filter(attempt => attempt.kind === "direct").length, 2);
  assert.deepEqual(modelUsage.known, trialTokenUsage(15, 11, 7, 5, 22));
  assert.deepEqual(modelUsage.total, modelUsage.known);
  assert.equal(result.evidenceComplete, true);
});

test("[AC-2] [Issue #588] 两份合法回执累计超过安全整数范围时隐藏小计和总计", () => {
  const maximum = Number.MAX_SAFE_INTEGER;
  const result = analyzeTokenAttempts([
    trialTokenAttempt("maximum", trialTokenUsage(maximum, 0, 0, 0, maximum)),
    trialTokenAttempt("one", trialTokenUsage(1, 0, 0, 0, 1)),
  ]);
  const modelUsage = result.baseline?.modelUsage;
  assert.ok(modelUsage);
  assert.equal(modelUsage.counts.recorded, 2);
  assert.equal(modelUsage.counts.invalid, 0);
  assert.ok(modelUsage.problems.includes("usage-overflow"));
  assert.equal(modelUsage.known, null);
  assert.equal(modelUsage.total, null);
  assert.equal(result.evidenceComplete, false);
});

test("[AC-2] [Issue #588] 仅缺失用量时仍保留新增失败及独立回滚复核判断", () => {
  const baseline = { ...recordedZeroSample("pair", 10), outcome: "passed" as const };
  const trial = { ...recordedZeroSample("pair", 3), outcome: "failed" as const };
  const rollbackEvidence = {
    currentRulesVersion: "rules-v1",
    rollbackVersions: [{ version: "previous", rulesVersion: "rules-v1", compliant: true, verified: true,
      complianceEvidence: "compliance", verificationEvidence: "verification" }],
  };
  const complete = analyzeTrialEvidence({ ...pairedEvidence(baseline, trial), ...rollbackEvidence });
  const missing = analyzeTrialEvidence({ ...pairedEvidence(baseline, { ...trial, usage: [] }), ...rollbackEvidence });
  assert.equal(complete.evidenceComplete, true);
  assert.equal(complete.comparison.newlyFailed.length, 1);
  assert.deepEqual(complete.comparison.newlyFailed, [complete.trial?.samples[0]?.pair]);
  assert.equal(complete.rollback.status, "review-verified-versions");
  assert.equal(complete.rollback.versions.length, 1);
  assert.equal(missing.evidenceComplete, false);
  assert.ok(missing.trial?.modelUsage.problems.includes("missing-usage-projection"));
  assert.equal(missing.trial?.modelUsage.total, null);
  assert.deepEqual(missing.comparison.newlyFailed, complete.comparison.newlyFailed);
  assert.deepEqual(missing.rollback, complete.rollback);
  assert.equal(missing.automaticSwitch, false);
  assert.equal(missing.automaticPromotion, false);
  assert.equal(missing.acceptance, "pending-human-review");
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
