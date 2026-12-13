import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Checkpoint } from "../../../src/audit/contracts.mts";
import { createGitHubDelivery } from "../../../src/connections/github/delivery.mts";
import { issueRevision, type DeliveryTracker, type IssueMergeChecks, type IssuePull } from "../../../src/connections/issue-tracker.mts";
import type { GitHubIssueEvent } from "../../../src/delivery/issue/events.mts";
import type { Claim } from "../../../src/delivery/issue/state.mts";
import type { DeliveryReviewReceipt } from "../../../src/planning/delivery-review.mts";
import { qualityPolicyVersion } from "../../../src/planning/tickets/quality/policy.mts";
import { createIssueAutoMerge, readAutoMergePolicy, type AutoMergeRecord } from "../../../src/workbench/issue/auto-merge.mts";
import { createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";

const repo = "example/project";
const head = "a".repeat(40);
const repairHead = "1".repeat(40);
const baseHead = "b".repeat(40);
const merge = "c".repeat(40);
const policy = { repo, base: "main", account: "merge-user", branchRestricted: true } as const;
const finding = { status: "pass" as const, summary: "verified", evidence: [{ ref: "evidence", quote: "verified" }] };
const mergeKey = `pull:19:${head}`;

function fixture() {
  const issue = { number: 7, state: "OPEN", title: "Deliver feature", body: "Add feature", url: "", assignees: ["author"] };
  const pull: IssuePull = { number: 19, url: "", state: "OPEN", draft: false, head, baseName: "main", ci: "SUCCESS",
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" };
  const quality = { policy: qualityPolicyVersion, flowDigest: "e".repeat(64), batchDigest: "f".repeat(64) };
  const claim: Claim = { ...issue, pull, pulls: [pull], target: { branch: "feat/7-0123456789ab", head }, account: "author",
    claimedBy: "implementer", requestId: "request", syncedAt: 0, phase: "submitted",
    delivery: { baseRevision: baseHead, instructions: "实现功能", dependsOn: [], files: ["src/workbench/demo-server.mts"] },
    approval: { flowId: "flow", planId: "plan", version: 1, quality, issueRevision: issueRevision(issue) } };
  const receipts: { review: DeliveryReviewReceipt; version: string } = {
    review: { packetId: "d".repeat(64), key: { repo, issue: 7, issueRevision: issueRevision(issue), pull: 19, head,
      mergeBase: baseHead, plan: { id: "plan", version: 1, quality } },
    implementation: finding, requirements: { criteria: [{ criterion: "C1", ...finding }] }, status: "pass" },
    version: "test-verification",
  };
  const rows = new Map<string, AutoMergeRecord>();
  const calls: string[] = [];
  const writes: Parameters<NonNullable<DeliveryTracker["delivery"]["merge"]>>[0][] = [];
  const store: Checkpoint<AutoMergeRecord, GitHubIssueEvent> = {
    load: () => [...rows.values()].map(row => structuredClone(row)),
    save(id, row, event) {
      rows.set(id, structuredClone(row));
      if (event) calls.push(event.details.action);
      return true;
    },
  };
  const controls: { pull: IssuePull; checks: IssueMergeChecks; issueState: string; rejectMerge: boolean;
    onReject?: () => void;
    beforeChecks: () => void | Promise<void>; beforeMerge: () => void | Promise<void>; onMerge: () => Promise<void> } = {
    pull: { ...pull }, checks: { baseRevision: baseHead }, issueState: "OPEN", rejectMerge: false,
    beforeChecks() {}, beforeMerge() {}, async onMerge() {
      controls.pull = { ...controls.pull, state: "MERGED", mergeCommit: merge, mergedBy: policy.account };
    },
  };
  const connection: DeliveryTracker = {
    repo, async candidates() { return []; }, async read() { return { ...issue, state: controls.issueState, pulls: [controls.pull] }; },
    async account() { return policy.account; }, async assign() { throw Error("unexpected assignment"); },
    delivery: {
      async checkout() { throw Error("unexpected checkout"); }, async publish() { throw Error("unexpected publication"); },
      async find() { calls.push("find"); return { ...controls.pull }; },
      async reviewChanges(_pull, _signal, expectedBase) {
        assert.equal(expectedBase, baseHead);
        return { mergeBase: baseHead, files: [] };
      },
      async mergeChecks() {
        calls.push("checks");
        await controls.beforeChecks();
        return controls.checks;
      },
      async merge(value, _signal, beforeWrite) {
        assert.deepEqual(value, { number: pull.number, head: controls.pull.head, base: policy.base, baseRevision: baseHead });
        await controls.beforeMerge();
        await beforeWrite();
        assert.equal(rows.get(`pull:${pull.number}:${value.head}`)?.submitted, true);
        calls.push("merge");
        writes.push({ ...value });
        if (controls.rejectMerge) {
          controls.onReject?.();
          return null;
        }
        await controls.onMerge();
        return merge;
      },
    },
  };
  const claims = new Map([[claim.number, claim]]);
  const signal = new AbortController().signal;
  let persisted: { review: DeliveryReviewReceipt; version: string } | undefined;
  function start() {
    const currentReview = () => {
      if (!persisted || persisted.version !== receipts.version) return;
      const verification = persisted.review.key.verification;
      if (!verification || Date.parse(verification.expiresAt) > Date.now()) return persisted.review;
    };
    const automation = createIssueAutoMerge({ policy, connection, store }, repo, claims,
      currentReview, signal, () => true);
    return {
      sync: automation.afterSync(async () => { calls.push("poll"); }),
      recordReview: () => { persisted = structuredClone(receipts); },
    };
  }
  return { start, calls, controls, receipts, rows, claim, claims, connection, store, writes };
}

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

const externalHead = "2".repeat(40);
const repairMergeKey = `pull:19:${repairHead}`;
const repairWrite = { number: 19, head: repairHead, base: policy.base, baseRevision: baseHead };

type PrepareDelivery = NonNullable<Parameters<typeof createIssueDispatch>[6]>["prepare"];
type PreparedDelivery = Awaited<ReturnType<PrepareDelivery>>;

async function waitForDelivery(description: string, observed: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!observed() && Date.now() < deadline) await delay(10);
  assert.ok(observed(), description);
}

function formalRepairFixture(t: TestContext) {
  const input = fixture();
  const { claim, connection, controls, receipts, store } = input;
  const { target, pull, delivery } = claim;
  assert.ok(target && pull && delivery && claim.approval);
  const branch = target.branch;
  const pullNumber = pull.number;
  const files = [...delivery.files];
  const fix = { issue: claim.number, pull: pullNumber, head, base: policy.base, files, instructions: "按原授权续修" };
  const fixes: (typeof fix)[] = [];
  const history: { action: string; row: Claim }[] = [];
  const authorReads: { expected: string | undefined; observed: string | undefined }[] = [];
  const mergeReads: { expected: string | undefined; pull: IssuePull }[] = [];
  const checks: Parameters<NonNullable<DeliveryTracker["delivery"]["mergeChecks"]>>[0][] = [];
  const publications: Parameters<NonNullable<DeliveryTracker["delivery"]["updatePublished"]>>[0][] = [];
  const reviewAttempts: { requested: string; receipt: DeliveryReviewReceipt }[] = [];
  const reviewB = structuredClone(receipts.review);
  reviewB.key.head = repairHead;
  reviewB.packetId = "3".repeat(64);
  const reviewReplies = new Map([[head, receipts.review], [repairHead, reviewB]]);
  const scope: { issueTitle: string; account: string; comparisonBase: string; evidenceVersion: string } = {
    issueTitle: claim.title, account: policy.account, comparisonBase: baseHead, evidenceVersion: receipts.version,
  };
  let saved = structuredClone(claim);
  const claims = new Map([[claim.number, saved]]);
  let showPublished = false;
  let stopWorkbench: (() => unknown) | undefined;
  controls.checks = "pending";

  const author: DeliveryTracker = {
    ...connection,
    account: async () => claim.account,
    async read(number) { return { ...await connection.read(number), title: scope.issueTitle }; },
    delivery: {
      ...connection.delivery,
      async checkoutPublished() { assert.fail("本用例的准备回调负责模拟检出"); },
      async find(actualBranch, expected, number) {
        assert.equal(actualBranch, branch);
        assert.equal(number, pullNumber);
        const observed = controls.pull.head === repairHead && !showPublished ? undefined : { ...controls.pull };
        authorReads.push({ expected, observed: observed?.head });
        return observed;
      },
      async updatePublished(publication) {
        publications.push({ ...publication });
        controls.pull = { ...controls.pull, head: publication.head };
        throw Error("GitHub 已接收续修，但发布响应丢失");
      },
    },
  };
  const prepare: PrepareDelivery = async request => {
    assert.equal(request.publisher, author.delivery);
    assert.deepEqual(request.reviewTarget, { ...target, base: policy.base });
    assert.equal(request.spec.baseRevision, delivery.baseRevision);
    assert.deepEqual(request.spec.files, files);
    assert.match(request.spec.instructions, /按原授权续修/);
    const prepared: Pick<PreparedDelivery, "workspace" | "head" | "base"> = { workspace: "/fixture/review-fix", head: repairHead, base: policy.base };
    return prepared as PreparedDelivery;
  };
  const readChecks = connection.delivery.mergeChecks;
  assert.ok(readChecks);
  const merger: DeliveryTracker = {
    ...connection,
    account: async () => scope.account,
    read: author.read,
    delivery: {
      ...connection.delivery,
      async find(actualBranch, expected, number) {
        const observed = await connection.delivery.find(actualBranch, expected, number);
        if (observed) mergeReads.push({ expected, pull: observed });
        return observed;
      },
      async mergeChecks(request, signal) {
        checks.push({ ...request });
        return readChecks(request, signal);
      },
      async reviewChanges(_pull, _signal, expectedBase) {
        assert.equal(expectedBase, baseHead);
        return { mergeBase: scope.comparisonBase, files: [] };
      },
    },
  };
  const automation = { policy, connection: merger, store };

  async function stop() {
    const close = stopWorkbench;
    stopWorkbench = undefined;
    await close?.();
  }
  t.after(stop);

  function start(automatic = true) {
    assert.equal(stopWorkbench, undefined);
    const dispatch = createIssueDispatch(author, {
      load: () => [structuredClone(saved)],
      save(_id, row, event) {
        saved = structuredClone(row);
        claims.set(row.number, saved);
        if (event) history.push({ action: event.details.action, row: saved });
        return true;
      },
    }, async () => assert.fail("已提交工单不应重新认领"), () => true, 1, new Map(), {
      specs: new Map(), pollMs: 10, conversation: true, requireQuality: true, reviewFixes: fixes, prepare,
      async review(reviewedClaim) {
        const requested = reviewedClaim.pull?.head;
        assert.ok(requested && reviewedClaim.pull?.number === pullNumber, `送审 PR 应为 #${pullNumber} 且包含头提交`);
        const reply = reviewReplies.get(requested);
        assert.ok(reply, `缺少 ${requested} 的复核回执`);
        const receipt = structuredClone(reply);
        reviewAttempts.push({ requested, receipt });
        return receipt;
      },
      reviewScopeCurrent: () => scope.evidenceVersion === receipts.version,
    }, false, undefined, undefined, automatic ? automation : undefined);
    stopWorkbench = () => dispatch.close();
  }

  function reviewed(reviewHead: string) {
    return history.some(({ action, row }) => action === "delivery-review-pass" && row.pull?.head === reviewHead);
  }
  function waitForReview(reviewHead: string) {
    return waitForDelivery(`工作台保存 ${reviewHead} 的通过回执`, () => reviewed(reviewHead));
  }
  async function poll() {
    const before = authorReads.length;
    await waitForDelivery("后续交付轮询回读 PR", () => authorReads.length >= before + 2);
  }
  async function publish() {
    await waitForReview(head);
    fixes.push(fix);
    await waitForDelivery("正式续修调用发布接口", () => publications.length === 1);
    assert.equal(saved.reviewFix?.state, "publishing");
    assert.equal(saved.reviewFix?.pendingHead, repairHead);
    assert.equal(saved.target?.head, head);
  }
  async function confirm() {
    showPublished = true;
    await waitForDelivery("交付轮询确认正式续修头 B", () => saved.reviewFix?.state === "complete");
    assert.equal(saved.target?.head, repairHead);
  }
  async function repair() {
    await publish();
    await confirm();
  }
  function allowChecks() { controls.checks = { baseRevision: baseHead }; }

  return { ...input, start, stop, publish, confirm, repair, poll, waitForReview, reviewed, allowChecks,
    saved: () => structuredClone(saved), claims, automation, history, authorReads, mergeReads, checks, publications,
    reviewAttempts, reviewReplies, reviewB, scope };
}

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

test("AC-6 续修头首次预留前两轮资格检查重叠也只写入一次", async t => {
  const run = formalRepairFixture(t);
  run.start(false);
  await run.repair();
  await run.waitForReview(repairHead);
  const controller = new AbortController();
  const automation = createIssueAutoMerge(run.automation, repo, run.claims, () => run.reviewB, controller.signal, () => true);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  run.controls.beforeChecks = () => paused;
  run.allowChecks();
  let polls = 0;
  const sync = automation.afterSync(async () => { polls += 1; });
  const first = sync();
  await waitForDelivery("首次资格检查开始", () => run.checks.length === 1);
  const second = sync();
  try {
    await waitForDelivery("另一轮轮询开始", () => polls === 2);
    assert.equal(run.rows.size, 0);
    assert.deepEqual(run.writes, []);
  } finally { release(); }
  await Promise.all([first, second]);
  assert.deepEqual(run.writes, [repairWrite]);
  assert.equal(run.rows.get(repairMergeKey)?.merge, merge);
});

test("AC-6 正式续修 B 就绪后保存合并意图、请求回执和实际操作者", async t => {
  const run = formalRepairFixture(t);
  run.start();
  await run.repair();
  await run.waitForReview(repairHead);
  run.allowChecks();
  await waitForDelivery("成功回执及合并提交已保存", () => run.rows.get(repairMergeKey)?.merge === merge);
  await run.poll();
  assert.deepEqual(run.writes, [repairWrite]);
  assert.deepEqual([...run.rows.keys()], [repairMergeKey]);
  assert.deepEqual(run.calls.filter(action => action === "merge" || action.startsWith("auto-merge-")),
    ["auto-merge-reserved", "auto-merge-submitting", "merge", "auto-merge-acknowledged", "auto-merge-confirmed"]);
  assert.equal(run.rows.get(repairMergeKey)?.requestMerge, merge);
  assert.equal(run.rows.get(repairMergeKey)?.mergedBy, policy.account);
});

async function verifyLostRepairMergeResponse(t: TestContext, mergedBy: string) {
  const run = formalRepairFixture(t);
  run.start(false);
  await run.repair();
  await run.waitForReview(repairHead);
  const reviewed = run.reviewAttempts.find(attempt => attempt.requested === repairHead)?.receipt;
  assert.ok(reviewed);
  const controller = new AbortController();
  let release!: () => void;
  const response = new Promise<void>(resolve => { release = resolve; });
  run.controls.onMerge = async () => {
    await response;
    throw Error("GitHub 已受理合并，但响应丢失");
  };
  let syncs = 0;
  const automation = createIssueAutoMerge(run.automation, repo, run.claims, () => reviewed, controller.signal, () => true);
  const sync = automation.afterSync(async () => { await run.poll(); syncs += 1; });
  run.allowChecks();
  const first = sync();
  let overlapping: Promise<void> | undefined;
  try {
    await waitForDelivery("已向 GitHub 发出 B 的合并请求", () => run.writes.length === 1);
    overlapping = sync();
    await waitForDelivery("第二轮同步已回读 PR，原请求仍在等待响应", () => syncs === 2);
    assert.deepEqual(run.writes, [repairWrite]);
    assert.equal(run.rows.get(repairMergeKey)?.submitted, true);
  } finally {
    release();
    await Promise.all([first, overlapping]).finally(() => controller.abort());
  }
  assert.deepEqual(run.calls.filter(action => action === "merge" || action.startsWith("auto-merge-")),
    ["auto-merge-reserved", "auto-merge-submitting", "merge"]);
  await run.stop();
  const beforeRestart = run.mergeReads.length;
  run.start();
  await waitForDelivery("重建工作台后仍回读到开放的 B", () => run.mergeReads.slice(beforeRestart)
    .some(read => read.expected === repairHead && read.pull.head === repairHead && read.pull.state === "OPEN"));
  assert.deepEqual(run.writes, [repairWrite]);
  assert.equal(run.rows.get(repairMergeKey)?.merge, undefined);
  run.controls.pull = { ...run.controls.pull, state: "MERGED", mergeCommit: merge, mergedBy };
  await waitForDelivery("重建工作台后回读到实际合并结果", () => run.rows.get(repairMergeKey)?.merge === merge);
  await run.poll();
  assert.equal(run.rows.get(repairMergeKey)?.mergedBy, mergedBy);
  assert.ok(run.calls.includes("auto-merge-observed"));
  assert.equal(run.calls.includes("auto-merge-confirmed"), false);
  assert.deepEqual([...run.rows.keys()], [repairMergeKey]);
  assert.deepEqual(run.writes, [repairWrite]);
}

test("AC-6 B 的合并响应丢失后，重叠轮询与重启通过回读恢复原请求", t => verifyLostRepairMergeResponse(t, policy.account));
test("AC-6 B 的合并响应丢失后，回读另一维护者完成合并的结果", t => verifyLostRepairMergeResponse(t, "human-maintainer"));

test("AC-6 GitHub 明确拒绝 B 后，工作台重新核验并提交同一续修头", async t => {
  const run = formalRepairFixture(t);
  run.start();
  await run.repair();
  await run.waitForReview(repairHead);
  run.controls.rejectMerge = true;
  run.controls.onReject = () => { run.controls.checks = "pending"; };
  run.allowChecks();
  await waitForDelivery("明确拒绝后意图恢复为待提交", () => run.writes.length === 1
    && run.rows.get(repairMergeKey)?.submitted === false);
  await run.poll();
  assert.equal(run.writes.length, 1);
  const checksBeforeRetry = run.checks.length;
  const callsBeforeRetry = run.calls.length;
  run.controls.rejectMerge = false;
  run.allowChecks();
  await waitForDelivery("重新核验后保存合并提交", () => run.rows.get(repairMergeKey)?.merge === merge);
  assert.equal(run.checks[checksBeforeRetry]?.head, repairHead);
  const retryCalls = run.calls.slice(callsBeforeRetry);
  const checkIndex = retryCalls.indexOf("checks");
  assert.ok(checkIndex >= 0 && checkIndex < retryCalls.indexOf("merge"));
  assert.deepEqual(run.writes, [repairWrite, repairWrite]);
  assert.deepEqual([...run.rows.keys()], [repairMergeKey]);
});

test("AC-1 正常 GitHub 交付轮询复用已保存的双项评审，无人工操作完成合并", async t => {
  const { claim, receipts, connection, store, rows, calls } = fixture();
  let saved = claim;
  const dispatch = createIssueDispatch(connection, {
    load: () => [saved],
    save(_id, row, event) {
      saved = row;
      if (event) calls.push(event.details.action);
      return true;
    },
  }, async () => assert.fail("已交付工单不应重新开发"), () => true, 1, new Map(), {
    specs: new Map(), pollMs: 10, conversation: true, requireQuality: true,
    prepare: async () => assert.fail("已交付工单不应重新开发"),
    review: async () => receipts.review,
    reviewScopeCurrent: () => true,
  }, false, undefined, undefined, { policy, connection, store });
  t.after(() => dispatch.close());
  const deadline = Date.now() + 3000;
  while (rows.get(mergeKey)?.merge !== merge && Date.now() < deadline) await delay(10);
  assert.equal(rows.get(mergeKey)?.merge, merge);
  assert.ok(calls.includes("delivery-review-pass"));
  assert.ok(calls.indexOf("delivery-review-pass") < calls.indexOf("auto-merge-reserved"));
  assert.equal(calls.filter(call => call === "merge").length, 1);
});

test("AC1 后台同步保留意图、合并一次并回读合并提交", async () => {
  const { start, calls, rows } = fixture();
  const workbench = start();
  await workbench.recordReview();
  await workbench.sync();
  await workbench.sync();
  assert.deepEqual(calls, ["poll", "find", "checks", "find", "auto-merge-reserved", "auto-merge-submitting",
    "merge", "auto-merge-acknowledged", "find", "auto-merge-confirmed", "poll"]);
  const result = rows.get(mergeKey);
  assert.equal(result?.kind === "intent" && result.merge, merge);
});

test("AC2 必需检查失败或待检、头提交变化、单项评审、过期回执、草稿和未知规则均不写入 GitHub", async t => {
  const cases: Record<string, (input: ReturnType<typeof fixture>) => void> = {
    "检查失败": ({ controls }) => { controls.checks = "failed"; },
    "检查待检": ({ controls }) => { controls.checks = "pending"; },
    "头提交变化": ({ controls }) => { controls.pull.head = "e".repeat(40); },
    "目标分支变化": ({ controls }) => { controls.pull.baseName = "release"; },
    "单项评审": ({ receipts }) => { delete receipts.review.requirements; },
    "外部证据版本变化": ({ receipts }) => { receipts.version = "new-version"; },
    "过期回执": ({ receipts }) => {
      const expired = new Date(0).toISOString();
      receipts.review.key.verification = { digest: "f".repeat(64), integration: baseHead, observedAt: expired, expiresAt: expired };
    },
    "草稿": ({ controls }) => { controls.pull.draft = true; },
    "未知规则": ({ controls }) => { controls.checks = "unknown"; },
    "未受保护": ({ controls }) => { controls.checks = "unprotected"; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    await t.test(name, async () => {
      const input = fixture();
      const workbench = input.start();
      if (name === "外部证据版本变化") {
        await workbench.recordReview();
        arrange(input);
      } else {
        arrange(input);
        await workbench.recordReview();
      }
      await workbench.sync();
      assert.equal(input.calls.includes("merge"), false);
      assert.equal(input.rows.has(mergeKey), false);
    });
  }
});

test("AC3 重叠轮询、合并响应丢失和重启均通过回读确认原意图", async () => {
  const { start, calls, controls, rows } = fixture();
  let entered!: () => void;
  let release!: () => void;
  const submitted = new Promise<void>(resolve => { entered = resolve; });
  const lostResponse = new Promise<void>(resolve => { release = resolve; });
  controls.onMerge = async () => {
    entered();
    await lostResponse;
    throw Error("lost response");
  };
  const workbench = start();
  await workbench.recordReview();
  const first = workbench.sync();
  await submitted;
  const overlapping = workbench.sync();
  release();
  await Promise.all([first, overlapping]);
  assert.equal(calls.filter(call => call === "merge").length, 1);
  assert.equal(calls.at(-1), "find");
  const restarted = start();
  const beforeRestart = calls.length;
  await restarted.sync();
  assert.deepEqual(calls.slice(beforeRestart), ["poll", "find"]);
  controls.pull = { ...controls.pull, state: "MERGED", mergeCommit: merge, mergedBy: "human-maintainer" };
  await restarted.sync();
  assert.deepEqual(calls.slice(-3), ["poll", "find", "auto-merge-observed"]);
  assert.equal(calls.filter(call => call === "merge").length, 1);
  const result = rows.get(mergeKey);
  assert.equal(result?.kind === "intent" && result.merge, merge);
  assert.equal(result?.mergedBy, "human-maintainer");
});

test("AC-3 重启重新核对已保留但尚未发出的合并", async () => {
  const { start, calls, rows, receipts, claim } = fixture();
  const pull = claim.pull;
  const target = claim.target;
  const approval = claim.approval;
  assert.ok(pull?.head && target && approval);
  rows.set(mergeKey, { kind: "intent", issue: claim.number, pull: pull.number, branch: target.branch,
    base: policy.base, head: pull.head, account: policy.account, packetId: receipts.review.packetId, flowId: approval.flowId,
    submitted: false });
  const restarted = start();
  restarted.recordReview();
  await restarted.sync();
  assert.equal(calls.filter(call => call === "merge").length, 1);
  assert.equal(rows.get(mergeKey)?.merge, merge);
});

test("AC-2 最后读取 PR 期间复核失效时保留意图，未跨过提交边界", async () => {
  const { start, calls, rows, receipts, controls } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.beforeMerge = () => { receipts.version = "revoked"; };
  await workbench.sync();
  assert.equal(rows.get(mergeKey)?.submitted, false);
  assert.equal(calls.includes("merge"), false);
  const restarted = start();
  controls.beforeMerge = () => {};
  restarted.recordReview();
  await restarted.sync();
  assert.equal(rows.get(mergeKey)?.merge, merge);
});

test("AC-3 PR 切到新头再切回旧头时，原提交意图仍在并继续只回读", async () => {
  const { start, calls, rows, receipts, controls, claim } = fixture();
  const workbench = start();
  const pull = claim.pull;
  const target = claim.target;
  function useHead(next: string) {
    assert.ok(pull && target);
    pull.head = next;
    target.head = next;
    controls.pull.head = next;
    receipts.review.key.head = next;
    workbench.recordReview();
  }
  controls.onMerge = async () => { throw Error("结果丢失"); };
  useHead(head);
  await workbench.sync();
  const next = "1".repeat(40);
  controls.beforeMerge = () => { throw Error("新头请求未发出"); };
  useHead(next);
  await workbench.sync();
  assert.equal(rows.get(`pull:19:${next}`)?.submitted, false);
  assert.equal(rows.get(mergeKey)?.submitted, true);
  controls.beforeMerge = () => {};
  useHead(head);
  await workbench.sync();
  assert.equal(calls.filter(call => call === "merge").length, 1);
});

test("AC-2 发出合并前工单已关闭则不写入", async () => {
  const { start, calls, controls, rows } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.beforeMerge = () => { controls.issueState = "CLOSED"; };
  await workbench.sync();
  assert.equal(calls.includes("merge"), false);
  assert.equal(rows.get(mergeKey)?.submitted, false);
});

test("AC-2 最后一次读到同一头的 PR 转为草稿时不提交合并", async () => {
  const { start, calls, controls, rows } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.beforeMerge = () => { controls.pull.draft = true; };
  await workbench.sync();
  assert.equal(calls.includes("merge"), false);
  assert.equal(rows.get(mergeKey)?.submitted, false);
});

test("AC-3 GitHub 明确返回未合并时，下次可以重新核对并提交", async () => {
  const { start, calls, controls, rows } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.rejectMerge = true;
  await workbench.sync();
  assert.equal(rows.get(mergeKey)?.submitted, false);
  controls.rejectMerge = false;
  await workbench.sync();
  assert.equal(calls.filter(call => call === "merge").length, 2);
  assert.equal(rows.get(mergeKey)?.merge, merge);
});

test("AC1 AC2 GitHub 读取受保护分支及指定应用的必需检查，用审核 SHA 创建 merge commit", async () => {
  const calls: string[][] = [];
  const ruleCalls: string[][] = [];
  const data = { protected: true, app: 44, head, baseRevision: baseHead, conclusion: "success", missingRules: false,
    base: "main", strict: true, linear: false, rules: [[]] as object[][], failure: undefined as Error | undefined };
  const adapter = createGitHubDelivery(repo, async args => {
    calls.push(args);
    const [endpoint] = args;
    if (endpoint === "--method") {
      if (data.failure) throw data.failure;
      return JSON.stringify({ merged: true, sha: merge });
    }
    if (endpoint?.endsWith("/branches/main")) return JSON.stringify({ name: "main", protected: data.protected, commit: { sha: baseHead } });
    if (endpoint?.includes(`/commits/${head}/statuses`)) return "[[]]";
    if (endpoint?.includes(`/commits/${head}/check-runs`)) return JSON.stringify([{ check_runs: [{ name: "build",
      head_sha: data.head, app: { id: data.app }, status: "completed", conclusion: data.conclusion }] }]);
    if (endpoint?.endsWith("/pulls/19")) return JSON.stringify({ number: 19, state: "open", draft: false, merged: false,
      mergeable: true, mergeable_state: "clean", head: { sha: head, repo: { full_name: repo } },
      base: { ref: data.base, sha: data.baseRevision, repo: { full_name: repo } } });
    throw Error("unexpected GitHub API call");
  }, async () => ({}), { async rulesApi(args) {
    ruleCalls.push(args);
    const [endpoint] = args;
    if (endpoint?.endsWith("/protection")) return JSON.stringify({ url: "https://api.github.com/protection",
      allow_force_pushes: { enabled: false }, required_linear_history: { enabled: data.linear },
      required_status_checks: { strict: data.strict, contexts: ["build"], checks: [{ context: "build", app_id: 44 }] } });
    assert.match(endpoint ?? "", /\/rules\/branches\//);
    if (data.missingRules) throw Error("rules unavailable");
    return JSON.stringify(data.rules);
  } });
  const signal = new AbortController().signal;
  const target = { number: 19, base: "main", head };
  assert.ok(adapter.mergeChecks);
  assert.ok(adapter.merge);
  assert.deepEqual(await adapter.mergeChecks(target, signal), { baseRevision: baseHead });
  assert.deepEqual(ruleCalls, [
    [`repos/${repo}/branches/main/protection`],
    [`repos/${repo}/rules/branches/main?per_page=100`, "--paginate", "--slurp"],
  ]);
  data.strict = false;
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.strict = true;
  data.app = 45;
  assert.equal(await adapter.mergeChecks(target, signal), "pending");
  data.app = 44;
  data.conclusion = "failure";
  assert.equal(await adapter.mergeChecks(target, signal), "failed");
  data.conclusion = "success";
  data.baseRevision = merge;
  assert.equal(await adapter.mergeChecks(target, signal), "changed");
  data.baseRevision = baseHead;
  data.linear = true;
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.linear = false;
  data.rules = [[{ type: "required_linear_history" }]];
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.rules = [[{ type: "pull_request", parameters: { allowed_merge_methods: ["squash"] } }]];
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.rules = [[], [{ type: "merge_queue" }]];
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.missingRules = true;
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.protected = false;
  assert.equal(await adapter.mergeChecks(target, signal), "unprotected");
  data.base = "release";
  const approved = { ...target, baseRevision: baseHead };
  await assert.rejects(adapter.merge(approved, signal, () => assert.fail("目标变化后不能提交")), /目标已变化/);
  assert.equal(calls.some(args => args[0] === "--method"), false);
  data.base = "main";
  data.baseRevision = merge;
  await assert.rejects(adapter.merge(approved, signal, () => assert.fail("目标提交变化后不能提交")), /目标已变化/);
  data.baseRevision = baseHead;
  assert.equal(await adapter.merge(approved, signal, () => {}), merge);
  assert.deepEqual(calls.at(-1), ["--method", "PUT", `repos/${repo}/pulls/19/merge`, "-f", "merge_method=merge", "-f", `sha=${head}`]);
  data.failure = Object.assign(Error("拒绝合并"), { code: 1, stderr: "gh: Pull Request is not mergeable (HTTP 405)\n" });
  assert.equal(await adapter.merge(approved, signal, () => {}), null);
  data.failure = Error("请求超时");
  await assert.rejects(adapter.merge(approved, signal, () => {}), /超时/);
});

test("自动合并配置默认关闭并要求完整部署范围", () => {
  assert.equal(readAutoMergePolicy(undefined), undefined);
  assert.deepEqual(readAutoMergePolicy(JSON.stringify(policy)), policy);
  assert.deepEqual(readAutoMergePolicy(JSON.stringify({ ...policy, rulesAccount: "rule-reader" })),
    { ...policy, rulesAccount: "rule-reader" });
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ ...policy, rulesAccount: "--invalid" })));
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ repo, base: "main" })));
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ ...policy, branchRestricted: false })));
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ ...policy, base: "main..old" })));
});
