import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, } from "../../src/connections/issue-tracker.mts";
import { createCodexTicketSourceReviewer } from "../../src/workbench/review-adapters/quality.mts";
import { currentDevelopmentPlan, } from "../../src/planning/conversation/flow.mts";
import { createPlanningFileCatalog } from "../../src/connections/git/sources.mts";
import { createGitHubSelector, readGitHubSelection } from "../../src/planning/github-selection.mts";
import { qualityPacket, reviewQuality } from "../../src/planning/tickets/quality.mts";
import type { TicketSourcePacket } from "../../src/planning/tickets/quality/source-review.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import type { Claim, } from "../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { makeIssue, available, route, readable, up, down } from "./fixtures/batch.mts";
import { replayPlanning, type ReplayReceipt, type ReplayReview, type ReplayRun, type ReplaySample,
  type ReplayScope } from "../../src/planning/conversation/artifacts.mts";

async function replaySample(): Promise<ReplaySample> {
  const flow = await readyQualityFlow("为现有格式化函数补充边界测试");
  flow.project = { repository: { revision: "a".repeat(40), commits: [] },
    plan: { status: "read" }, github: { status: "read", repo: "example/format" } };
  flow.clarifications = [{ cardId: "card", questionId: "question", question: "测试范围", answer: "仅补充空字符串用例" }];
  return { flow, editableFiles: [{ path: "tests/format.test.mts", text: "export {};" }],
    readOnlySources: { "src/format.mts": "export {};" }, inputComplete: true,
    scope: { criteria: ["AC-1 空字符串返回空结果"], dependencies: [], risks: [], risk: "low" },
    acceptanceConfirmed: true,
    preflight: { planning: "fixed-planner", review: "fixed-reviewer" } };
}

function replayEvidence(sample: Pick<ReplaySample, "editableFiles" | "scope">): ReplayScope {
  return { paths: sample.editableFiles.map(file => file.path), criteria: sample.scope.criteria ?? [],
    dependencies: sample.scope.dependencies ?? [], risks: sample.scope.risks ?? [], risk: sample.scope.risk ?? "high" };
}

function replayCallbacks() {
  let planning = 0, reviews = 0;
  const receipt = (role: "planning" | "review"): ReplayReceipt => ({ id: randomUUID(), source: "fixture",
    configuration: role === "planning" ? "fixed-planner" : "fixed-reviewer", usage: { inputTokens: 7, outputTokens: 3 } });
  const run: ReplayRun = async ({ stages }) => {
    planning++;
    await setImmediate();
    const fields = stages.flatMap(({ phase }) => phase.fields.map(field => [field, `已核对${field}`]));
    return { text: JSON.stringify(Object.fromEntries(fields)), receipt: receipt("planning") };
  };
  const review: ReplayReview = async ({ sample, flow }) => {
    reviews++;
    assert.equal(flow.outputs.length, 5);
    assert.equal(Object.isFrozen(flow.outputs), true);
    assert.equal(Object.isFrozen(flow.outputs[0]?.artifacts), true);
    assert.equal(Object.isFrozen(sample.readOnlySources), true);
    return { verdict: "pass", reason: "逐项复核通过", receipt: receipt("review"), scope: replayEvidence(sample) };
  };
  return { run, review, counts: () => ({ planning, reviews }) };
}

test("AC-1 合格样本合并前三阶段，保留六类产物、历史版本、澄清和来源并隔离两组", async () => {
  const sample = await replaySample();
  const original = structuredClone(sample);
  const callbacks = replayCallbacks();
  const batches: string[][] = [];
  const run: ReplayRun = async (input, signal) => {
    batches.push(input.stages.map(stage => stage.phase.title));
    assert.equal(input.sample.flow.prompt, original.flow.prompt);
    assert.equal(input.flow.prompt, original.flow.prompt);
    assert.deepEqual(input.sample.readOnlySources, original.readOnlySources);
    input.sample.flow.prompt = "回调中的修改";
    input.flow.outputs.length = 0;
    return callbacks.run(input, signal);
  };
  const { pairs, statistics } = await replayPlanning([sample], run, callbacks.review);
  assert.deepEqual(callbacks.counts(), { planning: 8, reviews: 2 });
  assert.deepEqual(batches.map(batch => batch.length), [1, 1, 1, 1, 1, 3, 1, 1]);
  assert.deepEqual(batches[5], ["调研", "需求澄清", "技术选型"]);
  assert.deepEqual(sample, original);
  assert.equal(statistics.compactCompleted, 1);
  const pair = pairs[0];
  assert.ok(pair?.eligible);
  const baseline = pair.baseline.attempts[0], experiment = pair.experiment.attempts[0];
  assert.ok(baseline && experiment);
  assert.notEqual(baseline.outputs, experiment.outputs);
  assert.deepEqual(baseline.outputs, experiment.outputs);
  const artifacts = experiment.outputs.flatMap(output => output.artifacts);
  assert.deepEqual(artifacts.map(item => item.kind), ["research", "requirements", "technology", "prd", "development-plan", "ticket-drafts"]);
  const previous = original.flow.outputs.flatMap(output => output.artifacts);
  for (const artifact of artifacts) {
    const old = previous.find(item => item.kind === artifact.kind);
    assert.ok(old);
    assert.equal(artifact.version, old.version + 1);
    assert.deepEqual(artifact.replaces, { id: old.id, version: old.version });
    assert.deepEqual(artifact.clarificationInputs, [{ cardId: "card", questionId: "question" }]);
    assert.deepEqual(artifact.repositorySource, { repo: "example/format", revision: "a".repeat(40) });
    assert.ok(artifact.sections.every(section => section.text === `已核对${section.title}`));
  }
  const ref = (kind: string) => {
    const artifact = artifacts.find(item => item.kind === kind);
    assert.ok(artifact);
    return { id: artifact.id, version: artifact.version };
  };
  assert.deepEqual(artifacts[0]?.upstream, [{ id: original.flow.source.id, version: original.flow.source.version }]);
  assert.deepEqual(artifacts[1]?.upstream, [ref("research")]);
  assert.deepEqual(artifacts[2]?.upstream, [ref("requirements")]);
  assert.deepEqual(artifacts[3]?.upstream, [ref("requirements")]);
  assert.deepEqual(artifacts[4]?.upstream, [ref("prd"), ref("technology")]);
  assert.deepEqual(artifacts[5]?.upstream, [ref("development-plan")]);
  assert.equal(pair.experiment.firstReview?.verdict, "pass");
  assert.equal(currentDevelopmentPlan(sample.flow)?.version, currentDevelopmentPlan(original.flow)?.version);
});

