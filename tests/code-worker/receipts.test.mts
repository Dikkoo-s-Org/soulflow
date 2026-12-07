import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest, readCodeOffer, readCodeReceipt, type CodeOffer, } from "../../src/execution/code-worker/protocol.mts";
import { IssueVerificationUncertain } from "../../src/execution/issue/verify.mts";
import { first, second, digest, revalidate, work, database } from "./fixtures.mts";

test("AC-1、AC-2、AC-3 最终 tested 回执同实例原样重放返回 200，换实例返回 409，终态及两类写入保持一致", async t => {
  const { checkpoint, audit } = database();
  const testedSaves = new Map<string, number>();
  const trackedCheckpoint: Checkpoint<WorkerAttempt, BusinessEvent> = {
    load: checkpoint.load,
    save(id, row, event) {
      if (row.state === "tested") testedSaves.set(id, (testedSaves.get(id) ?? 0) + 1);
      return checkpoint.save(id, row, event);
    },
  };
  const pool = createCodeWorkerPool(trackedCheckpoint, new Set([first.id]));
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiting = pool.poll(first, signal);
  const execution = pool.execute(work, signal, 2000, () => {}, revalidate);
  const settled = assert.doesNotReject(async () => {
    assert.equal((await execution).phase, "tested");
  });
  const delivery = await waiting;
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, { id, digest, at: 101, phase: "started", thread: "terminal-replay-thread" }), 200);
  const tested = { id, digest, at: 102, phase: "tested", output: "完成", patch: contentDigest("terminal-replay-patch") } as const;
  assert.equal(pool.receipt(first, tested), 200);
  await settled;

  const terminal = checkpoint.load().find(attempt => attempt.id === id);
  assert.ok(terminal);
  assert.equal(terminal.state, "tested");
  assert.deepEqual(readCodeReceipt(tested, pool.config), tested);
  assert.equal(terminal.receipt?.codexTiming, undefined);
  const snapshot = pool.snapshot();
  const monitored = snapshot.attempts[0];
  assert.ok(monitored && snapshot.devices[0]);
  assert.equal(monitored.receipt?.codexTiming, undefined);
  assert.equal(Object.hasOwn(monitored, "instance"), false);
  assert.equal(Object.hasOwn(snapshot.devices[0], "instance"), false);
  assert.deepEqual(snapshot.codexComparisons, { unavailable: { [id]: "legacy-receipt" }, pairs: {} });
  const baseline = structuredClone(terminal);
  const assertTerminalUnchanged = () => {
    assert.deepEqual(checkpoint.load().find(attempt => attempt.id === id), baseline);
    assert.equal(testedSaves.get(id), 1);
    assert.equal(audit.filter(event => event.attemptId === id && event.kind === "remote.code"
      && (event.details as { action?: string } | undefined)?.action === "tested").length, 1);
  };
  assertTerminalUnchanged();

  await t.test("AC-2 同实例原样重放返回 200，保留完整终态及两类写入次数", () => {
    assert.equal(pool.receipt(first, tested), 200);
    assertTerminalUnchanged();
  });

  await t.test("AC-3 仅替换实例后重放返回 409，保留完整终态及两类写入次数", () => {
    assert.equal(pool.receipt({ ...first, instance: `${first.instance}-different` }, tested), 409);
    assertTerminalUnchanged();
  });
});

