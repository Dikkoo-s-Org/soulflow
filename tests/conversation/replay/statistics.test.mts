import assert from "node:assert/strict";
import test from "node:test";
import { replayPlanning } from "../../../src/planning/conversation/artifacts.mts";
import { replayStatistics } from "../../../src/planning/conversation/replay/statistics.mts";
import { replaySample, replayEvidence, replayCallbacks } from "./fixtures.mts";

// 模拟预检凭据和耗时，仅验证统计规则，不作为真实收益证据。
async function replayNumberedSamples(ids: readonly string[], advance: (ms: number) => void, fallback = false) {
  const sample = await replaySample();
  const samples = ids.map(id => ({ ...sample, flow: { ...sample.flow, id } }));
  const callbacks = replayCallbacks();
  const result = await replayPlanning(samples, async (input, signal) => {
    const unit = input.flow.id === "B" ? 10 : 20;
    advance(input.stages.length === 3 ? unit / 2 : unit);
    const answer = await callbacks.run(input, signal);
    assert.ok(answer.receipt);
    return { ...answer, receipt: { ...answer.receipt, source: "real" } };
  }, async (input, signal) => {
    const answer = await callbacks.review(input, signal);
    assert.ok(answer.receipt);
    const scope = replayEvidence(sample);
    const changed = fallback && callbacks.counts().reviews === 4;
    return { ...answer, verdict: "pass", receipt: { ...answer.receipt, source: "real" },
      scope: changed ? { ...scope, paths: ["tests/other.test.mts"] } : scope };
  });
  return { ...result, counts: callbacks.counts() };
}

test("[AC-1] [AC-2] [Issue #587] 仅独立会话进入对照，重复及空白编号仍计全部调用成本", async t => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  for (const [id, reason] of [["C", null], ["A", "本批会话编号重复"], ["", "会话编号为空白"], [" \t ", "会话编号为空白"]] as const) {
    const ids = ["A", id, "B"];
    const { pairs, statistics, counts } = await replayNumberedSamples(ids, ms => { elapsed += ms; });
    assert.deepEqual(pairs.map(pair => pair.id), ids);
    assert.deepEqual(counts, { planning: 24, reviews: 6 });
    assert.equal(statistics.usage.total.uniqueCalls, 30);
    assert.equal(statistics.usage.total.totalTokens, 300);
    const expected = id === "A" ? 1 : reason ? 2 : 3;
    assert.equal(statistics.validPairs, expected);
    assert.equal(statistics.recommendExpansion, reason === null);
    assert.equal(statistics.missing.length, (3 - expected) * 2);
    assert.ok(statistics.missing.every(item => item.id === id && item.reason === reason));
    for (const comparison of [statistics.comparison, statistics.withoutFallback]) {
      assert.equal(comparison.count, expected);
      assert.equal(comparison.usage.baseline.total.totalTokens, expected * 60);
      assert.equal(comparison.usage.experiment.total.totalTokens, expected * 40);
      assert.equal(comparison.reduction, 0.5);
      if (id === "A") {
        assert.equal(comparison.baselineMs, pairs[2]?.baseline.elapsedMs);
        assert.equal(comparison.experimentMs, pairs[2]?.experiment.elapsedMs);
      }
    }
  }
});

test("[AC-1] [Issue #587] 未准入的副本仍参与查重，保留首次复核和回退两次失败", async t => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const { pairs, statistics: control } = await replayNumberedSamples(["A", "A", "B"], ms => { elapsed += ms; }, true);
  const second = pairs[1];
  const retry = second?.experiment.attempts[1];
  assert.ok(second && retry);
  assert.equal(control.failures.length, 1);
  assert.equal(control.failures[0]?.attempt, 1);
  retry.failure = "回退失败";
  second.experiment.completed = false;
  second.eligible = false;
  const statistics = replayStatistics(pairs, false);
  assert.equal(statistics.validPairs, 1);
  assert.equal(statistics.missing.length, 4);
  assert.equal(statistics.failed, 1);
  assert.deepEqual(statistics.failures, [...control.failures,
    { id: "A", arm: "experiment", attempt: 2, reason: "回退失败" }]);
  assert.equal(statistics.fallbackCount, 1);
  assert.equal(statistics.fallbackElapsedMs, retry.elapsedMs);
  assert.deepEqual(statistics.usage, control.usage);
  assert.equal(statistics.usage.total.totalTokens, 360);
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
