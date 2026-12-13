import assert from "node:assert/strict";
import test from "node:test";
import { replayPlanning, type ReplayRun } from "../../../src/planning/conversation/artifacts.mts";
import { replaySample, replayEvidence, replayCallbacks } from "./fixtures.mts";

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
    assert.ok(old.sections.length > 0);
    assert.deepEqual(artifact.sections, old.sections.map(({ title }) => ({ title, text: `已核对${title}` })));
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
  assert.deepEqual(failed.statistics.failures, [
    { id: sample.flow.id, arm: "baseline", attempt: 1, reason: "复核回调失败" },
    { id: sample.flow.id, arm: "experiment", attempt: 1, reason: "复核回调失败" },
  ]);
  const changed = await replayPlanning([sample], callbacks.run, async (input, signal) => ({
    ...await callbacks.review(input, signal), scope: { ...replayEvidence(sample), dependencies: ["#2"] },
  }));
  assert.equal(changed.pairs[0]?.baseline.attempts.length, 1);
  assert.equal(changed.pairs[0]?.experiment.attempts.length, 2);
  assert.equal(changed.statistics.failed, 2);
  assert.equal(changed.statistics.failures.length, 3);
  assert.equal(changed.statistics.recommendExpansion, false);
});