test("AC-1 回放沿用已生成的最新历史版本并保留原会话及发起者", async () => {
  const sample = await replaySample();
  const previous = sample.flow.outputs.flatMap(output => output.artifacts);
  const firstCallbacks = replayCallbacks();
  const first = await replayPlanning([sample], firstCallbacks.run, firstCallbacks.review);
  const baseline = first.pairs[0]?.baseline;
  const generated = baseline?.attempts[0]?.outputs;
  assert.ok(baseline?.completed && generated);
  const archived = generated.flatMap(output => output.artifacts);
  sample.flow.planHistory = [...previous, ...archived];
  sample.flow.requestedBy = "original-member";
  const snapshot = structuredClone(sample);
  const callbacks = replayCallbacks();
  const result = await replayPlanning([sample], callbacks.run, async (input, signal) => {
    assert.equal(input.flow.requestedBy, "original-member");
    assert.equal(Object.hasOwn(input, "strategy"), false);
    assert.equal(Object.hasOwn(input, "calls"), false);
    assert.throws(() => Object.defineProperty(input.flow, "requestedBy", { value: "other" }));
    return callbacks.review(input, signal);
  });
  assert.deepEqual(sample, snapshot);
  assert.equal(result.statistics.failed, 0);
  for (const group of [result.pairs[0]?.baseline, result.pairs[0]?.experiment]) {
    assert.ok(group?.completed);
    const attempt = group.attempts[0];
    assert.ok(attempt);
    for (const artifact of attempt.outputs.flatMap(output => output.artifacts)) {
      const old = archived.find(item => item.kind === artifact.kind);
      assert.ok(old);
      assert.equal(artifact.version, old.version + 1);
      assert.deepEqual(artifact.replaces, { id: old.id, version: old.version });
    }
  }
});

test("AC-1 不完整输入、非测试编辑、依赖、风险及范围冲突均禁止简版", async () => {
  const original = await replaySample();
  const samples: ReplaySample[] = [
    { ...original, inputComplete: false },
    { ...original, editableFiles: [{ path: "tests/new.test.mts" }] },
    { ...original, editableFiles: [{ path: "src/format.mts", text: "" }], readOnlySources: {} },
    { ...original, editableFiles: [...original.editableFiles, { path: "tests/other.test.mts", text: "" }] },
    { ...original, editableFiles: [{ path: "../format.test.mts", text: "" }] },
    { ...original, editableFiles: [] },
    { ...original, scope: { ...original.scope, criteria: [] } },
    { ...original, scope: { ...original.scope, criteria: new Array<string>(1) } },
    { ...original, scope: { ...original.scope, dependencies: ["#12"] } },
    { ...original, scope: { ...original.scope, risks: ["迁移"] } },
    { ...original, scope: { criteria: ["AC-1"], dependencies: [], risks: [] } },
    { ...original, scope: { ...original.scope, risk: "medium" } },
    { ...original, readOnlySources: { "tests/format.test.mts": "冲突" } },
    ...["权限", "并发", "迁移"].map(risk => ({ ...original, flow: { ...original.flow, prompt: `补充${risk}测试` } })),
  ];
  const callbacks = replayCallbacks();
  const result = await replayPlanning(samples, callbacks.run, callbacks.review);
  assert.equal(result.statistics.eligible, 0);
  assert.equal(callbacks.counts().planning, samples.length * 10);
  for (const pair of result.pairs) {
    assert.ok(pair.reasons.length);
    assert.equal(pair.experiment.attempts[0]?.strategy, "full");
    assert.equal(pair.experiment.fallback, null);
    assert.equal(pair.baseline.attempts[0]?.calls.filter(call => call.role === "planning").length, 5);
    assert.equal(pair.experiment.attempts[0]?.calls.filter(call => call.role === "planning").length, 5);
  }
  assert.equal(result.pairs[0]?.experiment.completed, false);
  assert.match(result.pairs[0]?.experiment.attempts[0]?.failure ?? "", /依据不完整/);
});

test("AC-1 等价的编辑路径和只读路径禁止简版并阻塞两组复核", async () => {
  const sample = await replaySample();
  const samples = ["./tests/format.test.mts", "tests//format.test.mts", "tests/helpers/../format.test.mts"]
    .map(path => ({ ...sample, readOnlySources: { ...sample.readOnlySources, [path]: "export {};" } }));
  const callbacks = replayCallbacks();
  const { pairs, statistics } = await replayPlanning(samples, callbacks.run, callbacks.review);
  assert.equal(pairs.length, samples.length);
  assert.equal(statistics.eligible, 0);
  assert.deepEqual(callbacks.counts(), { planning: samples.length * 10, reviews: 0 });
  for (const pair of pairs) {
    assert.deepEqual(pair.reasons, ["编辑与只读范围冲突"]);
    for (const group of [pair.baseline, pair.experiment]) {
      assert.deepEqual(group.attempts.map(attempt => attempt.strategy), ["full"]);
      assert.equal(group.completed, false);
      assert.match(group.attempts[0]?.failure ?? "", /阻塞复核/);
    }
  }
});

test("AC-1 调用方未确认时，内容具体的验收条件仍走完整流程", async () => {
  const legacy = await replaySample();
  delete legacy.acceptanceConfirmed;
  const samples = [legacy, { ...legacy, acceptanceConfirmed: false }];
  const callbacks = replayCallbacks();
  const { pairs, statistics } = await replayPlanning(samples, callbacks.run, callbacks.review);
  assert.equal(statistics.eligible, 0);
  assert.deepEqual(callbacks.counts(), { planning: 20, reviews: 4 });
  for (const pair of pairs) {
    assert.deepEqual(pair.reasons, ["调用方尚未确认冻结的验收条件"]);
    assert.deepEqual(pair.experiment.attempts.map(attempt => attempt.strategy), ["full"]);
    assert.equal(pair.experiment.completed, true);
  }
});

