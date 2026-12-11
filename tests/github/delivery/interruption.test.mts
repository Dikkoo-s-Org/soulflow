import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, type IssueDetail } from "../../../src/connections/issue-tracker.mts";
import { deviceWaitBinding } from "../../../src/delivery/device-wait.mts";
import { createIssueDispatch, type Claim } from "../../../src/workbench/issue/dispatch.mts";
import { spec } from "../../fixtures/github/delivery.mts";

test("设备确认中断的工单仅能按原授权、提交和派发 ID 恢复一次", async t => {
  const repo = "a/b";
  const baseRevision = "b".repeat(40);
  const attemptId = "interrupted-attempt";
  const issue: IssueDetail = { number: 7, title: "修复回执", body: "保留批准范围。", url: "https://github.com/a/b/issues/7",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const quality = { policy: 1, flowDigest: "c".repeat(64), batchDigest: "d".repeat(64) };
  const approval = { flowId: "flow", planId: "plan", version: 4, issueRevision: issueRevision(issue), quality };
  const sourceRefresh = { issue: issue.number, requestId: "approval", version: approval.version,
    issueRevision: approval.issueRevision, revision: baseRevision, attemptId };

  for (const scenario of ["approved", "unconfigured", "host-timeout", "different-base", "different-attempt",
    "changed-issue", "superseded-before-offer", "dependent-issue"] as const) {
    await t.test(scenario, async () => {
      let stored: Claim = { ...issue, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member",
        phase: "uncertain", sessionId: "original-session", failure: { stage: "preflight", reason: "unavailable" }, approval,
        delivery: { ...spec, baseRevision, ...(scenario === "dependent-issue" ? { dependsOn: [6] } : {}) } };
      stored.deviceWait = { version: 1, binding: deviceWaitBinding(repo, stored), offered: attemptId };
      const events: string[] = [];
      let prepares = 0;
      let published = 0;
      const tracker: DeliveryTracker = {
        repo, candidates: async () => [], account: async () => "member", assign: async () => assert.fail("不能改负责人"),
        read: async () => scenario === "changed-issue" ? { ...issue, body: "新版工单" } : issue,
        delivery: { checkout: async () => assert.fail("使用派发测试工作区"), find: async () => undefined,
          publish: async () => { published++; return { number: 9, state: "OPEN", url: "https://github.com/a/b/pull/9" }; } },
      };
      for (let restart = 0; restart < 2; restart++) {
        const dispatch = createIssueDispatch(tracker, { load: () => [stored], save(_id, next, event) {
          stored = next;
          if (event) events.push((event.details as { action: string }).action);
          return true;
        } }, async () => assert.fail("不能切换执行方式"), () => true, 1, new Map(), {
          specs: new Map(), executionMode: "device", conversation: true, requireQuality: true, pollMs: 60_000,
          ...(scenario !== "unconfigured" ? { sourceRefresh, recoverDeviceTestAttempts: new Set([attemptId]) } : {}),
          reviewScopeCurrent: () => true,
          hasWorkerAttempt: () => true,
          confirmedWorkerInterruption(scope) {
            assert.deepEqual(scope, { repo, issue: issue.number, issueRevision: approval.issueRevision,
              plan: { flowId: approval.flowId, version: approval.version, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest } });
            if (scenario === "host-timeout" || scenario === "superseded-before-offer" && prepares > 0) return;
            return { id: scenario === "different-attempt" ? "another-attempt" : attemptId,
              revision: scenario === "different-base" ? "e".repeat(40) : baseRevision };
          },
          async prepare(input, connected, signal) {
            prepares++;
            assert.equal(input.requireDevice, true);
            assert.deepEqual(input.spec, { ...spec, baseRevision });
            assert.deepEqual(input.previousFailure, { stage: "device", reason: "device-interrupted" });
            assert.ok(input.revalidateWorker && input.workerOffered);
            await input.revalidateWorker(signal);
            input.workerOffered("new-attempt");
            connected("recovered-session");
            return { workspace: "fixture", branch: input.branch, base: baseRevision, head: "f".repeat(40) };
          },
        });
        try {
          for (let i = 0; i < 3; i++) {
            await dispatch.refresh();
            await setImmediate();
          }
        } finally { await dispatch.close(); }
      }
      const resumed = scenario === "approved";
      assert.equal(prepares, resumed || scenario === "superseded-before-offer" ? 1 : 0);
      assert.equal(published, resumed ? 1 : 0);
      assert.equal(events.filter(action => action === "worker-redispatched").length, resumed ? 1 : 0);
      assert.equal(stored.recoveryDispatchAttempt, resumed ? "new-attempt" : undefined);
      assert.deepEqual(stored.recoveredWorkerAttempts, resumed ? [attemptId] : undefined);
      if (scenario === "unconfigured") {
        assert.equal(stored.phase, "uncertain");
        assert.equal(stored.failure?.reason, "device-interrupted");
      }
    });
  }
});
