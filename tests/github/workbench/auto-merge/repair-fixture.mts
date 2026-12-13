import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DeliveryTracker, IssuePull } from "../../../../src/connections/issue-tracker.mts";
import type { Claim } from "../../../../src/delivery/issue/state.mts";
import type { DeliveryReviewReceipt } from "../../../../src/planning/delivery-review.mts";
import { createIssueDispatch } from "../../../../src/workbench/issue/dispatch.mts";
import { head, repairHead, baseHead, policy, fixture } from "./fixtures.mts";

export const externalHead = "2".repeat(40);
export const repairMergeKey = `pull:19:${repairHead}`;
export const repairWrite = { number: 19, head: repairHead, base: policy.base, baseRevision: baseHead };

type PrepareDelivery = NonNullable<Parameters<typeof createIssueDispatch>[6]>["prepare"];
type PreparedDelivery = Awaited<ReturnType<PrepareDelivery>>;

export async function waitForDelivery(description: string, observed: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!observed() && Date.now() < deadline) await delay(10);
  assert.ok(observed(), description);
}

export function formalRepairFixture(t: TestContext) {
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