test("AC-1 已标为确认的验收条件缺少说明、结果待定或仍在提问时走完整流程", async () => {
  const sample = await replaySample();
  const samples = [["AC-1"], ["**AC-1**、AC-2"], ["AC-1 x"], ["AC-1 待定"], ["AC-1 预期结果：待确认"],
    ["AC-1 TBD"], ["AC-1 空字符串的预期结果待确认"], ["AC-1 空字符串的返回值仍待确认，需产品答复"],
    ["AC-1 空字符串返回空结果（待确认）"], ["AC-1 For empty input, expected result is TBD"],
    ["AC-1 空字符串的预期结果尚未确定"], ["AC-1 空字符串应该返回什么？"],
    ["AC-1 空字符串的预期结果：TBD"], ["AC-1 空字符串的返回值仍为 tbc，需产品答复"],
    ["AC-1 **空字符串应该返回什么？**"], ["AC-1 空字符串的预期结果：**TBD**"],
    ["AC-1 _空字符串应该返回什么？_"], ["AC-1 空字符串的预期结果：__TBD__，需产品答复"],
    ["AC-1 空字符串返回空结果", "AC-2 非法输入的预期结果：TBD"]]
    .map(criteria => ({ ...sample, acceptanceConfirmed: true, scope: { ...sample.scope, criteria } }));
  const callbacks = replayCallbacks();
  const { pairs, statistics } = await replayPlanning(samples, callbacks.run, callbacks.review);
  assert.equal(statistics.eligible, 0);
  assert.equal(callbacks.counts().planning, samples.length * 10);
  for (const pair of pairs) {
    assert.deepEqual(pair.reasons, ["验收条件缺少具体说明或仍待确认"]);
    assert.equal(pair.experiment.attempts[0]?.strategy, "full");
    assert.equal(pair.experiment.completed, true);
  }
});

test("AC-1 调用方确认界面应显示“待确认”或“TBD”字样时允许简版", async () => {
  const sample = await replaySample();
  sample.scope.criteria = ["AC-1 空字符串时，界面显示**“待确认”**字样", "AC-2 切换到英文后，预期结果为显示“TBD”字样"];
  const callbacks = replayCallbacks();
  const { pairs } = await replayPlanning([sample], callbacks.run, callbacks.review);
  assert.equal(pairs[0]?.eligible, true);
  assert.deepEqual(pairs[0]?.reasons, []);
  assert.equal(pairs[0]?.experiment.attempts[0]?.strategy, "compact");
  assert.equal(pairs[0]?.experiment.completed, true);
});

test("AC-1 范围、依赖、风险或验收变化从冻结输入完整重跑一次，保留首次复核及回退失败", async () => {
  const sample = await replaySample();
  const expected = replayEvidence(sample);
  for (const change of [{ paths: ["tests/other.test.mts"] }, { dependencies: ["#2"] },
    { risks: ["并发"] }, { risk: "high" as const }, { criteria: ["AC-2"] }]) {
    const callbacks = replayCallbacks();
    const starts: number[] = [];
    const result = await replayPlanning([sample], async (input, signal) => {
      if (input.stages[0]?.phase.title === "调研") starts.push(input.flow.outputs.length);
      return callbacks.run(input, signal);
    }, async (input, signal) => {
      const answer = await callbacks.review(input, signal);
      if (callbacks.counts().reviews === 2) return { ...answer, verdict: "revise", scope: { ...expected, ...change } };
      return answer;
    });
    const group = result.pairs[0]?.experiment;
    assert.ok(group);
    assert.deepEqual(starts, [0, 0, 0]);
    assert.deepEqual(callbacks.counts(), { planning: 13, reviews: 3 });
    assert.equal(group.attempts.length, 2);
    assert.ok(group.attempts[0]?.drift?.length);
    assert.equal(group.firstReview?.verdict, "revise");
    assert.equal(group.attempts[1]?.review?.verdict, "pass");
    assert.equal(group.elapsedMs, group.attempts[0]?.review?.elapsedMs);
    assert.equal(group.completed, true);
    assert.equal(group.usage.totalTokens, 100);
    assert.equal(group.fallback?.usage.totalTokens, 60);
    assert.equal(result.statistics.usage.fallback.totalTokens, 60);
    assert.equal(result.statistics.fallbackCount, 1);
    assert.equal(result.statistics.failures.length, 1);
  }
  const callbacks = replayCallbacks();
  const failed = await replayPlanning([sample], async (input, signal) => {
    if (callbacks.counts().planning === 8) throw new Error("完整重跑失败");
    const answer = await callbacks.run(input, signal);
    return callbacks.counts().planning === 8 ? { ...answer, scope: { ...expected, paths: ["tests/other.test.mts"] } } : answer;
  }, callbacks.review);
  assert.equal(failed.pairs[0]?.experiment.completed, false);
  assert.equal(failed.statistics.failures.length, 2);
  assert.match(failed.statistics.failures[0]?.reason ?? "", /编辑范围/);
  assert.match(failed.statistics.failures[1]?.reason ?? "", /完整重跑失败/);
  assert.equal(failed.statistics.validPairs, 0);
});

