import assert from "node:assert/strict";
import test from "node:test";
import { replayPlanning, type ReplaySample } from "../../../src/planning/conversation/artifacts.mts";
import { replaySample, replayCallbacks } from "./fixtures.mts";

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
    ["AC-1 For empty input, expected result is TBD/TBC"], ["AC-1 For empty input, expected result is TBD—ask PO"],
    ["AC-1 TBD"], ["AC-1 [预期结果：待定](https://example.invalid)"], ["AC-1 预期结果为 `TBD`"], ["AC-1 空字符串的预期结果待确认"], ["AC-1 空字符串的返回值仍待确认，需产品答复"],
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
