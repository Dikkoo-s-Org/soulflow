import assert from "node:assert/strict";
import test from "node:test";
import { replay } from "./replay/approval.mts";
import { distractor, prompt, samples } from "./fixtures/approval.mts";

test("[AC-2] [Issue #495] 只传递夹具路径，各组用户提示等长", () => {
  for (const sample of samples) {
    const inputs = [null, sample.path, distractor.path].map(path => prompt(sample.question, path));
    assert.equal(new Set(inputs.map(value => value.length)).size, 1);
    assert.ok(inputs.every(input => input.includes(sample.question) && !input.includes(sample.lesson) && !input.includes(distractor.lesson)));
    assert.throws(() => prompt(sample.question, "未知路径"), /不属于公开样本/);
  }
});

test("[AC-1] [Issue #495] 真实工作台仅让最新已批准版本参与本机向量排序", async () => {
  const folder = process.env.SOULFLOW_TRIAL_ENCODER;
  assert.ok(folder);
  const report = await replay(folder);
  console.log(JSON.stringify(report));
  assert.match(String(report.versions?.postgres), /^18\./);
  assert.ok(report.versions?.pgvector);
  assert.equal(report.records.length, samples.length);
  for (const { key, results } of report.records) {
    assert.equal(results.approved.length, 2);
    assert.equal(results.approved[0]?.path, samples.find(item => item.key === key)?.path);
    assert.equal(results.approved[0]?.version, 4);
    assert.equal(results.distractor[0]?.path, distractor.path);
    assert.deepEqual(results.pending, []);
    assert.deepEqual(results.withdrawn, []);
  }
});
