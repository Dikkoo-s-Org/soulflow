import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { deviceWaitBinding } from "../../src/delivery/device-wait.mts";
import { readCodeReceipt } from "../../src/execution/code-worker/protocol.mts";
import { createCodeWorkerPool } from "../../src/execution/code-worker/pool.mts";
import { memory, startOffer, acceptOffer, base, finishOffer, id, nextOffer, queueDevice, queueFixture, type QueuePrepare,
  queueRepo, revision, workerTimeout } from "./fixtures.mts";

test("独立工单只凭当前失败回执在原批准提交恢复一次", async t => {
  for (const scenario of ["approved", "no-request", "wrong-attempt", "wrong-revision", "changed-owner", "revoked-scope"] as const) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([1]);
      const original = fixture.claims.get("1");
      assert.ok(original?.approval);
      const attempt = id(2);
      const failure = { stage: "device", reason: "device-failed", workerStage: "tests" } as const;
      fixture.claims.set("1", { ...original, phase: "deliveryFailed", failure, sessionId: "old-thread",
        deviceWait: { version: 1, binding: deviceWaitBinding(queueRepo, original), offered: attempt } });
      const issue = fixture.issues.get(1);
      assert.ok(issue);
      if (scenario === "changed-owner") fixture.issues.set(1, { ...issue, assignees: ["other"] });
      const sourceRefresh = { issue: 1, requestId: original.requestId, version: original.approval.version,
        issueRevision: original.approval.issueRevision, revision: scenario === "wrong-revision" ? revision : base,
        attemptId: scenario === "wrong-attempt" ? id(3) : attempt };

      const options = { delivery: {
        ...(scenario === "no-request" ? {} : { sourceRefresh }),
        recoverDeviceTestAttempts: new Set([sourceRefresh.attemptId]),
        // 此处模拟旧版显式恢复查询，未提供真实开工回执、候选补丁和隔离诊断，不能作为自动续派的验收证据。
        failedWorkerAttempt: () => ({ id: attempt, failureStage: "tests" as const }),
        reviewScopeCurrent: () => scenario !== "revoked-scope",
      }, async checkout(request: QueuePrepare) {
        assert.equal(request.spec.baseRevision, base);
        assert.deepEqual(request.spec, original.delivery);
        assert.deepEqual(request.previousFailure, failure);
        assert.equal(request.requireDevice, true);
        assert.equal(request.sourceHandoff, undefined);
        return base;
      } };
      if (scenario === "approved") {
        const beforeOffer = fixture.open(options);
        try {
          await beforeOffer.dispatch.refresh();
          await setImmediate();
          assert.equal(fixture.claims.get("1")?.pendingWorkerAttempt, attempt);
          assert.equal(fixture.claims.get("1")?.recoveredWorkerAttempts, undefined);
          assert.equal(fixture.attempts.size, 0);
        } finally { await beforeOffer.close(); }
      }
      const session = fixture.open(options);
      const polling = new AbortController();
      try {
        const device = queueDevice("a");
        const poll = session.workers.poll(device, AbortSignal.any([polling.signal, AbortSignal.timeout(workerTimeout)]));
        await session.dispatch.refresh();
        if (scenario === "approved") {
          const offer = await nextOffer(poll);
          assert.deepEqual(offer.work, fixture.work(1));
          assert.notEqual(offer.id, attempt);
          assert.equal(await acceptOffer(session.workers, device, offer), 200);
          finishOffer(session.workers, device, offer);
          await setImmediate();
          assert.deepEqual(fixture.writes, [1]);
          assert.deepEqual(fixture.claims.get("1")?.recoveredWorkerAttempts, [attempt]);
          assert.equal(fixture.claims.get("1")?.sourceRefresh, undefined);
        } else {
          await setImmediate();
          polling.abort();
          assert.deepEqual(await poll, { status: 200, offer: null });
          assert.deepEqual(session.prepares, []);
          assert.equal(fixture.claims.get("1")?.recoveredWorkerAttempts, undefined);
        }
        assert.deepEqual(fixture.claims.get("1")?.approval, original.approval);
      } finally { polling.abort(); await session.close(); }

      const restored = fixture.open(options);
      try {
        await restored.dispatch.refresh();
        assert.deepEqual(restored.prepares, []);
        assert.equal(fixture.attempts.size, scenario === "approved" ? 1 : 0);
      } finally { await restored.close(); }
    });
  }
});

