import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { queueFixture } from "./fixtures.mts";

for (const phase of ["waiting", "checkingSources", "deliveryFailed"] as const) {
  test("[Issue #643] [AC-3] 旧设备离线后不能由本机接管 " + phase, async () => {
    const fixture = await queueFixture([1]);
    const original = fixture.claims.get("1");
    assert.ok(original?.approval);
    fixture.claims.set("1", { ...original, phase,
      ...(phase === "deliveryFailed" ? { failure: { stage: "tests", reason: "check-failed" } as const } : {}) });
    const session = fixture.open({ query: false, delivery: {
      executionMode: "local", hasAnyWorkerAttempt: () => true, hasWorkerAttempt: () => false,
    } });
    try {
      await session.dispatch.refresh();
      await setImmediate();
      assert.deepEqual(session.prepares, []);
      const stored = fixture.claims.get("1");
      assert.equal(stored?.phase, phase === "deliveryFailed" ? phase : "uncertain");
      assert.equal(stored?.retryCount, original.retryCount);
    } finally { await session.close(); }
  });
}
