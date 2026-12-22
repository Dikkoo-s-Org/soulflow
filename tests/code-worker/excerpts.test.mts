import assert from "node:assert/strict";
import test from "node:test";
import { createCodeWorkerPool } from "../../src/execution/code-worker/pool.mts";
import { modelStartRequest } from "../../src/execution/code-worker/protocol.mts";
import { database, digest, first, second, revalidate, work } from "./fixtures.mts";

test("[AC-3] [Issue #633] 未启用逐轮许可时受理凭据只覆盖首轮", async t => {
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const execution = assert.rejects(pool.execute(work, stop.signal, 5000, () => {}, revalidate,
    undefined, undefined, false, undefined, undefined, async (_, send) => send("example")));
  const delivery = await pool.poll(first, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const job = { id: delivery.offer.id, digest: delivery.offer.digest };
  const seen: number[] = [];
  const read = (round: number) => pool.sendExcerpt(first, { ...job, round }, stop.signal, () => true, () => seen.push(round));
  assert.equal(pool.offersExcerpt(job.id), true);
  assert.equal(pool.receipt(first, { ...job, at: 1, phase: "accepted" }), 200);
  await read(1);
  assert.equal(pool.receipt(first, { ...job, at: 2, phase: "started", thread: "started" }), 200);
  await read(2);
  assert.deepEqual(seen, [1]);
  stop.abort();
  await execution;
});

test("[AC-3] [Issue #633] 开工后只发给获准设备的当前轮，重试要重查，撤销、重放和恢复均不泄漏", async t => {
  const { checkpoint, audit } = database();
  const devices = new Set([first.id, second.id]);
  const pool = createCodeWorkerPool(checkpoint, devices);
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  let calls = 0;
  let connected = true;
  const seen: string[] = [];
  const guard = { version: digest, reserve() {}, confirm() {} };
  const execution = assert.rejects(pool.execute(work, stop.signal, 5000, () => {}, revalidate,
    undefined, undefined, false, guard, undefined, async (_, send) => {
      if (++calls === 2) connected = false;
      send(`EXCERPT-${calls}`);
    }));
  const delivery = await pool.poll({ ...first, modelStart: true }, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest: hash } = delivery.offer;
  const read = (round: number, device = first, key = hash) => pool.sendExcerpt(device,
    { id, round, digest: key }, stop.signal, () => connected, text => seen.push(text));
  const start = async (round: number) => {
    const identity = { id, digest: hash, process: first.instance, version: digest, round };
    const intent = { ...identity, request: modelStartRequest(first.id, first.instance, identity), at: 101 };
    assert.equal(await pool.modelStartReceipt(first, { ...intent, phase: "start-request" }), 200);
    return intent;
  };
  assert.equal(pool.receipt(first, { id, digest: hash, at: 100, phase: "accepted" }), 200);
  await read(1);
  const intent = await start(1);
  await read(1, second);
  await read(1, { ...first, instance: second.instance });
  await read(1, first, digest);
  assert.equal(calls, 0);
  await Promise.all([read(1), read(1)]);
  assert.deepEqual(seen, ["EXCERPT-1"]);
  const thread = "thread";
  assert.equal(await pool.modelStartReceipt(first, { ...intent, phase: "start-confirmed", thread }), 200);
  assert.equal(pool.receipt(first, { id, digest: hash, at: 102, phase: "started", thread }), 200);
  await read(2);
  assert.equal(calls, 1);
  await start(2);
  await read(2);
  assert.equal(calls, 2);
  connected = true;
  await read(2);
  stop.abort();
  await execution;
  assert.doesNotMatch(JSON.stringify([delivery, checkpoint.load(), audit]), /EXCERPT-/);
  const recovered = createCodeWorkerPool(checkpoint, devices);
  await recovered.sendExcerpt(first, { id, round: 2, digest: hash }, new AbortController().signal,
    () => true, text => seen.push(text));
  recovered.close();
  assert.deepEqual(seen, ["EXCERPT-1"]);
});