async function failedPool(started: boolean, oversized = false) {
  const { attempts, work } = await queueFixture([1]);
  const task = work(1, revision);
  const device = queueDevice("a");
  const reopen = () => createCodeWorkerPool(memory(attempts), new Set([device.id]));
  const pool = reopen();
  try {
    const signal = AbortSignal.timeout(workerTimeout);
    const poll = pool.poll(device, signal);
    const job = pool.execute(task, signal, workerTimeout, () => {}, async () => {});
    const offer = await nextOffer(poll);
    assert.equal(await acceptOffer(pool, device, offer), 200);
    if (started) startOffer(pool, device, offer);
    // 使用协议解析后的字段顺序，确保普通失败与精简失败确实命中同一回执摘要。
    const fields = { id: offer.id, digest: offer.digest, phase: "failed", at: 3 };
    const plain = readCodeReceipt(fields);
    const large = readCodeReceipt({ ...fields, failureReason: "receipt-too-large" });
    assert.ok(plain?.phase === "failed" && large?.phase === "failed");
    const receipt = oversized ? large : plain;
    assert.equal(pool.receipt(device, receipt), 200);
    assert.deepEqual(await job, receipt);
    return { attempts, task, device, reopen, receipt, conflict: oversized ? plain : large, first: pool.failedAttempt(task) };
  } finally { pool.close(); }
}

test("[AC-1] [Issue #412] 主机只按失败前的已确认状态记录开工依据，重启后保留原执行提交", async () => {
  for (const started of [false, true]) {
    const { attempts, task, reopen, first, receipt } = await failedPool(started);
    const failureFrom = started ? "started" : "accepted";
    const stored = attempts.get(receipt.id);
    assert.ok(stored?.receipt);
    assert.equal(stored.receipt.failureFrom, failureFrom);
    assert.deepEqual(first, { id: receipt.id, revision: task.revision, failureFrom });
    const pool = reopen();
    try {
      assert.deepEqual(pool.failedAttempt(task), first);
      const { plan } = task;
      for (const change of [{ repo: "other/repo" }, { issue: 2 }, { issueRevision: "d".repeat(64) },
        { plan: { ...plan, flowId: id(8) } }, { plan: { ...plan, version: plan.version + 1 } },
        { plan: { ...plan, flowDigest: "e".repeat(64) } }, { plan: { ...plan, batchDigest: "f".repeat(64) } }]) {
        assert.equal(pool.failedAttempt({ ...task, ...change }), undefined);
      }
      assert.equal(attempts.size, 1);
    } finally { pool.close(); }
    const newer = id(9);
    attempts.set(newer, { ...stored, id: newer, state: "cancelled" });
    const cancelled = reopen();
    try { assert.deepEqual(cancelled.failedAttempt(task), first); }
    finally { cancelled.close(); }
    attempts.set(newer, { ...stored, id: newer, state: "interrupted" });
    const superseded = reopen();
    try { assert.equal(superseded.failedAttempt(task), undefined); }
    finally { superseded.close(); }
  }
});

test("[AC-1] [Issue #412] 旧记录即使有线程也不推断已开工，重放不补写", async () => {
  const { attempts, task, device, reopen, receipt } = await failedPool(true);
  const row = attempts.get(receipt.id);
  assert.ok(row?.receipt?.thread);
  delete row.receipt.failureFrom;
  const prior = structuredClone(attempts);
  const pool = reopen();
  try {
    assert.deepEqual(pool.failedAttempt(task), { id: row.id, revision: task.revision });
    assert.equal(pool.receipt(device, receipt), 200);
    assert.deepEqual(attempts, prior);
  } finally { pool.close(); }
});

test("[AC-1] [Issue #412] 普通失败与超限失败双向冲突均拒收，原样重放不改首次记录", async () => {
  for (const oversized of [false, true]) {
    const { attempts, task, device, reopen, receipt, conflict, first } = await failedPool(true, oversized);
    const prior = structuredClone(attempts);
    const pool = reopen();
    try {
      assert.equal(pool.receipt(device, conflict), 409);
      assert.equal(pool.receipt(device, receipt), 200);
      assert.equal(pool.receipt(device, conflict), 409);
      assert.deepEqual(pool.failedAttempt(task), first);
      assert.equal(attempts.size, 1);
      assert.deepEqual(attempts, prior);
    } finally { pool.close(); }
  }
});