test("AC-1、AC-2 范围变化与无效响应并存时完整重跑一次，保留失败、成本和首次复核缺证", async t => {
  const sample = await replaySample();
  const changed = { ...replayEvidence(sample), paths: ["tests/other.test.mts"] };
  for (const role of ["planning", "review"] as const) {
    await t.test(role === "planning" ? "产物字段无效" : "复核结论无效", async () => {
      const callbacks = replayCallbacks();
      // 模拟配置匹配且用量齐全的凭据，验证首次结论本身对配对的影响。
      const { pairs, statistics } = await replayPlanning([sample], async (input, signal) => {
        const result = await callbacks.run(input, signal);
        assert.ok(result.receipt);
        const answer = { ...result, receipt: { ...result.receipt, source: "real" as const } };
        if (role === "planning" && input.stages.length === 3) return { ...answer, text: "{}", scope: changed };
        return answer;
      }, async (input, signal) => {
        const result = await callbacks.review(input, signal);
        assert.ok(result.receipt);
        const answer = { ...result, receipt: { ...result.receipt, source: "real" as const } };
        if (role === "review" && callbacks.counts().reviews === 2) return { ...answer, reason: " ", scope: changed };
        return answer;
      });
      const experiment = pairs[0]?.experiment;
      assert.ok(experiment?.completed);
      assert.deepEqual(experiment.attempts.map(attempt => attempt.strategy), ["compact", "full"]);
      const [failed, fallback] = experiment.attempts;
      assert.ok(failed && fallback);
      const reason = role === "planning" ? "调研字段缺失、为空或超长" : "缺少明确的首次复核结论";
      assert.equal(failed.failure, reason);
      assert.deepEqual(failed.drift, ["编辑范围"]);
      assert.deepEqual(statistics.failures, [{ id: sample.flow.id, arm: "experiment", attempt: 1, reason }]);
      const invalidCall = failed.calls.find(call => call.role === role);
      assert.deepEqual(invalidCall?.scope, changed);
      assert.ok(invalidCall?.receipt?.id);
      assert.deepEqual(invalidCall.receipt.usage, { inputTokens: 7, outputTokens: 3 });
      assert.deepEqual(fallback.calls.filter(call => call.role === "planning").map(call => call.stages.length), [1, 1, 1, 1, 1]);
      assert.equal(fallback.review?.verdict, "pass");
      assert.deepEqual(callbacks.counts(), role === "planning" ? { planning: 11, reviews: 2 } : { planning: 13, reviews: 3 });
      assert.equal(statistics.fallbackCount, 1);
      assert.equal(statistics.usage.fallback.totalTokens, 60);
      assert.equal(experiment.usage.totalTokens, role === "planning" ? 70 : 100);
      if (role === "review") {
        assert.equal(experiment.firstReview, undefined);
        assert.equal(experiment.elapsedMs, null);
        const missingReason = "首次独立复核缺少有效结论";
        assert.deepEqual(experiment.missing, [missingReason]);
        assert.deepEqual(statistics.missing, [{ id: sample.flow.id, arm: "experiment", reason: missingReason }]);
        assert.equal(statistics.validPairs, 0);
        assert.equal(statistics.comparison.experimentQuality.passRate, null);
      } else {
        assert.deepEqual(experiment.firstReview, fallback.review);
        assert.equal(experiment.elapsedMs, fallback.review?.elapsedMs);
        assert.deepEqual(statistics.missing, []);
        assert.equal(statistics.validPairs, 1);
        assert.equal(statistics.comparison.experimentQuality.passRate, 1);
      }
    });
  }
});

test("AC-1 字段异常、复核缺证和取消均保留失败并停止相应调用", async () => {
  const sample = await replaySample();
  for (const text of ["{}", "非 JSON", JSON.stringify({ 场景与已有依据: "x".repeat(6001), 待核实事项: "正常" })]) {
    const callbacks = replayCallbacks();
    const result = await replayPlanning([sample], async () => ({ text }), callbacks.review);
    assert.equal(result.statistics.failed, 2);
    assert.equal(callbacks.counts().reviews, 0);
    assert.match(result.statistics.failures[0]?.reason ?? "", /字段/);
  }
  const callbacks = replayCallbacks();
  const missing = await replayPlanning([sample], callbacks.run, async () => ({ verdict: "pass", reason: "没有范围依据" }));
  assert.equal(missing.pairs[0]?.baseline.completed, false);
  assert.equal(missing.pairs[0]?.experiment.attempts.length, 2);
  assert.equal(missing.statistics.validPairs, 0);
  assert.ok(missing.statistics.missing.some(item => item.reason.includes("独立范围")));
  const controller = new AbortController();
  let calls = 0;
  const cancelled = await replayPlanning([sample, sample], async (input, signal) => {
    assert.equal(signal, controller.signal);
    calls++;
    controller.abort();
    return callbacks.run(input, signal);
  }, async () => assert.fail("取消后不得复核"), controller.signal);
  assert.equal(calls, 1);
  assert.equal(cancelled.statistics.validPairs, 0);
  assert.equal(cancelled.statistics.failures.length, 4);
  assert.ok(cancelled.statistics.failures.every(item => item.reason === "已取消"));
});

test("AC-1 独立复核异常不覆盖已生成产物，完整流程范围不符时阻塞", async () => {
  const sample = await replaySample();
  const callbacks = replayCallbacks();
  const failed = await replayPlanning([sample], callbacks.run, async () => { throw new Error("复核回调失败"); });
  assert.equal(failed.statistics.failed, 2);
  assert.equal(failed.pairs[0]?.baseline.attempts[0]?.outputs.length, 5);
  assert.equal(failed.pairs[0]?.experiment.attempts.length, 1);
  assert.ok(failed.statistics.failures.every(item => item.reason.includes("复核回调失败")));
  const changed = await replayPlanning([sample], callbacks.run, async (input, signal) => ({
    ...await callbacks.review(input, signal), scope: { ...replayEvidence(sample), dependencies: ["#2"] },
  }));
  assert.equal(changed.pairs[0]?.baseline.attempts.length, 1);
  assert.equal(changed.pairs[0]?.experiment.attempts.length, 2);
  assert.equal(changed.statistics.failed, 2);
  assert.equal(changed.statistics.failures.length, 3);
  assert.equal(changed.statistics.recommendExpansion, false);
});

test("AC-2 合并调用只计一次，替身、缺失用量、重复凭据与零分母不能形成实测结论", async () => {
  const sample = await replaySample();
  const callbacks = replayCallbacks();
  const fixture = await replayPlanning([sample], callbacks.run, callbacks.review);
  assert.equal(fixture.statistics.usage.baseline.planning.uniqueCalls, 5);
  assert.equal(fixture.statistics.usage.experiment.planning.uniqueCalls, 3);
  assert.equal(fixture.statistics.usage.experiment.review.uniqueCalls, 1);
  assert.equal(fixture.statistics.usage.experiment.total.totalTokens, 40);
  assert.equal(fixture.statistics.usage.total.totalTokens, 100);
  assert.equal(fixture.statistics.validPairs, 0);
  assert.equal(fixture.statistics.comparison.reduction, null);
  assert.equal(fixture.statistics.comparison.baselineQuality.passRate, null);
  assert.equal(fixture.statistics.comparison.experimentQuality.reworkRate, null);
  assert.equal(fixture.statistics.recommendExpansion, false);
  const missing = await replayPlanning([sample], async (input, signal) => {
    const result = await callbacks.run(input, signal);
    return { ...result, receipt: { id: "duplicate", source: "fixture", configuration: "fixed-planner" } };
  }, callbacks.review);
  assert.equal(missing.statistics.usage.total.totalTokens, null);
  assert.equal(missing.statistics.usage.baseline.planning.uniqueCalls, 1);
  assert.ok(missing.statistics.missing.some(item => item.reason.includes("重复")));
  assert.ok(missing.statistics.missing.some(item => item.reason.includes("用量")));
  const duplicate = await replayPlanning([sample], async (input, signal) => {
    const answer = await callbacks.run(input, signal);
    assert.ok(answer.receipt);
    return { ...answer, receipt: { ...answer.receipt, id: "same-call" } };
  }, callbacks.review);
  assert.equal(duplicate.statistics.usage.total.totalTokens, 30);
  assert.equal(duplicate.statistics.usage.total.uniqueCalls, 3);
  assert.equal(duplicate.statistics.validPairs, 0);
  const empty = await replayPlanning([], callbacks.run, callbacks.review);
  assert.equal(empty.statistics.comparison.baselineMs, null);
  assert.equal(empty.statistics.withoutFallback.experimentMs, null);
  assert.equal(empty.statistics.usage.total.totalTokens, null);
  assert.equal(empty.statistics.recommendExpansion, false);
});

