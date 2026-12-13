import assert from "node:assert/strict";
import { test } from "node:test";
import type { Claim } from "../../../../src/delivery/issue/state.mts";
import { head, repairHead, baseHead, merge, policy, mergeKey, fixture } from "./fixtures.mts";
import { externalHead, repairMergeKey, waitForDelivery, formalRepairFixture } from "./repair-fixture.mts";

test("AC-1 续修执行或发布待确认时暂停旧头合并，解除后核验当前头", async t => {
  const states: NonNullable<Claim["reviewFix"]>[] = [
    { from: head, state: "running" },
    { from: head, state: "publishing", pendingHead: repairHead, base: policy.base },
  ];
  for (const reviewFix of states) {
    await t.test(`AC-1 ${reviewFix.state} 保留续修记录并等待当前头复核`, async () => {
      const { start, calls, controls, receipts, rows, claim } = fixture();
      const workbench = start();
      const expectedReviewFix = structuredClone(reviewFix);
      claim.reviewFix = reviewFix;
      workbench.recordReview();

      await workbench.sync();
      assert.deepEqual({ intents: [...rows.entries()], writes: calls.filter(call => call === "merge").length },
        { intents: [], writes: 0 });
      assert.deepEqual(claim.reviewFix, expectedReviewFix);
      assert.equal(controls.pull.head, head);

      const target = claim.target;
      assert.ok(target);
      const updatedPull = { ...controls.pull, head: repairHead };
      controls.pull = updatedPull;
      claim.pull = updatedPull;
      claim.pulls = [updatedPull];
      claim.target = { ...target, head: repairHead, base: policy.base };
      claim.reviewFix = { from: head, state: "complete", pendingHead: repairHead, base: policy.base };

      await workbench.sync();
      assert.deepEqual({ intents: [...rows.entries()], writes: calls.filter(call => call === "merge").length },
        { intents: [], writes: 0 });

      receipts.review.key.head = repairHead;
      receipts.review.packetId = "2".repeat(64);
      workbench.recordReview();
      await workbench.sync();
      assert.equal(calls.filter(call => call === "merge").length, 1);
      assert.deepEqual([...rows.keys()], [`pull:${updatedPull.number}:${repairHead}`]);
      const result = rows.get(`pull:${updatedPull.number}:${repairHead}`);
      assert.equal(result?.packetId, receipts.review.packetId);
      assert.equal(result?.merge, merge);
    });
  }
});

test("AC-2 意图预留前及最终写入前启动续修时暂停合并", async t => {
  for (const checkpoint of ["beforeChecks", "beforeMerge"] as const) {
    const beforeReservation = checkpoint === "beforeChecks";
    for (const replace of [false, true]) {
      await t.test(`AC-2 ${beforeReservation ? "预留前" : "写入前"}${replace ? "替换认领记录" : "原地更新认领记录"}`, async () => {
        const { start, calls, controls, rows, claim, claims } = fixture();
        let entered!: () => void;
        let release!: () => void;
        const waiting = new Promise<void>(resolve => { entered = resolve; });
        const resume = new Promise<void>(resolve => { release = resolve; });
        controls[checkpoint] = () => {
          entered();
          return resume;
        };
        const workbench = start();
        workbench.recordReview();
        const sync = workbench.sync();
        await Promise.race([waiting, sync.then(() => assert.fail("同步提前结束，未进入指定检查点"))]);
        const originalIntents = [...rows.entries()];
        try {
          if (beforeReservation) {
            assert.deepEqual(originalIntents, []);
          } else {
            assert.equal(originalIntents.length, 1);
            assert.equal(rows.get(mergeKey)?.head, head);
            assert.equal(rows.get(mergeKey)?.submitted, false);
          }
          const reviewFix: NonNullable<Claim["reviewFix"]> = beforeReservation
            ? { from: head, state: "running" }
            : { from: head, state: "publishing", pendingHead: repairHead, base: policy.base };
          if (replace) claims.set(claim.number, { ...claim, reviewFix });
          else claim.reviewFix = reviewFix;
        } finally {
          release();
          await sync;
        }
        assert.deepEqual({ intents: [...rows.entries()], writes: calls.filter(call => call === "merge").length },
          { intents: originalIntents, writes: 0 });
      });
    }
  }
});

