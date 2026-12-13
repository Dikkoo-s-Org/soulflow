import assert from "node:assert/strict";
import test from "node:test";
import { deliveryReviewEligibility, type DeliveryReviewReceipt } from "../../../src/planning/delivery-review.mts";
import {
  packet, code, requirements, runReviews, expectedReceipt, eligibilityTarget, freezeEligibilityInput, editReply, recordReviews,
} from "./fixtures.mts";

test("AC-1 当前提交的双侧完整通过回执具备资格", async () => {
  const receipt = await runReviews(code(), requirements());
  assert.deepEqual(receipt, expectedReceipt("pass", code(), requirements()));
  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receipt), { eligible: true, reasons: [] });
});

test("AC-2 提交更新后旧回执失效，当前回执补齐后恢复资格", async () => {
  const forTarget = (target: typeof eligibilityTarget) => runReviews(code(), requirements(), {
    ...packet, key: { ...packet.key, ...target },
  });
  const receiptA = await forTarget(eligibilityTarget);
  const history = [receiptA];
  const originalHistory = structuredClone(history);
  const targetB = { ...eligibilityTarget, head: "e".repeat(40) };
  const otherRepo = { ...eligibilityTarget, repo: "other/souflow" };
  const otherPull = { ...eligibilityTarget, pull: eligibilityTarget.pull + 1 };

  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receiptA), { eligible: true, reasons: [] });
  assert.deepEqual(deliveryReviewEligibility(targetB, receiptA), { eligible: false, reasons: [{ code: "head-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, await forTarget(otherRepo)),
    { eligible: false, reasons: [{ code: "repo-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, await forTarget(otherPull)),
    { eligible: false, reasons: [{ code: "pull-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility({ ...targetB, repo: otherRepo.repo, pull: otherPull.pull }, receiptA),
    { eligible: false, reasons: [{ code: "repo-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility({ ...targetB, pull: otherPull.pull }, receiptA),
    { eligible: false, reasons: [{ code: "pull-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility(targetB, await forTarget(targetB)), { eligible: true, reasons: [] });
  assert.deepEqual(history, originalHistory);
});

test("AC-3 无回执、分项缺席与空需求数组分别报告缺证", async () => {
  const implementation = code();
  const product = requirements();
  const emptyRequirements: DeliveryReviewReceipt = {
    ...expectedReceipt("incomplete", implementation), requirements: { criteria: [] },
  };
  const missingImplementation = { code: "missing-implementation" };
  const missingRequirements = { code: "missing-requirements" };
  const cases = [
    [undefined, [{ code: "missing-receipt" }]],
    [expectedReceipt("incomplete", undefined, product), [missingImplementation]],
    [expectedReceipt("incomplete", implementation), [missingRequirements]],
    [expectedReceipt("incomplete"), [missingImplementation, missingRequirements]],
    [emptyRequirements, [missingRequirements]],
    [await runReviews(implementation.replace("return deny()", "return allow()"), product), [missingImplementation]],
    [await runReviews(implementation, requirements("pass", true)), [missingRequirements]],
    [await runReviews(editReply(implementation, [], item => { item.extra = true; }), product), [missingImplementation]],
    [await runReviews(implementation, editReply(product, ["criteria", 0], item => { item.extra = true; })), [missingRequirements]],
  ] as const;
  for (const [receipt, reasons] of cases) {
    assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receipt), { eligible: false, reasons });
  }
});

test("AC-4 全部拦截按回执顺序保留，缺证和状态矛盾依次追加", () => {
  const implementation = code();
  const product = requirements();
  const blockedCode = code("block");
  const blockedProduct = requirements("block");
  const { criteria }: NonNullable<DeliveryReviewReceipt["requirements"]> = JSON.parse(blockedProduct);
  const allBlocked = JSON.stringify({ criteria: criteria.reverse().map(row => ({ ...row, status: "block" })) });
  const implementationBlocked = { code: "implementation-blocked" };
  const requirementBlocked = { code: "requirement-blocked", criterion: "AC-2" };
  const missingImplementation = { code: "missing-implementation" };
  const missingRequirements = { code: "missing-requirements" };
  const inconsistent = { code: "inconsistent-status" };
  const cases = [
    [expectedReceipt("block", blockedCode, product), [implementationBlocked]],
    [expectedReceipt("block", implementation, blockedProduct), [requirementBlocked]],
    [expectedReceipt("block", blockedCode, blockedProduct), [implementationBlocked, requirementBlocked]],
    [expectedReceipt("block", blockedCode, allBlocked), [implementationBlocked,
      { ...requirementBlocked, criterion: "AC-3" }, requirementBlocked, { ...requirementBlocked, criterion: "AC-1" }]],
    [expectedReceipt("block", blockedCode), [implementationBlocked, missingRequirements]],
    [expectedReceipt("block", undefined, blockedProduct), [requirementBlocked, missingImplementation]],
    [expectedReceipt("pass", blockedCode, blockedProduct), [implementationBlocked, requirementBlocked, inconsistent]],
    [expectedReceipt("pass", undefined, product), [missingImplementation, inconsistent]],
    [expectedReceipt("incomplete", blockedCode), [implementationBlocked, missingRequirements, inconsistent]],
    [expectedReceipt("block", implementation), [missingRequirements, inconsistent]],
    [expectedReceipt("incomplete", implementation, product), [inconsistent]],
    [expectedReceipt("block", implementation, product), [inconsistent]],
  ] as const;
  for (const [receipt, reasons] of cases) {
    assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receipt), { eligible: false, reasons });
  }
});

test("AC-5 重复查询冻结输入得到相同结果，且不修改历史或启动复核", async () => {
  const targetB = { ...eligibilityTarget, head: "e".repeat(40) };
  const a = recordReviews(code(), requirements());
  const b = recordReviews(code(), requirements(), undefined, { ...packet, key: { ...packet.key, head: targetB.head } });
  const inputs = freezeEligibilityInput(structuredClone({
    targetA: eligibilityTarget, targetB,
    history: [await a.receipt, await b.receipt, expectedReceipt("block", code("block"), requirements("block")),
      expectedReceipt("incomplete", code())] as const,
  }));
  const original = structuredClone(inputs);
  const callsBefore = [a.calls.length, b.calls.length];
  assert.deepEqual(callsBefore, [2, 2]);
  const query = () => [deliveryReviewEligibility(inputs.targetA),
    deliveryReviewEligibility(inputs.targetA, inputs.history[0]), deliveryReviewEligibility(inputs.targetB, inputs.history[0]),
    deliveryReviewEligibility(inputs.targetB, inputs.history[1]), deliveryReviewEligibility(inputs.targetA, inputs.history[2]),
    deliveryReviewEligibility(inputs.targetA, inputs.history[3])];
  const first = query();
  const second = query();
  assert.deepEqual(second, first);
  for (const [index, result] of second.entries()) assert.notEqual(result.reasons, first[index]?.reasons);
  assert.deepEqual(inputs, original);
  assert.deepEqual([a.calls.length, b.calls.length], callsBefore);
});
