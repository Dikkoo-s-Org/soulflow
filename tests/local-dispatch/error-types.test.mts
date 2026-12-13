import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createLocalDispatch } from "../../src/local-dispatch/batch.mts";
import { readyQualityFlow } from "../fixtures/planning-quality.mts";

test("本地准备错误只展示可信类型，不按外部错误前缀放行", { timeout: 8000 }, async () => {
  const flow = await readyQualityFlow();
  for (const prefix of ["返回的工单", "工单校验", "本机 Codex", "无法取得", "质量复核", "独立质量复核"]) {
    const dispatch = createLocalDispatch(process.cwd(), 1, { split() { throw Error(`${prefix}：外部细节`); } });
    try {
      assert.equal(dispatch.prepare(flow), 200);
      while (dispatch.isRunning(flow.id)) await setImmediate();
      const [run] = dispatch.list();
      assert.equal(run?.status, "failed");
      assert.equal(run.error, "无法准备本地工单。");
    } finally { await dispatch.close(); }
  }
  const dispatch = createLocalDispatch(process.cwd(), 1, { split() {
    return { close() {}, answerQuestions() { return false; }, finished: Promise.resolve("completed"), output: () => "{}" };
  } });
  try {
    assert.equal(dispatch.prepare(flow), 200);
    while (dispatch.isRunning(flow.id)) await setImmediate();
    assert.equal(dispatch.list()[0]?.error, "返回的工单结构无效。");
  } finally { await dispatch.close(); }
});
