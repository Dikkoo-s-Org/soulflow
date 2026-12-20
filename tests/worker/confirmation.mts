import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { createCodeWorkerPool } from "../../src/execution/code-worker/pool.mts";
import { storedClaimField } from "../../src/workbench/issue/checkpoint.mts";
import { acceptOffer, finishOffer, nextOffer, queueOwner, queueRepo, type queueFixture, type QueueDevice, workerTimeout } from "./fixtures.mts";

type Failure = { fixture: Awaited<ReturnType<typeof queueFixture>>; device: QueueDevice; oldOffer: string };
export function testWorkerRepairDecision(originalFailure: (scenario: string, context: TestContext) => Promise<Failure>) {
  for (const scenario of ["approve", "waiting", "decline", "changed", "expired", "revoked", "storage", "conflicting-failure",
    "environment", "not-started", "preapproved", "conflicting-offer"]) {
    test(`[AC-1] [AC-2] [Issue #404] 设备失败后原成员的单次决定 ${scenario}`, async child => {
      const blocked = ["conflicting-failure", "environment", "not-started", "preapproved", "conflicting-offer"].includes(scenario);
      const { fixture, device, oldOffer } = await originalFailure(blocked ? scenario : "not-authorized", child);
      let binding = "a".repeat(64);
      let pool: ReturnType<typeof createCodeWorkerPool>;
      const open = (maxActive: number) => {
        const session = fixture.open({ maxActive, delivery: {
          reviewScopeCurrent: () => true, failedWorkerAttempt: scope => pool.failedAttempt(scope),
          automaticWorkerRepair: { authorized: () => scenario === "preapproved", confirmationBinding: () => binding,
            attemptsForIssue: () => pool.attemptsForIssue(queueRepo, 1) },
        } });
        pool = session.workers;
        return session;
      };
      // 模拟无可用执行位时先持久化决定，重启后再由正常调度消费。
      const session = open(scenario === "waiting" || scenario === "conflicting-failure" ? 1 : 0);
      let checkpoint: ReturnType<typeof fixture.claims.get>;
      try {
        await session.dispatch.refresh();
        const { repairCards, answerRepair, hasRepair } = session.dispatch;
        assert.deepEqual(repairCards("other"), []);
        assert.deepEqual(session.prepares, []);
        if (blocked) {
          assert.deepEqual(repairCards(queueOwner), []);
          return;
        }
        const [card] = repairCards(queueOwner);
        assert.ok(card);
        assert.equal(card.flowId, fixture.flow.id);
        assert.equal(hasRepair(card.id), true);
        assert.ok(card.prompt.includes(oldOffer) && card.prompt.includes("TS2322"));
        assert.ok(!card.prompt.includes("export const"));
        const approve = { authorization: card.questions[0]?.options[0]?.label };
        const decline = { authorization: card.questions[0]?.options[1]?.label };
        assert.equal(await answerRepair(card.id, "other", approve), 409);
        assert.equal(await answerRepair(card.id, queueOwner, { ...approve, allowSameScopeRepair: true }), 422);
        assert.equal(await answerRepair(card.id, queueOwner, { authorization: "授权执行并开草稿 PR" }), 422);
        if (scenario === "expired") {
          const pending = answerRepair(card.id, queueOwner, approve);
          binding = "b".repeat(64);
          assert.equal(await pending, 409);
          assert.notEqual(repairCards(queueOwner)[0]?.id, card.id);
          assert.equal(fixture.claims.get("1")?.workerRepairDecision, undefined);
          return;
        }
        if (scenario === "changed") {
          const issue = fixture.issues.get(1);
          assert.ok(issue);
          fixture.issues.set(1, { ...issue, body: "新版工单" });
          assert.equal(await answerRepair(card.id, queueOwner, approve), 409);
          assert.equal(fixture.claims.get("1")?.workerRepairDecision, undefined);
          await session.dispatch.refresh();
          assert.deepEqual(repairCards(queueOwner), []);
          return;
        }
        if (scenario === "storage") {
          fixture.claims.set = () => { throw Error("写入失败"); };
          assert.equal(await answerRepair(card.id, queueOwner, approve), 503);
          assert.equal(repairCards(queueOwner)[0]?.id, card.id);
          assert.deepEqual(session.prepares, []);
          return;
        }
        const answer = scenario === "decline" ? decline : approve;
        assert.deepEqual(await Promise.all([answerRepair(card.id, queueOwner, answer), answerRepair(card.id, queueOwner, answer)]), [200, 409]);
        assert.equal(await answerRepair(card.id, queueOwner, approve), 409);
        assert.deepEqual(repairCards(queueOwner), []);
        await setImmediate();
        const claim = fixture.claims.get("1");
        const decision = claim?.workerRepairDecision;
        assert.ok(decision);
        assert.equal(decision.decision, scenario === "decline" ? "declined" : "approved");
        assert.equal(decision.actor, queueOwner);
        assert.equal(decision.attemptId, oldOffer);
        const records = session.audit.filter(event => event.details.workerRepairDecision);
        assert.equal(records.length, 1);
        assert.deepEqual(records[0]?.details.workerRepairDecision, decision);
        assert.equal(records[0]?.details.failure?.candidatePatch, undefined);
        const key = { area: "github-issues", id: "1", version: 1 };
        assert.equal(storedClaimField(claim, key), undefined);
        assert.equal(storedClaimField({ ...claim, workerRepairDecision: { ...decision, actor: "other" } }, key), "workerRepairDecision");
        assert.ok(!JSON.stringify(session.dispatch.snapshot(true, "other")).includes(decision.binding));
        if (scenario === "waiting") {
          assert.equal(claim?.pendingWorkerAttempt, oldOffer);
          assert.equal(fixture.attempts.size, 1);
          checkpoint = structuredClone(claim);
        }
      } finally { await session.close(); }
      // 模拟等待在线设备时进程骤停，保留关闭前最后一次真实写入。
      if (checkpoint) fixture.claims.set("1", checkpoint);
      if (scenario === "revoked") binding = "b".repeat(64);
      const restored = open(1);
      try {
        assert.deepEqual(restored.dispatch.repairCards(queueOwner), []);
        if (scenario === "approve" || scenario === "waiting") {
          const poll = restored.workers.poll(device, AbortSignal.timeout(workerTimeout));
          await Promise.all([restored.dispatch.refresh(), restored.dispatch.refresh()]);
          const offer = await nextOffer(poll);
          assert.notEqual(offer.id, oldOffer);
          assert.equal(await acceptOffer(restored.workers, device, offer), 200);
          finishOffer(restored.workers, device, offer);
          await setImmediate();
          assert.deepEqual(fixture.claims.get("1")?.recoveredWorkerAttempts, [oldOffer]);
          assert.deepEqual(fixture.writes, [1]);
          assert.equal(fixture.attempts.size, 2);
        } else {
          await restored.dispatch.refresh();
          assert.deepEqual(restored.prepares, []);
          assert.equal(fixture.attempts.size, 1);
        }
      } finally { await restored.close(); }
    });
  }
}