test("设备会话时点须匹配开工回执，落库后可回读并原样重放", async t => {
  const { checkpoint, audit } = database();
  let testedWrites = 0;
  const tracked: Checkpoint<WorkerAttempt, BusinessEvent> = {
    load: checkpoint.load,
    save(id, row, event) {
      if (row.state === "tested") testedWrites++;
      return checkpoint.save(id, row, event);
    },
  };
  const allowed = new Set([first.id]);
  const pool = createCodeWorkerPool(tracked, allowed);
  t.after(pool.close);
  const signal = new AbortController().signal;
  const execution = pool.execute(work, signal, 2000, () => {}, revalidate);
  void execution.catch(() => {});
  const delivery = await pool.poll(first, signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  const codexTiming = { attemptId: id, thread: "timed-thread", startedAt: 101, finishedAt: 120 };
  const tested = { id, digest, at: 140, phase: "tested", output: "完成", patch: contentDigest("timed-patch"), codexTiming } as const;
  const receipt = readCodeReceipt({ ...tested, futureField: true }, pool.config);
  assert.deepEqual(receipt, tested);
  assert.ok(receipt?.phase === "tested");

  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, receipt), 409);
  assert.equal(pool.receipt(first, { id, digest, at: codexTiming.startedAt, phase: "started", thread: codexTiming.thread }), 200);
  assert.equal(pool.receipt(first, { ...receipt, id: randomUUID() }), 409);
  assert.equal(pool.receipt({ ...first, instance: second.instance }, receipt), 409);

  const otherAttempt = { ...codexTiming, attemptId: randomUUID() };
  for (const timing of [otherAttempt, { ...codexTiming, finishedAt: undefined }, { ...codexTiming, finishedAt: 100 },
    { ...codexTiming, finishedAt: 141 }, { ...codexTiming, durationMs: 19 }]) {
    assert.equal(readCodeReceipt({ ...tested, codexTiming: timing }, pool.config), undefined);
  }
  for (const timing of [otherAttempt, { ...codexTiming, thread: "other-thread" }, { ...codexTiming, startedAt: 102 }]) {
    assert.equal(pool.receipt(first, { ...receipt, codexTiming: timing }), 422);
  }
  const failed = { id, digest, at: 140, phase: "failed" } as const;
  assert.deepEqual(readCodeReceipt({ ...failed, codexTiming }, pool.config), failed);
  assert.equal(checkpoint.load()[0]?.state, "started");
  assert.equal(testedWrites, 0);

  assert.equal(pool.receipt(first, receipt), 200);
  assert.deepEqual(await execution, receipt);
  assert.deepEqual(checkpoint.load()[0]?.receipt?.codexTiming, codexTiming);
  assert.deepEqual(pool.snapshot().attempts[0]?.receipt?.codexTiming, codexTiming);
  const saved = structuredClone(checkpoint.load()[0]);
  const { codexTiming: _timing, ...withoutTiming } = receipt;
  assert.ok(saved?.receipt);
  assert.equal(saved.receipt.digest, contentDigest(JSON.stringify(withoutTiming)));
  assert.equal(pool.receipt(first, receipt), 200);
  assert.equal(pool.receipt(first, withoutTiming), 200);
  assert.equal(pool.receipt(first, { ...receipt, codexTiming: { ...codexTiming, finishedAt: 121 } }), 409);
  pool.close();

  const restarted = createCodeWorkerPool(tracked, allowed);
  t.after(restarted.close);
  assert.deepEqual(restarted.snapshot().attempts[0]?.receipt?.codexTiming, codexTiming);
  assert.equal(restarted.receipt(first, receipt), 200);
  assert.deepEqual(checkpoint.load()[0], saved);

  const old = database().checkpoint;
  const { codexTiming: _storedTiming, ...oldReceipt } = saved.receipt;
  assert.equal(old.save(id, { ...saved, receipt: oldReceipt }), true);
  const upgraded = createCodeWorkerPool(old, allowed);
  t.after(upgraded.close);
  assert.equal(upgraded.receipt(first, receipt), 200);
  assert.deepEqual(old.load()[0]?.receipt, oldReceipt);

  assert.equal(testedWrites, 1);
  assert.equal(audit.filter(event => event.attemptId === id
    && (event.details as { action?: string } | undefined)?.action === "tested").length, 1);
});

test("#165 AC-1 AC-2 AC-3 首次开工通知失败后重放补偿并完成 tested", async t => {
  const { checkpoint, audit } = database();
  const startedSaves = new Map<string, number>();
  const trackedCheckpoint: Checkpoint<WorkerAttempt, BusinessEvent> = {
    load: checkpoint.load,
    save(...args: Parameters<typeof checkpoint.save>) {
      const [id, row] = args;
      const saved = checkpoint.save(...args);
      if (saved && row.state === "started") startedSaves.set(id, (startedSaves.get(id) ?? 0) + 1);
      return saved;
    },
  };
  const pool = createCodeWorkerPool(trackedCheckpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });

  const expectedError = Error("模拟首次开工通知失败");
  let notificationAttempts = 0;
  const successfulThreads: string[] = [];
  const execution = pool.execute(work, stop.signal, 2000, thread => {
    notificationAttempts++;
    if (notificationAttempts === 1) throw expectedError;
    successfulThreads.push(thread);
  }, revalidate);
  void execution.catch(() => {});

  const delivery = await pool.poll(first, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  const started = { id, digest, at: 101, phase: "started", thread: "start-notification-replay-thread" } as const;
  const assertStarted = (expectedAttempts: number, expectedThreads: string[]) => {
    assert.equal(checkpoint.load().find(attempt => attempt.id === id)?.state, "started");
    assert.equal(startedSaves.get(id), 1);
    assert.equal(audit.filter(event => event.attemptId === id && event.kind === "remote.code"
      && (event.details as { action?: string } | undefined)?.action === "started").length, 1);
    assert.equal(notificationAttempts, expectedAttempts);
    assert.deepEqual(successfulThreads, expectedThreads);
  };

  assert.throws(() => pool.receipt(first, started), (error: unknown) => error === expectedError);
  assertStarted(1, []);

  assert.equal(pool.receipt(first, started), 200);
  assertStarted(2, [started.thread]);

  assert.equal(pool.receipt(first, started), 200);
  assertStarted(2, [started.thread]);

  assert.equal(pool.receipt(first, { id, digest, at: 102, phase: "tested",
    output: "完成", patch: contentDigest("start-notification-replay-patch") }), 200);
  assert.equal((await execution).phase, "tested");
});