test("AC-2 回调凭据字段类型异常记为缺证，后续样本仍可完成配对", async () => {
  const sample = await replaySample();
  const samples = ["bad-planning-id", "bad-review-id", "bad-configuration", "valid"]
    .map(id => ({ ...sample, flow: { ...sample.flow, id } }));
  const callbacks = replayCallbacks();
  // 模拟回调返回类型不符的凭据，以及可用于配对的后续凭据。
  const { pairs, statistics } = await replayPlanning(samples, async (input, signal) => {
    const result = await callbacks.run(input, signal);
    assert.ok(result.receipt);
    const receipt = { ...result.receipt, source: "real" as const };
    if (input.stages.length === 3 && input.flow.id === "bad-planning-id") receipt.id = 123 as unknown as string;
    if (input.stages.length === 3 && input.flow.id === "bad-configuration") receipt.configuration = 456 as unknown as string;
    return { ...result, receipt };
  }, async (input, signal) => {
    const result = await callbacks.review(input, signal);
    assert.ok(result.receipt);
    const receipt = { ...result.receipt, source: "real" as const };
    if (input.flow.id === "bad-review-id") receipt.id = 123 as unknown as string;
    return { ...result, receipt };
  });
  assert.deepEqual(callbacks.counts(), { planning: 32, reviews: 8 });
  assert.deepEqual(statistics.failures, []);
  const invalidIds = statistics.missing.filter(item => item.reason.includes("缺少有效凭据 ID"));
  assert.deepEqual(invalidIds.map(({ id, arm }) => ({ id, arm })), [
    { id: "bad-planning-id", arm: "experiment" },
    { id: "bad-review-id", arm: "baseline" },
    { id: "bad-review-id", arm: "experiment" },
  ]);
  assert.equal(statistics.missing.some(item => item.reason.includes("调用凭据重复")), false);
  assert.ok(statistics.missing.some(item => item.id === "bad-configuration" && item.arm === "experiment"
    && item.reason.includes("配置未核对或发生变化")));
  assert.equal(pairs[0]?.experiment.usage.totalTokens, null);
  assert.equal(pairs[1]?.baseline.usage.totalTokens, null);
  const last = pairs.at(-1);
  assert.equal(last?.id, "valid");
  assert.ok(last?.baseline.completed && last.experiment.completed);
  assert.equal(statistics.validPairs, 1);
  assert.equal(statistics.comparison.usage.baseline.total.totalTokens, 60);
  assert.equal(statistics.comparison.usage.experiment.total.totalTokens, 40);
});

test("AC-2 配置变化的样本不计入配对耗时、质量和用量，全部调用成本仍可核对", async () => {
  const sample = await replaySample();
  const samples = ["one", "two", "three", "different"].map(id => ({ ...sample, flow: { ...sample.flow, id } }));
  const callbacks = replayCallbacks();
  const seen = new Set<string>();
  // 仅模拟已预检的回执结构，测试中的耗时和用量不作为真实对照结果。
  const result = await replayPlanning(samples, async (input, signal) => {
    const answer = await callbacks.run(input, signal);
    assert.ok(answer.receipt);
    const configuration = input.flow.id === "different" && input.stages.length === 3 ? "changed" : "fixed-planner";
    return { ...answer, receipt: { ...answer.receipt, source: "real", configuration } };
  }, async (input, signal) => {
    const answer = await callbacks.review(input, signal);
    assert.ok(answer.receipt);
    const experiment = seen.has(input.flow.id);
    seen.add(input.flow.id);
    const verdict = !experiment || input.flow.id === "one" ? "pass" : input.flow.id === "two" ? "revise" : "block";
    return { ...answer, verdict, receipt: { ...answer.receipt, source: "real" } };
  });
  const { comparison, withoutFallback } = result.statistics;
  assert.equal(result.statistics.total, 4);
  assert.equal(result.statistics.eligible, 4);
  assert.equal(result.statistics.validPairs, 3);
  assert.equal(withoutFallback.count, 3);
  assert.equal(comparison.usage.baseline.total.totalTokens, 180);
  assert.equal(comparison.usage.experiment.total.totalTokens, 120);
  assert.equal(comparison.usage.baseline.planning.uniqueCalls, 15);
  assert.equal(comparison.usage.experiment.planning.uniqueCalls, 9);
  assert.deepEqual(withoutFallback.usage, comparison.usage);
  assert.equal(result.statistics.usage.baseline.total.totalTokens, 240);
  assert.equal(result.statistics.usage.experiment.total.totalTokens, 160);
  assert.equal(comparison.baselineQuality.passRate, 1);
  assert.equal(comparison.experimentQuality.passRate, 1 / 3);
  assert.equal(comparison.experimentQuality.reworkRate, 1 / 3);
  assert.equal(comparison.experimentQuality.conclusions, 3);
  assert.equal(comparison.experimentQuality.blocked, 1);
  for (const arm of ["baseline", "experiment"] as const) {
    const times = result.pairs.slice(0, 3).map(pair => {
      const elapsedMs = pair[arm].elapsedMs;
      assert.ok(elapsedMs !== null && elapsedMs >= 0);
      return elapsedMs;
    });
    assert.equal(arm === "baseline" ? comparison.baselineMs : comparison.experimentMs, times.sort((a, b) => a - b)[1]);
  }
  assert.ok(result.statistics.missing.some(item => item.id === "different" && item.reason.includes("配置")));
  assert.equal(result.statistics.targetReduction, 0.5);
  assert.equal(result.statistics.recommendExpansion, false);
});

