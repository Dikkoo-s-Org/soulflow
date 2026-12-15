import assert from "node:assert/strict";
import test from "node:test";
import { localEncoder } from "./embedding.mts";
import { runTrial } from "./retrieval.mts";

function settings() {
  const { SOULFLOW_TRIAL_DATABASE: database, SOULFLOW_TRIAL_ENCODER: folder } = process.env;
  assert.ok(database && folder, "请准备隔离库和固定版本模型");
  return { database, folder };
}

test("[AC-1] [Issue #485] 隔离库召回三条公开源码，拒绝无关问题，干扰项和重复写入不改变结果", async () => {
  const { database, folder } = settings();
  const result = await runTrial(database, folder);
  assert.match(String(result.versions?.postgres), /^18\./);
  assert.ok(result.versions?.pgvector);
  assert.equal(result.duplicate, 0);
  assert.deepEqual(result.before.map(hit => hit.path), [null, null, null, null]);
  assert.deepEqual(result.hits.map(hit => hit.path), [
    "src/connections/git/planning.mts",
    "src/execution/code-worker/pool.mts",
    "src/workbench/issue/recovery/worker.mts",
    null,
  ]);
  assert.ok(result.hits.every(hit => Number.isFinite(hit.score)));
  assert.ok(result.operators.some(op => op.includes("Scan")));
});

test("[AC-1] [Issue #485] 不尝试打开其他数据库或截断过长输入", async () => {
  const { database, folder } = settings();
  const other = new URL(database);
  other.pathname = "/other";
  await assert.rejects(runTrial(other.toString(), folder), /隔离/);
  const encoder = await localEncoder(folder);
  try {
    await assert.rejects(encoder.encode(" ", true), /空文本/);
    await assert.rejects(encoder.encode("中".repeat(512), false), /窗口/);
  } finally {
    await encoder.close();
  }
});
