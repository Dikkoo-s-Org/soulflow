import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { deviceWaitBinding } from "../../src/delivery/device-wait.mts";
import { acceptOffer, base, finishOffer, id, nextOffer, queueDevice, queueFixture, type QueuePrepare,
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