test("AC-2 续修发布待确认时重叠轮询和重启继续回查已提交请求", async () => {
  const { start, calls, controls, rows, claim } = fixture();
  let entered!: () => void;
  let release!: () => void;
  const submitted = new Promise<void>(resolve => { entered = resolve; });
  const lostResponse = new Promise<void>(resolve => { release = resolve; });
  controls.onMerge = async () => {
    entered();
    await lostResponse;
    throw Error("合并响应丢失");
  };
  const workbench = start();
  workbench.recordReview();
  const first = workbench.sync();
  await Promise.race([submitted, first.then(() => assert.fail("同步提前结束，未发出合并请求"))]);
  const reviewFix = { from: head, state: "publishing" as const, pendingHead: repairHead, base: policy.base };
  const expectedReviewFix = structuredClone(reviewFix);
  claim.reviewFix = reviewFix;
  const beforeOverlap = calls.length;
  const overlapping = workbench.sync();
  release();
  await Promise.all([first, overlapping]);
  assert.ok(calls.slice(beforeOverlap).includes("find"));
  assert.equal(controls.pull.state, "OPEN");
  const intent = rows.get(mergeKey);
  assert.ok(intent);
  assert.equal(intent.submitted, true);
  assert.equal(intent.requestMerge, undefined);
  assert.equal(intent.merge, undefined);
  assert.equal(calls.filter(call => call === "merge").length, 1);

  const restarted = start();
  const beforeOpenReadback = calls.length;
  await restarted.sync();
  assert.deepEqual(calls.slice(beforeOpenReadback), ["poll", "find"]);
  assert.deepEqual([...rows.entries()], [[mergeKey, intent]]);

  const mergedBy = "human-maintainer";
  controls.pull = { ...controls.pull, state: "MERGED", mergeCommit: merge, mergedBy };
  const beforeMergedReadback = calls.length;
  await restarted.sync();
  assert.deepEqual(calls.slice(beforeMergedReadback), ["poll", "find", "auto-merge-observed"]);
  assert.deepEqual([...rows.entries()], [[mergeKey, { ...intent, merge, mergedBy }]]);
  assert.equal(calls.filter(call => call === "merge").length, 1);
  assert.deepEqual(claim.reviewFix, expectedReviewFix);
});

test("AC-2 外部更新、续修发布待确认和待确认时出现外部头均保留目标 A", async t => {
  const scenarios = [
    { name: "远端直接更新 C", publishing: false, observed: externalHead },
    { name: "发布 B 后暂扣回读", publishing: true, observed: undefined },
    { name: "发布 B 待确认时回读 C", publishing: true, observed: externalHead },
  ];
  for (const { name, publishing, observed } of scenarios) {
    await t.test(`AC-2 ${name}`, async t => {
      const run = formalRepairFixture(t);
      run.start();
      if (publishing) await run.publish();
      else await run.waitForReview(head);
      if (observed) run.controls.pull = { ...run.controls.pull, head: observed };
      const firstRead = run.authorReads.length;
      run.allowChecks();
      await run.poll();
      assert.ok(run.authorReads.slice(firstRead).some(read => read.expected === head && read.observed === observed));
      const stored = run.saved();
      assert.equal(stored.target?.head, head);
      assert.equal(stored.reviewFix?.pendingHead, publishing ? repairHead : undefined);
      assert.equal(stored.reviewFix?.state, publishing ? "publishing" : undefined);
      assert.deepEqual(run.writes, []);
      assert.equal(run.rows.size, 0);
    });
  }
});

test("AC-3 发布响应丢失后由轮询确认正式续修 B 并保存新的独立复核", async t => {
  const run = formalRepairFixture(t);
  run.start();
  await run.publish();
  assert.deepEqual(run.publications, [{ workspace: "/fixture/review-fix", branch: run.claim.target?.branch,
    from: head, head: repairHead, pull: run.claim.pull?.number, base: policy.base }]);
  await run.poll();
  assert.ok(run.reviewAttempts.every(({ requested, receipt }) => requested === head && receipt.key.head === head));
  await run.confirm();
  const stored = run.saved();
  assert.equal(stored.pull?.number, run.claim.pull?.number);
  assert.equal(stored.pull?.head, repairHead);
  assert.equal(stored.target?.branch, run.claim.target?.branch);
  assert.deepEqual(stored.approval, run.claim.approval);
  assert.deepEqual(stored.delivery, run.claim.delivery);
  const originalReview = run.history.findIndex(({ action, row }) => action === "delivery-review-pass" && row.target?.head === head);
  const confirmation = run.history.findIndex(({ action, row }) => action === "review-fix-published" && row.target?.head === repairHead);
  assert.ok(originalReview >= 0 && confirmation > originalReview);
  assert.ok(run.authorReads.some(read => read.expected === head && read.observed === repairHead));
  await run.waitForReview(repairHead);
  assert.ok(run.history.findIndex(({ action, row }) => action === "delivery-review-pass" && row.target?.head === repairHead) > confirmation);
  assert.ok(run.reviewAttempts.some(({ requested, receipt }) => requested === repairHead
    && receipt.key.head === repairHead && receipt.packetId !== run.receipts.review.packetId));
  assert.deepEqual(run.writes, []);
});

