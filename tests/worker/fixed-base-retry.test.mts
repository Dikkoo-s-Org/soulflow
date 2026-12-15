import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { deviceWaitBinding } from "../../src/delivery/device-wait.mts";
import { verifyCandidatePatch } from "../../src/execution/candidate/patch.mts";
import { workerDeliveryFailure } from "../../src/execution/code-worker/attempt.mts";
import { contentDigest, readCodeReceipt } from "../../src/execution/code-worker/protocol.mts";
import { createCodeWorkerPool } from "../../src/execution/code-worker/pool.mts";
import { fileText, memory, startOffer, acceptOffer, base, finishOffer, id, nextOffer, queueDevice, queueFixture, type QueuePrepare,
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

async function originalFailure(scenario: string) {
  const fixture = await queueFixture([1]);
  const original = fixture.claims.get("1");
  assert.ok(original?.approval && original.delivery);
  const device = queueDevice("a");
  const pool = createCodeWorkerPool(memory(fixture.attempts), new Set([device.id]));
  const work = fixture.work(1);
  const source = work.files[0];
  assert.ok(source);
  const assertion = scenario === "assertion";
  const path = assertion ? "tests/queue.test.mts" : source.path;
  const oldError = scenario === "old-error";
  const before = oldError ? `${fileText}export const previous: number = true;\n` : fileText;
  work.files = [{ ...source, path, sha256: contentDigest(before), bytes: Buffer.byteLength(before) }];
  work.context = JSON.stringify({ editableFiles: [{ path, text: before }], readOnlySources: {} });
  const signal = AbortSignal.timeout(workerTimeout);
  try {
    const poll = pool.poll(device, signal);
    const job = pool.execute(work, signal, workerTimeout, () => {}, async () => {}, receipt =>
      verifyCandidatePatch(new Map([[path, { content: before, mode: 0o100644 }]]),
        receipt.candidateFiles ?? [], receipt.candidatePatch ?? ""));
    const offer = await nextOffer(poll);
    assert.equal(await acceptOffer(pool, device, offer), 200);
    const sessionId = scenario === "not-started" ? "old-thread" : startOffer(pool, device, offer);
    const replacement = scenario === "syntax" ? "" : scenario === "typo" ? "({workable:true}).workabl" : "true";
    const after = before.replace("false", replacement);
    const candidateFiles = [{ path, before: contentDigest(before), after: contentDigest(after), mode: 0o100644 }];
    const candidatePatch = [`diff --git a/before/${path} b/after/${path}`, `--- a/before/${path}`, `+++ b/after/${path}`,
      oldError ? "@@ -1,2 +1,2 @@" : "@@ -1 +1 @@", "-export const ready = false;", `+export const ready = ${replacement};`,
      ...(oldError ? [" export const previous: number = true;"] : []), ""].join("\n");
    const code = assertion ? "TEST:ERR_ASSERTION" : scenario === "environment" ? "TS2307"
      : scenario === "syntax" ? "TS1109" : scenario === "typo" ? "TS2551" : "TS2322";
    const failure = readCodeReceipt({ id: offer.id, digest: offer.digest, phase: "failed", at: 3, failureStage: "tests",
      isolation: { step: "quality", outcome: "exit", exitCode: 1, diagnostics: [`${path}:${oldError ? 2 : 1}:14 ${code}`],
        ...(scenario === "incomplete" ? { diagnosticsIncomplete: true } : {}) },
      candidateFiles, candidateDigest: contentDigest(JSON.stringify(candidateFiles)),
      ...(scenario === "missing-patch" ? {} : { candidatePatch, candidatePatchDigest: contentDigest(candidatePatch) }) });
    assert.ok(failure?.phase === "failed");
    assert.equal(pool.receipt(device, failure), 200);
    assert.deepEqual(await job, failure);
    assert.equal(pool.receipt(device, failure), 200);
    const row = fixture.attempts.get(offer.id);
    assert.ok(row?.receipt);
    if (scenario === "bad-digest") row.receipt.digest = "b".repeat(64);
    if (scenario === "conflicting-offer") fixture.attempts.set(id(4), { ...row, id: id(4), state: "cancelled" });
    const delivery = { ...original.delivery, files: [path], dependsOn: scenario === "upstream" ? [2] : [] };
    const failed = { ...original, delivery, phase: "deliveryFailed" as const, sessionId, failure: workerDeliveryFailure(failure) };
    if (scenario === "conflicting-failure") failed.failure.candidatePatchDigest = "a".repeat(64);
    fixture.claims.set("1", { ...failed, deviceWait: { version: 1, binding: deviceWaitBinding(queueRepo, failed), offered: offer.id } });
    const issue = fixture.issues.get(1);
    assert.ok(issue);
    if (scenario === "wrong-owner") fixture.issues.set(1, { ...issue, assignees: ["another"] });
    return { fixture, oldOffer: offer.id, device, work, failed };
  } finally { pool.close(); }
}

test("原卡授权的设备工单自动续派", async t => {
  for (const scenario of ["typescript", "syntax", "typo", "old-error", "assertion", "not-authorized", "not-started", "missing-patch", "incomplete",
    "bad-digest", "conflicting-failure", "environment", "conflicting-offer", "explicit-override", "wrong-owner", "upstream", "write-error",
    "second-failure", "revoked"] as const) {
    await t.test(`[AC-2] [Issue #471] 原提交上的一次设备续派 ${scenario}`, async () => {
      const { fixture, oldOffer, device, work, failed } = await originalFailure(scenario);
      assert.ok(failed.approval);
      const explicit = { issue: 1, requestId: failed.requestId, version: failed.approval.version,
        issueRevision: failed.approval.issueRevision, revision: base, attemptId: id(3) };
      let authorized = scenario !== "not-authorized";
      let pool: ReturnType<typeof createCodeWorkerPool>;
      const options = { delivery: {
        reviewScopeCurrent: () => true,
        failedWorkerAttempt: () => pool.failedAttempt(work),
        automaticWorkerRepair: { authorized: () => authorized, attemptsForIssue: () => pool.attemptsForIssue(queueRepo, 1) },
        ...(scenario === "explicit-override" ? { sourceRefresh: explicit, recoverDeviceTestAttempts: new Set([explicit.attemptId]) } : {}),
      }, async checkout(request: QueuePrepare) {
        assert.deepEqual(request.spec, failed.delivery);
        assert.deepEqual(request.previousFailure, failed.failure);
        assert.equal(request.requireDevice, true);
        assert.equal(request.sourceHandoff, undefined);
        if (scenario === "revoked") authorized = false;
        return base;
      } };
      const open = () => {
        const session = fixture.open(options);
        pool = session.workers;
        return session;
      };
      const expectedOffer = ["typescript", "syntax", "typo", "second-failure"].includes(scenario);
      const prior = fixture.attempts.size;
      let interrupted: ReturnType<typeof fixture.claims.get>;
      const persist = fixture.claims.set.bind(fixture.claims);
      fixture.claims.set = (key, claim) => {
        if (claim.recoveryDispatchAttempt && scenario === "write-error") {
          interrupted = fixture.claims.get(key);
          throw Error("模拟派发已保存、认领交接写入失败");
        }
        return persist(key, claim);
      };
      const session = open();
      const polling = new AbortController();
      try {
        // 断言场景使用真实测试文件路径，只核对入队，不让固定使用 src 文件的测试设备执行。
        const poll = scenario === "assertion" ? undefined
          : session.workers.poll(device, AbortSignal.any([polling.signal, AbortSignal.timeout(workerTimeout)]));
        await Promise.all([session.dispatch.refresh(), session.dispatch.refresh()]);
        await setImmediate();
        if (expectedOffer && poll) {
          const offer = await nextOffer(poll);
          assert.deepEqual(offer.work, work);
          const resumed = fixture.claims.get("1");
          assert.equal(resumed?.recoveryDispatchAttempt, offer.id);
          assert.deepEqual(resumed?.recoveredWorkerAttempts, [oldOffer]);
          assert.equal(resumed?.pendingWorkerAttempt, undefined);
          assert.equal(resumed?.retryCount, 1);
          assert.equal(await acceptOffer(session.workers, device, offer), 200);
          if (scenario === "second-failure") {
            startOffer(session.workers, device, offer);
            assert.equal(session.workers.receipt(device, { id: offer.id, digest: offer.digest,
              at: 3, phase: "failed", failureStage: "tests" }), 200);
            await setImmediate();
          } else {
            finishOffer(session.workers, device, offer);
            await session.waitForDelivery(1, AbortSignal.timeout(workerTimeout));
            assert.deepEqual(fixture.writes, [1]);
          }
        } else if (!poll) {
          assert.equal(fixture.claims.get("1")?.pendingWorkerAttempt, oldOffer);
          assert.equal(fixture.claims.get("1")?.retryCount, undefined);
          return;
        } else {
          polling.abort();
          assert.deepEqual(await poll, { status: 200, offer: null });
          assert.deepEqual(session.prepares, scenario === "write-error" || scenario === "revoked" ? [1] : []);
          assert.equal(fixture.claims.get("1")?.retryCount, undefined);
        }
      } finally { polling.abort(); await session.close(); }
      if (scenario === "write-error") {
        assert.ok(interrupted);
        persist("1", interrupted);
        assert.equal([...fixture.attempts.values()].at(-1)?.state, "cancelled");
      }
      const restored = open();
      try {
        await restored.dispatch.refresh();
        await setImmediate();
        assert.deepEqual(restored.prepares, []);
        assert.equal(fixture.attempts.size, prior + Number(expectedOffer || scenario === "write-error"));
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