test("AC-2 首次复核通过但范围冲突时，耗时达标也禁止推荐扩大试验", async t => {
  const sample = await replaySample();
  const expectedScope = replayEvidence(sample);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  // 用模拟凭据和时钟覆盖推荐条件，实测需使用真实调用回执。
  for (const fallbackVerdict of [undefined, "pass", "block"] as const) {
    const callbacks = replayCallbacks();
    const { pairs, statistics } = await replayPlanning([sample], async (input, signal) => {
      elapsed += input.stages.length === 3 ? 5 : 10;
      const result = await callbacks.run(input, signal);
      assert.ok(result.receipt);
      return { ...result, receipt: { ...result.receipt, source: "real" } };
    }, async (input, signal) => {
      const result = await callbacks.review(input, signal);
      assert.ok(result.receipt);
      const reviewNumber = callbacks.counts().reviews;
      return { ...result, receipt: { ...result.receipt, source: "real" },
        verdict: reviewNumber === 3 ? fallbackVerdict ?? result.verdict : result.verdict,
        scope: fallbackVerdict && reviewNumber === 2 ? { ...expectedScope, paths: ["tests/other.test.mts"] } : expectedScope };
    });
    const experiment = pairs[0]?.experiment;
    assert.ok(experiment?.completed);
    assert.equal(statistics.validPairs, 1);
    assert.deepEqual(statistics.missing, []);
    assert.equal(statistics.comparison.reduction, 0.5);
    assert.equal(statistics.comparison.experimentQuality.passRate, 1);
    assert.equal(experiment.firstReview?.verdict, "pass");
    if (fallbackVerdict) {
      assert.equal(experiment.attempts.length, 2);
      assert.deepEqual(experiment.attempts[0]?.drift, ["编辑范围"]);
      assert.deepEqual(experiment.firstReview, experiment.attempts[0]?.review);
      assert.equal(experiment.attempts[1]?.review?.verdict, fallbackVerdict);
      assert.equal(experiment.attempts[1]?.drift, undefined);
    }
    assert.equal(statistics.recommendExpansion, fallbackVerdict === undefined);
  }
});

test("AC-2 两组首次复核均阻塞时，耗时下降 50% 也不推荐扩大试验", async t => {
  const sample = await replaySample();
  const callbacks = replayCallbacks();
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  // 用模拟时钟和凭据满足计量条件，单独验证首次复核结论对扩大建议的影响。
  const { statistics } = await replayPlanning([sample], async (input, signal) => {
    elapsed += input.stages.length === 3 ? 5 : 10;
    const result = await callbacks.run(input, signal);
    assert.ok(result.receipt);
    return { ...result, receipt: { ...result.receipt, source: "real" } };
  }, async (input, signal) => {
    const result = await callbacks.review(input, signal);
    assert.ok(result.receipt);
    return { ...result, verdict: "block", reason: "验收证据不足，阻塞交付",
      receipt: { ...result.receipt, source: "real" } };
  });
  const { comparison } = statistics;
  assert.equal(statistics.validPairs, 1);
  assert.deepEqual(statistics.missing, []);
  assert.deepEqual(statistics.failures, []);
  assert.equal(statistics.fallbackCount, 0);
  assert.equal(comparison.reduction, 0.5);
  assert.equal(comparison.baselineQuality.blocked, 1);
  assert.equal(comparison.experimentQuality.blocked, 1);
  assert.equal(statistics.recommendExpansion, false);
});

test("AC-2 模拟回退配对单列成本，无回退子集使用相同配对且首次修订不被覆盖", async () => {
  const sample = await replaySample();
  const samples = ["fallback", "regular"].map(id => ({ ...sample, flow: { ...sample.flow, id } }));
  const callbacks = replayCallbacks();
  const result = await replayPlanning(samples, async (input, signal) => {
    const answer = await callbacks.run(input, signal);
    assert.ok(answer.receipt);
    return { ...answer, receipt: { ...answer.receipt, source: "real" } };
  }, async (input, signal) => {
    const answer = await callbacks.review(input, signal);
    assert.ok(answer.receipt);
    const changed = callbacks.counts().reviews === 2;
    return { ...answer, receipt: { ...answer.receipt, source: "real" }, verdict: changed ? "revise" : "pass",
      scope: changed ? { ...replayEvidence(sample), paths: ["tests/other.test.mts"] } : replayEvidence(sample) };
  });
  const { statistics, pairs } = result;
  assert.equal(statistics.validPairs, 2);
  assert.equal(statistics.comparison.count, 2);
  assert.equal(statistics.withoutFallback.count, 1);
  assert.equal(statistics.withoutFallback.baselineMs, pairs[1]?.baseline.elapsedMs);
  assert.equal(statistics.withoutFallback.experimentMs, pairs[1]?.experiment.elapsedMs);
  assert.equal(statistics.comparison.experimentQuality.reworkRate, 0.5);
  assert.equal(statistics.withoutFallback.experimentQuality.reworkRate, 0);
  assert.equal(statistics.comparison.usage.baseline.total.totalTokens, 120);
  assert.equal(statistics.comparison.usage.experiment.total.totalTokens, 140);
  assert.equal(statistics.withoutFallback.usage.baseline.total.totalTokens, 60);
  assert.equal(statistics.withoutFallback.usage.experiment.total.totalTokens, 40);
  assert.equal(statistics.usage.experiment.total.totalTokens, 140);
  assert.equal(statistics.usage.fallback.totalTokens, 60);
  assert.equal(statistics.fallbackElapsedMs, pairs[0]?.experiment.fallback?.elapsedMs);
  assert.equal(statistics.recommendExpansion, false);
  for (const arm of ["baseline", "experiment"] as const) {
    const first = pairs[0]?.[arm].elapsedMs, second = pairs[1]?.[arm].elapsedMs;
    assert.ok(typeof first === "number" && typeof second === "number");
    assert.equal(arm === "baseline" ? statistics.comparison.baselineMs : statistics.comparison.experimentMs, (first + second) / 2);
  }
});