test("AC-4 正式确认 B 后只有 B 的两项有效通过复核进入合并资格检查", async t => {
  const cases: Record<string, (run: ReturnType<typeof formalRepairFixture>) => void> = {
    "A 的双项通过回执": run => { run.reviewReplies.set(repairHead, run.receipts.review); },
    "B 仅质量通过": ({ reviewB }) => { delete reviewB.requirements; },
    "B 仅需求通过": ({ reviewB }) => { Reflect.deleteProperty(reviewB, "implementation"); },
    "B 的质量复核阻塞": ({ reviewB }) => {
      assert.ok(reviewB.implementation);
      Object.assign(reviewB.implementation, { status: "block" });
    },
    "B 的需求复核阻塞": ({ reviewB }) => {
      const criterion = reviewB.requirements?.criteria[0];
      assert.ok(criterion);
      Object.assign(criterion, { status: "block" });
    },
    "B 的回执过期": ({ reviewB }) => {
      reviewB.key.verification = { digest: "f".repeat(64), integration: baseHead,
        observedAt: new Date(0).toISOString(), expiresAt: new Date(1).toISOString() };
    },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    await t.test(`AC-4 ${name}`, async t => {
      const run = formalRepairFixture(t);
      arrange(run);
      run.start();
      await run.repair();
      run.allowChecks();
      await waitForDelivery("工作台尝试复核 B", () => run.reviewAttempts.some(attempt => attempt.requested === repairHead));
      await run.poll();
      assert.equal(run.checks.some(request => request.head === repairHead), false);
      assert.deepEqual(run.writes, []);
      assert.equal(run.rows.has(repairMergeKey), false);
    });
  }
  await t.test("AC-4 B 的证据版本失效", async t => {
    const run = formalRepairFixture(t);
    run.start();
    await run.repair();
    await run.waitForReview(repairHead);
    const firstCheck = run.checks.length;
    run.scope.evidenceVersion = "replaced-verification";
    run.allowChecks();
    await run.poll();
    assert.equal(run.checks.slice(firstCheck).some(request => request.head === repairHead), false);
    assert.deepEqual(run.writes, []);
    assert.equal(run.rows.has(repairMergeKey), false);
  });
  await t.test("AC-4 B 的双项有效通过回执", async t => {
    const run = formalRepairFixture(t);
    run.start();
    await run.repair();
    await waitForDelivery("B 进入必需检查", () => run.checks.some(request => request.head === repairHead));
    assert.ok(run.reviewed(repairHead));
    assert.deepEqual(run.checks.find(request => request.head === repairHead), { number: 19, base: policy.base, head: repairHead });
    assert.deepEqual(run.writes, []);
  });
});

test("AC-5 正式续修 B 的合并资格变化时不发出写入", async t => {
  await t.test("AC-5 B 的复核沿用错误的计划版本", async t => {
    const run = formalRepairFixture(t);
    run.reviewB.key.plan.version += 1;
    run.start();
    await run.repair();
    run.allowChecks();
    await waitForDelivery("工作台收到计划版本不匹配的复核", () => run.reviewAttempts.some(attempt => attempt.requested === repairHead));
    await run.poll();
    assert.equal(run.saved().target?.head, repairHead);
    assert.deepEqual(run.writes, []);
    assert.equal(run.rows.has(repairMergeKey), false);
  });
  const cases: Record<string, (run: ReturnType<typeof formalRepairFixture>) => void> = {
    "Issue 修订变化": ({ scope }) => { scope.issueTitle = "Issue 已更新"; },
    "复核比较起点变化": ({ scope }) => { scope.comparisonBase = externalHead; },
    "目标分支变化": ({ controls }) => { controls.pull = { ...controls.pull, baseName: "release" }; },
    "合并账号变化": ({ scope }) => { scope.account = "other-account"; },
    "PR 为草稿": ({ controls }) => { controls.pull = { ...controls.pull, draft: true }; },
    "当前 CI 失败": ({ controls }) => { controls.pull = { ...controls.pull, ci: "FAILURE" }; },
    "当前 CI 等待": ({ controls }) => { controls.pull = { ...controls.pull, ci: "PENDING" }; },
    "必需检查失败": ({ controls }) => { controls.checks = "failed"; },
    "必需检查等待": ({ controls }) => { controls.checks = "pending"; },
    "保护规则未知": ({ controls }) => { controls.checks = "unknown"; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    await t.test(`AC-5 ${name}`, async t => {
      const run = formalRepairFixture(t);
      run.start();
      await run.repair();
      await run.waitForReview(repairHead);
      run.allowChecks();
      arrange(run);
      await run.poll();
      assert.equal(run.saved().target?.head, repairHead);
      assert.deepEqual(run.writes, []);
      assert.equal(run.rows.has(repairMergeKey), false);
    });
  }
  await t.test("AC-5 最终写入前远端头切换为 C", async t => {
    const run = formalRepairFixture(t);
    run.start();
    await run.repair();
    await run.waitForReview(repairHead);
    run.controls.beforeMerge = () => { run.controls.pull = { ...run.controls.pull, head: externalHead }; };
    run.allowChecks();
    await waitForDelivery("合并流程回读到外部头 C",
      () => run.mergeReads.some(({ expected, pull }) => expected === repairHead && pull.head === externalHead));
    await run.poll();
    assert.equal(run.saved().target?.head, repairHead);
    assert.deepEqual(run.writes, []);
    assert.equal(run.rows.get(repairMergeKey)?.submitted, false);
  });
});