test("主机将两张同时可做的工单推给不同设备，拒绝跨设备回执并记录开工与测试", async t => {
  const { checkpoint, audit } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id, second.id]));
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waitFirst = pool.poll(first, signal);
  const waitSecond = pool.poll(second, signal);
  const threads: string[] = [];
  const executeFirst = pool.execute(work, signal, 1000, thread => threads.push(thread), revalidate);
  const executeSecond = pool.execute({ ...work, issue: 11 }, signal, 1000, thread => threads.push(thread), revalidate);
  const pair = await Promise.all([waitFirst, waitSecond]);
  const offers: CodeOffer[] = pair.flatMap(item => item.status === 200 && item.offer ? [item.offer] : []);
  assert.deepEqual(offers.map(offer => offer.work.issue), [10, 11]);
  const [offerA, offerB] = offers;
  assert.ok(offerA && offerB);
  assert.equal(readCodeOffer({ ...offerA, work: { ...work, revision: "c".repeat(40) } }), undefined);
  for (const [index, offer] of offers.entries()) {
    const [device, other] = index === 0 ? [first, second] : [second, first];
    const receipt = { id: offer.id, digest: offer.digest, at: 100 };
    assert.equal(pool.receipt(other, { ...receipt, phase: "accepted" }), 409);
    assert.equal(pool.receipt(device, { ...receipt, phase: "started", thread: "early" }), 409);
    assert.equal(pool.receipt(device, { ...receipt, phase: "accepted" }), 200);
    assert.equal(pool.receipt(device, { ...receipt, phase: "accepted" }), 200);
    assert.equal(pool.receipt(device, { ...receipt, phase: "started", thread: `thread-${index}` }), 200);
    assert.equal(pool.receipt(device, { ...receipt, phase: "tested", output: "{}", patch: digest }), 200);
  }
  assert.deepEqual((await Promise.all([executeFirst, executeSecond])).map(result => result.phase), ["tested", "tested"]);
  assert.deepEqual(threads, ["thread-0", "thread-1"]);
  assert.deepEqual(pool.snapshot().devices.map(device => [device.id, device.count]), [[first.id, 0], [second.id, 0]]);
  assert.deepEqual(audit.map(event => (event.details as { action: string }).action),
    ["offered", "offered", "accepted", "started", "tested", "accepted", "started", "tested"]);
  assert.ok(!JSON.stringify(audit).includes('"output"'));
});

test("AC-3 同一设备并发重取只复核一次，改派后两个请求均收不到工单", async t => {
  const config = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_WAIT_MS: "100" });
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id]), config);
  const stop = new AbortController();
  let releaseReview!: () => void;
  const reviewGate = new Promise<void>(resolve => { releaseReview = resolve; });
  t.after(() => { releaseReview(); stop.abort(); pool.close(); });

  let reviews = 0;
  let assignee = "alice";
  const execution = pool.execute(work, stop.signal, 5000, () => {}, async () => {
    reviews++;
    if (reviews > 1) await reviewGate;
    if (assignee !== "alice") throw new IssueVerificationUncertain("needs-reconciliation");
  });
  const stopped = assert.rejects(execution, { reason: "needs-reconciliation" });
  const initial = await pool.poll(first, stop.signal);
  assert.ok(initial.status === 200 && initial.offer);
  assert.equal(reviews, 1);

  const replay = pool.poll(first, stop.signal);
  assert.equal(reviews, 2);
  const duplicate = pool.poll(first, stop.signal);
  assignee = "bob";
  releaseReview();

  const results = await Promise.all([replay, duplicate]);
  assert.equal(reviews, 2);
  assert.deepEqual(results, [{ status: 200, offer: null }, { status: 409 }]);
  stop.abort();
  await stopped;
});

test("断线后只向原设备重发未确认工单，主机重启后不把状态未明的工单交给其他设备", async t => {
  const { checkpoint, audit } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id, second.id]));
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiter = pool.poll(first, signal);
  const pending = assert.rejects(pool.execute(work, signal, 1000, () => {}, revalidate), { reason: "needs-reconciliation" });
  const delivery = await waiter;
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  const replay = await pool.poll(first, signal);
  assert.deepEqual(replay, delivery);
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  pool.close();
  await pending;
  const restarted = createCodeWorkerPool(checkpoint, new Set([first.id, second.id]));
  t.after(restarted.close);
  // 接收记录可能已落库但设备没拿到应答。租约结束后不能靠原回执继续开工。
  assert.equal(restarted.receipt(first, { id, digest, at: 100, phase: "accepted" }), 410);
  assert.equal(restarted.receipt(first, { id, digest, at: 101, phase: "started", thread: "stale" }), 410);
  assert.equal(restarted.snapshot().attempts[0]?.state, "interrupted");
  assert.equal(audit.filter(event => (event.details as { action: string }).action === "offered").length, 1);
});