test("实际源码复核请求逐上游收到已核验的指定交接凭据", async () => {
  const flow = await readyQualityFlow();
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const original = "a".repeat(40), execution = "b".repeat(40), id = randomUUID();
  const first = "src/first.mts", second = "src/second.mts";
  const paths = [first, second];
  const drafts = [
    { id: "T1", title: "上游一", instructions: "实现第一处接口", paths: [first], dependsOn: [], criteria: ["AC-1"], validation },
    { id: "T2", title: "上游二", instructions: "实现第二处接口", paths: [second], dependsOn: [], criteria: ["AC-1"], validation },
    { id: "T3", title: "下游", instructions: "关联 PR #119 已合并，仅参考。", paths: down.files,
      sources: paths, dependsOn: ["T1", "T2"], criteria: ["AC-1"], validation },
  ];
  const signal = new AbortController().signal;
  const quality = await reviewQuality(qualityPacket(flow, original, id, drafts),
    { id, base: original, items: drafts, sourceHandoff: true }, passingQualityReview, signal);
  const approval = { flowId: flow.id, planId: plan.id, version: plan.version, issueRevision: issueRevision(makeIssue(13)), quality };
  const proposal: IssueProposal = { ...approval, id, actor: "member", base: original, items: [], drafts, sourceHandoff: true,
    published: [11, 12, 13], status: "submitted", createdAt: 1, approvedAt: 2 };
  const claim: Claim = { ...makeIssue(13), syncedAt: 0, phase: "checkingSources", requestId: id,
    claimedBy: "member", account: "member", approval };
  const producers = paths.map((path, i) => ({ issue: 11 + i, pull: 110 + i, head: String(i + 1).repeat(40),
    merge: String(i + 3).repeat(40), baseName: "main", files: [path], sources: [path] }));
  const proof = { original, execution, producers, changedPaths: paths, blobs: [] };
  const text = "核对本次规范源码";
  const sources = Object.fromEntries([...paths, ...down.files].map(path => [path, text]));
  let calls = 0;
  let outputStatus = "pass";
  let checkedPacket: TicketSourcePacket | undefined;
  const trustedHandoff = /工作台已回读 handoff\.verifiedUpstream.*默认分支第一父历史/;
  const reviewer = createCodexTicketSourceReviewer("fixture", undefined, 1000, options => {
    calls++;
    const packet: TicketSourcePacket = JSON.parse(options.untrustedContext ?? "");
    assert.equal(packet.revision, execution);
    if (calls <= 3) {
      assert.match(options.prompt, trustedHandoff);
      assert.match(options.prompt, /不要求工单正文重复附上 GitHub 回执、批次复核或授权凭据/);
      assert.match(options.prompt, /有具体源码或验收冲突时返回 block/);
      assert.equal(packet.handoff?.original, original);
      assert.deepEqual(packet.handoff.verifiedUpstream, producers.map(({ issue, pull, merge, sources }) =>
        ({ issue, pull, mergeCommit: merge, paths: sources })));
      checkedPacket = packet;
    } else {
      assert.doesNotMatch(options.prompt, trustedHandoff);
    }
    return { close() {}, finished: Promise.resolve("completed"), output: () => JSON.stringify({
      status: outputStatus, summary: "核对固定凭据", evidence: [{ ref: `repo:${first}`, quote: text }],
    }) };
  });
  const unexpected = async () => assert.fail("源码复核不能改变原授权或发布状态");
  const service = createConversationDelivery({ permits: () => true, suggest: unexpected, claimApproved: unexpected },
    { load: () => [proposal], save: () => assert.fail("源码复核不能改写原批次") },
    unexpected, passingQualityReview, unexpected, {
      draft: unexpected, publish: unexpected, connection: () => undefined, sourceReview: { concurrency: 1, reviewer },
    });
  try {
    await assert.rejects(service.reviewHandoff(claim, flow, proof, sources, signal), /缺少已变更交接路径的逐字依据/);
    assert.equal(calls, 2);
    outputStatus = "block";
    assert.equal((await service.reviewHandoff(claim, flow, proof, sources, signal)).status, "block");
    assert.equal(calls, 3);
    await assert.rejects(service.reviewHandoff(claim, flow, { ...proof, producers: producers.slice(0, 1) }, sources, signal),
      /依赖合并改变了已校验的源码/);
    assert.equal(calls, 3);
    assert.ok(checkedPacket?.handoff);
    const { handoff, ...beforeHandoff } = checkedPacket;
    await reviewer(beforeHandoff, signal);
    await reviewer({ ...beforeHandoff, handoff: { ...handoff, verifiedUpstream: [] } }, signal);
    assert.equal(calls, 5);
  } finally { await service.close(); }
});

test("只选择真实候选及冻结路径，保留 Issue 声明的前置", () => {
  const issues = [makeIssue(1), makeIssue(2, "依赖 https://github.com/a/b/issues/1 合并。")];
  const read = (value: unknown[]) => readGitHubSelection(JSON.stringify({ issues: value }), issues, available, ["AC-1"], readable);
  assert.deepEqual(read([up, down]).map(item => item.dependsOn), [[], [1]]);
  assert.deepEqual(read([up])[0]?.sourcePaths, [route]);
  for (const bad of [
    [{ ...up, number: 999 }], [{ ...up, files: ["src/not-at-this-version.mts"] }],
    [up, { ...down, files: up.files }], [up, { ...down, dependsOn: [] }],
    [{ ...up, validation: [] }],
    [{ ...up, files: [route] }], [{ ...up, sourcePaths: ["../.env"] }], [{ ...up, sourcePaths: [route, route] }],
    [{ ...up, dependsOn: [2] }, down],
  ]) assert.throws(() => read(bad));
});

test("保留 Issue 正文中用井号声明的依赖，拒绝遗漏该依赖的选单", () => {
  const issues = [makeIssue(1), makeIssue(2, "- 依赖 #1")];
  const read = (value: unknown[]) => readGitHubSelection(JSON.stringify({ issues: value }), issues, available, ["AC-1"], readable);

  assert.deepEqual(read([up, down])[1]?.dependsOn, [1]);
  assert.throws(() => read([up, { ...down, dependsOn: [] }]));
});

