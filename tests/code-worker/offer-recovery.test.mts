import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest } from "../../src/execution/code-worker/protocol.mts";
import { repo, first, digest, revalidate, work, database } from "./fixtures.mts";

test("仅把设备确认的最新中断回执用于恢复，重启后仍可核验", async t => {
  const { checkpoint } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]));
  t.after(() => pool.close());
  async function start(signal: AbortSignal) {
    const polling = pool.poll(first, signal);
    const stopped = assert.rejects(pool.execute(work, signal, 2000, () => {}, revalidate));
    const result = await polling;
    assert.ok(result.status === 200 && result.offer);
    const receipt = { id: result.offer.id, digest: result.offer.digest, at: Date.now() };
    assert.equal(pool.receipt(first, { ...receipt, phase: "accepted" }), 200);
    assert.equal(pool.receipt(first, { ...receipt, phase: "started", thread: "thread" }), 200);
    return { receipt, stopped };
  }

  const confirmed = await start(new AbortController().signal);
  const interruption = { ...confirmed.receipt, phase: "interrupted" as const };
  assert.equal(pool.receipt({ ...first, instance: "other-instance" }, interruption), 409);
  assert.equal(pool.confirmedInterruption(work), undefined);
  assert.equal(pool.receipt(first, interruption), 200);
  await confirmed.stopped;
  assert.equal(pool.failedAttempt(work), undefined);
  assert.equal(pool.confirmedInterruption({ ...work, issueRevision: contentDigest("another revision") }), undefined);
  const restored = createCodeWorkerPool(checkpoint, new Set([first.id]));
  assert.deepEqual(restored.confirmedInterruption(work), { id: confirmed.receipt.id, revision: work.revision });
  restored.close();

  const controller = new AbortController();
  const unconfirmed = await start(controller.signal);
  controller.abort();
  await unconfirmed.stopped;
  assert.equal(checkpoint.load().find(attempt => attempt.id === unconfirmed.receipt.id)?.state, "interrupted");
  assert.equal(pool.confirmedInterruption(work), undefined);
});

test("设备恢复次数只在派发记录落库后确认", async t => {
  const { checkpoint } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  let recorded = false;
  const waiting = pool.poll(first, stop.signal);
  const execution = pool.execute(work, stop.signal, 2000, () => {}, revalidate, undefined, attemptId => {
    recorded = true;
    assert.equal(checkpoint.load()[0]?.id, attemptId);
    assert.equal(checkpoint.load()[0]?.state, "offered");
  });
  const result = await waiting;
  assert.ok(result.status === 200 && result.offer);
  assert.equal(recorded, true);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "started", thread: "thread" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "tested", output: "ok", patch: contentDigest("patch") }), 200);
  await execution;
});

test("恢复回执落库失败会撤销未发送的 offer 并释放设备位", async t => {
  const storage = database();
  const checkpoint: Checkpoint<WorkerAttempt, BusinessEvent> = { load: storage.checkpoint.load, save(id, row, event) {
    if (row.state === "cancelled") return false;
    return storage.checkpoint.save(id, row, event);
  } };
  const previous: WorkerAttempt = { id: randomUUID(), device: first.id, name: first.name, instance: first.instance,
    repo, issue: work.issue, revision: work.revision, digest, issueRevision: work.issueRevision, flowId: work.plan.flowId,
    state: "failed", assignedAt: 1, updatedAt: 2, plan: work.plan, slots: first.slots, assignedLoad: 0, weight: 1,
    files: work.files, receipt: { digest, at: 2, failureStage: "tests" } };
  assert.equal(checkpoint.save(previous.id, previous), true);
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const waiting = pool.poll(first, stop.signal);
  await assert.rejects(pool.execute(work, stop.signal, 2000, () => {}, revalidate, undefined, () => {
    throw Error("模拟工单恢复状态写库失败");
  }), /模拟工单恢复状态写库失败/);
  assert.equal(checkpoint.load().find(attempt => attempt.id !== previous.id)?.state, "offered");
  assert.equal(pool.snapshot().attempts.find(attempt => attempt.id !== previous.id)?.state, "cancelled");
  assert.equal(pool.failedAttempt(work)?.id, previous.id);

  const next = pool.execute({ ...work, issue: 11 }, stop.signal, 2000, () => {}, revalidate);
  const result = await waiting;
  assert.ok(result.status === 200 && result.offer);
  assert.equal(result.offer.work.issue, 11);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "started", thread: "thread" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "tested", output: "ok", patch: contentDigest("patch") }), 200);
  await next;
});

test("等待设备不消耗已派发任务的执行和失败回执宽限", async t => {
  const config = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_RECEIPT_GRACE_MS: "1000" });
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id]), config);
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const execution = pool.execute(work, stop.signal, 100, () => {}, revalidate);
  await new Promise(resolve => setTimeout(resolve, 50));
  const delivery = await pool.poll(first, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  assert.equal(pool.receipt(first, { id: delivery.offer.id, digest: delivery.offer.digest, at: 101, phase: "accepted" }), 200);
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(pool.receipt(first, { id: delivery.offer.id, digest: delivery.offer.digest, at: 201, phase: "failed",
    failureStage: "tests", isolation: { step: "quality", outcome: "timeout" } }), 200);
  assert.equal((await execution).phase, "failed");
});