test("现有 Issue 遗漏验收时允许原发起者重规划，旧未授权失败也能恢复", async () => {
  const flow = await readyQualityFlow("推进设备接入");
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const item = makeIssue(1);
  const oldError = "工单校验未通过：uncovered:AC-2。";
  const legacy = { id: "old", flowId: flow.id, actor: "member", planId: plan.id, version: plan.version,
    base: "a".repeat(40), items: [], status: "uncertain" as const, error: oldError, createdAt: 1 };
  const saved = new Map<string, IssueProposal>([
    [legacy.id, legacy],
    ["approved", { ...legacy, id: "approved", actor: "other", approvedAt: 2 }],
  ]);
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [item],
    claimApproved: async () => assert.fail("缺少验收覆盖不得认领"),
  }, { load: () => [...saved.values()], save(id, proposal) { saved.set(id, structuredClone(proposal)); return true; } },
  async () => readGitHubSelection(JSON.stringify({ issues: [up] }), [item], available, ["AC-1", "AC-2"], readable),
  async () => assert.fail("结构检查失败时不得进入内容复核"), async () => ({}));
  try {
    assert.equal(saved.get("approved")?.status, "uncertain");
    assert.equal(service.replanFeedback(flow, "other"), undefined);
    assert.equal(service.replanFeedback(flow, "member")?.batchId, "old");
    assert.match(service.replanFeedback(flow, "member")?.findings ?? "", /未覆盖验收项 AC-2/);
    assert.deepEqual(service.cards([flow], "member"), []);

    const next = { ...flow, outputs: flow.outputs.map(output => ({ ...output, artifacts: output.artifacts
      .filter(artifact => artifact.kind !== "ticket-drafts")
      .map(artifact => artifact.id === plan.id ? { ...artifact, version: plan.version + 1 } : artifact) })) };
    assert.equal(service.begin(next, "当前计划"), true);
    await setImmediate();
    const status = service.statuses([next], "member")[0];
    assert.equal(status?.status, "blocked");
    assert.match(status?.error ?? "", /未覆盖验收项 AC-2/);
    assert.notEqual(service.replanFeedback(next, "member")?.batchId, "old");
    assert.deepEqual(service.cards([next], "member"), []);
  } finally { await service.close(); }
});

test("GitHub 选单验收映射错误时，在同一冻结资料内只修正一次", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-selection-repair-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const path of [...up.files, route]) {
    await mkdir(join(repo, dirname(path)), { recursive: true });
    await writeFile(join(repo, path), "export const valid = true;\n");
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo }).toString().trim();
  git("init", "-q");
  git("add", "src");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: git("rev-parse", "HEAD"), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const signal = new AbortController().signal;
  const issue = makeIssue(1);
  async function select(second: typeof up, first: typeof up = { ...up, validation: [] }) {
    const calls: { prompt: string; context?: string }[] = [];
    const selector = createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async (options, suppliedSignal, timeoutMs) => {
      assert.equal(suppliedSignal, signal);
      assert.equal(timeoutMs, 2000);
      calls.push({ prompt: options.prompt, ...(options.untrustedContext ? { context: options.untrustedContext } : {}) });
      const candidate = calls.length === 1 ? first : second;
      return JSON.stringify({ intent: "existing", issues: [candidate] });
    });
    const result = await selector(flow, "已冻结的计划正文", [issue], signal).catch((error: unknown) => error);
    return { result, calls };
  }
  const repaired = await select(up);
  assert.ok(Array.isArray(repaired.result));
  assert.equal(repaired.calls.length, 2);
  assert.equal(repaired.calls[0]?.context, repaired.calls[1]?.context);
  assert.match(repaired.calls[1]?.prompt ?? "", /工单 #1.*AC-1/);
  assert.equal(repaired.result[0]?.validation[0]?.criterion, "AC-1");

  const step = validation[0];
  assert.ok(step);
  const wrongId = { ...up, validation: [{ ...step, criterion: "AC-01" }] };
  const rejected = await select(wrongId);
  assert.equal(rejected.calls.length, 2);
  assert.match(String(rejected.result), /工单 #1.*AC-1/);

  const copiedNumber = await select(up, { ...wrongId, criteria: ["AC-01"] });
  assert.equal(copiedNumber.calls.length, 2);
  assert.match(copiedNumber.calls[1]?.prompt ?? "", /工单 #1 验收编号必须从本轮资料原样选择：AC-1/);
  assert.ok(Array.isArray(copiedNumber.result));

  const outsideScope = await select(up, { ...up, number: 99 });
  assert.equal(outsideScope.calls.length, 1);
  assert.match(String(outsideScope.result), /不在本轮候选资料/);

  await t.test("候选只覆盖部分验收时可转入新工单，二次漏项保持拦截", async () => {
    const section = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
      ?.sections.find(item => item.title === "验收条件");
    assert.ok(section);
    section.text += "\n新人在自己的设备完成登录与配对";
    const incomplete = { intent: "existing", issues: [up] };
    const allCriteria = { ...up, criteria: ["AC-1", "AC-2"], validation: [...validation,
      { criterion: "AC-2", procedure: "从新设备登录", expected: "可以完成配对" }] };
    for (const [second, expected] of [
      [{ intent: "new", issues: [] }, "new"],
      [{ intent: "existing", issues: [allCriteria] }, "existing"],
      [incomplete, "blocked"],
      [{ intent: "none", issues: [] }, "blocked"],
    ] as const) {
      const calls: Parameters<NonNullable<Parameters<typeof createGitHubSelector>[3]>>[0][] = [];
      const selector = createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async options => {
        calls.push(options);
        const reply = calls.length === 1 ? incomplete : second;
        return JSON.stringify(reply);
      });
      const selected = await selector(flow, "已冻结的计划正文", [issue], signal).catch((error: unknown) => error);
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.untrustedContext, calls[1]?.untrustedContext);
      assert.match(calls[1]?.prompt ?? "", /现有 Issue 未覆盖 AC-2.*intent=new/);
      if (expected === "new") assert.equal(selected, "new");
      else if (expected === "existing") {
        assert.ok(Array.isArray(selected));
        assert.deepEqual(selected[0]?.criteria, ["AC-1", "AC-2"]);
      } else assert.match(String(selected), /未覆盖验收项 AC-2/);
    }
  });
});
