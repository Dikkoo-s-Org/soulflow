import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { deliveryReviewEligibility, type DeliveryReviewReceipt, projectExperienceDraft } from "../../../src/planning/delivery-review.mts";
import {
  packet, code, requirements, runReviews, expectedReceipt, eligibilityTarget, freezeEligibilityInput, editReply, recordReviews, selectRows,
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

const experienceTarget = { ...eligibilityTarget, issue: packet.key.issue };
const experienceNow = Date.parse("2026-12-03T12:34:56.789Z");

test("[AC-1] [Issue #491] 合格回执生成独立的待审草稿，保留交付来源和历史", async () => {
  const withoutProof = structuredClone(packet);
  delete withoutProof.key.verification;
  // 夹具模拟两侧复核答复，回执由实际复核流程生成。
  const recorded = recordReviews(code(), requirements());
  const history = freezeEligibilityInput([
    await runReviews(code(), requirements(), withoutProof),
    await runReviews(code(), requirements(), packet),
    await recorded.receipt,
  ] as const);
  const target = freezeEligibilityInput({ ...experienceTarget });
  const original = structuredClone({ target, history });
  const callsBefore = recorded.calls.length;
  assert.equal(callsBefore, 2);
  const cases = [
    [history[0], undefined],
    [history[1], Date.parse("2026-12-01T00:00:00Z")],
    [history[2], experienceNow],
  ] as const;

  for (const [receipt, now] of cases) {
    const expected = {
      status: "pending", ...target, packetId: receipt.packetId, summary: "实现覆盖关键路径",
      criteria: [
        { criterion: "AC-1", summary: "重新连接后上线" },
        { criterion: "AC-2", summary: "撤销后拒绝连接" },
        { criterion: "AC-3", summary: "设备详情有名称" },
      ],
    };
    const eligibility = deliveryReviewEligibility(target, receipt);
    assert.deepEqual(eligibility, { eligible: true, reasons: [] });
    const draft = () => now === undefined ? projectExperienceDraft(target, receipt) : projectExperienceDraft(target, receipt, now);
    const first = draft();
    const second = draft();
    assert.ok(first);
    assert.ok(second);
    assert.deepEqual(first, expected);
    assert.deepEqual(second, expected);
    assert.notEqual(first, second);
    assert.notEqual(first.criteria, second.criteria);
    assert.notEqual(first.criteria, receipt.requirements?.criteria);
    for (const [index, criterion] of first.criteria.entries()) {
      assert.notEqual(criterion, second.criteria[index]);
      assert.notEqual(criterion, receipt.requirements?.criteria[index]);
    }

    const [firstCriterion] = first.criteria;
    assert.ok(firstCriterion);
    first.summary = "已修改工程摘要";
    firstCriterion.criterion = "已修改编号";
    firstCriterion.summary = "已修改需求摘要";
    first.criteria.pop();
    assert.deepEqual(second, expected);
    assert.deepEqual(draft(), expected);
    assert.deepEqual(deliveryReviewEligibility(target, receipt), eligibility);
  }
  assert.deepEqual({ target, history }, original);
  assert.equal(recorded.calls.length, callsBefore);
});

test("[AC-1] [Issue #491] 草稿保留需求复核的原始分项顺序", async () => {
  const receipt = freezeEligibilityInput(await runReviews(code(), selectRows("AC-3", "AC-1", "AC-2")));
  const draft = projectExperienceDraft(experienceTarget, receipt, experienceNow);
  assert.deepEqual(draft?.criteria, [
    { criterion: "AC-3", summary: "设备详情有名称" },
    { criterion: "AC-1", summary: "重新连接后上线" },
    { criterion: "AC-2", summary: "撤销后拒绝连接" },
  ]);
});

function assertRejectedExperience(t: TestContext, scenario: string, receipt: DeliveryReviewReceipt | undefined,
  eligible: boolean, now = experienceNow) {
  const inputs = freezeEligibilityInput({ target: { ...experienceTarget }, receipt });
  const original = structuredClone(inputs);
  const context = `${scenario}，now=${now}`;
  const before = deliveryReviewEligibility(inputs.target, inputs.receipt);
  assert.equal(before.eligible, eligible, context);
  assert.equal(projectExperienceDraft(inputs.target, inputs.receipt, now), undefined, context);
  assert.deepEqual(inputs, original, context);
  assert.deepEqual(deliveryReviewEligibility(inputs.target, inputs.receipt), before, context);
  t.diagnostic(`${context}，断言通过`);
}

type ExperienceReceiptEdit = [scenario: string, path: Parameters<typeof editReply>[1],
  edit: Parameters<typeof editReply>[2], eligible: boolean];

function assertRejectedExperienceEdits(t: TestContext, receipt: DeliveryReviewReceipt, cases: readonly ExperienceReceiptEdit[]) {
  const raw = JSON.stringify(receipt);
  for (const [scenario, path, edit, eligible] of cases) {
    const changed: DeliveryReviewReceipt = JSON.parse(editReply(raw, path, edit));
    assertRejectedExperience(t, scenario, changed, eligible);
  }
}

test("[AC-2] [Issue #491] 拒绝缺失、错版、阻塞、缺证及状态矛盾的回执", async t => {
  const receipt = await runReviews(code(), requirements());
  assertRejectedExperience(t, "回执缺失", undefined, false);
  assertRejectedExperienceEdits(t, receipt, [
    ["仓库不符", ["key"], row => { row.repo = "other/souflow"; }, false],
    ["工单不符", ["key"], row => { row.issue = experienceTarget.issue + 1; }, true],
    ["PR 不符", ["key"], row => { row.pull = experienceTarget.pull + 1; }, false],
    ["旧 head", ["key"], row => { row.head = "e".repeat(40); }, false],
    ["工程复核阻塞", ["implementation"], row => { row.status = "block"; }, false],
    ["需求复核阻塞", ["requirements", "criteria", 1], row => { row.status = "block"; }, false],
    ["工程复核缺失", [], row => { delete row.implementation; }, false],
    ["需求复核缺失", [], row => { delete row.requirements; }, false],
    ["需求列表为空", ["requirements"], row => { row.criteria = []; }, false],
    ["总状态矛盾", [], row => { row.status = "incomplete"; }, false],
  ]);
});

test("[AC-2] [Issue #491] 原资格通过时仍拒绝来源、摘要及分项编号缺陷", async t => {
  const receipt = await runReviews(code(), requirements());
  assertRejectedExperienceEdits(t, receipt, [
    ["缺少分项编号", ["requirements", "criteria", 2], row => { delete row.criterion; }, true],
    ["分项编号为空白", ["requirements", "criteria", 2], row => { row.criterion = " \t"; }, true],
    ["分项编号重复", ["requirements", "criteria", 2], row => { row.criterion = "AC-1"; }, true],
    ["缺少工程摘要", ["implementation"], row => { delete row.summary; }, true],
    ["工程摘要为空白", ["implementation"], row => { row.summary = " \t"; }, true],
    ["缺少需求摘要", ["requirements", "criteria", 2], row => { delete row.summary; }, true],
    ["需求摘要为空白", ["requirements", "criteria", 2], row => { row.summary = " \t"; }, true],
    ["缺少 packetId", [], row => { delete row.packetId; }, true],
    ["packetId 为空白", [], row => { row.packetId = " \t"; }, true],
  ]);
});

test("[AC-2] [Issue #491] 拒绝证明日期非法及当前时间超出证明有效期的回执", async t => {
  const receipt = await runReviews(code(), requirements());
  assertRejectedExperienceEdits(t, receipt, [
    ["observedAt 非法", ["key", "verification"], row => { row.observedAt = "invalid"; }, true],
    ["expiresAt 非法", ["key", "verification"], row => { row.expiresAt = "invalid"; }, true],
    ["observedAt 小月越界", ["key", "verification"], row => { row.observedAt = "2026-11-31T00:00:00Z"; }, true],
    ["expiresAt 平年越界", ["key", "verification"], row => { row.expiresAt = "2027-02-29T00:00:00.000Z"; }, true],
    ["expiresAt 时钟越界", ["key", "verification"], row => { row.expiresAt = "2026-12-07T24:00:00Z"; }, true],
    ["observedAt 超出毫秒精度", ["key", "verification"], row => { row.observedAt = "2026-12-03T12:34:56.7899Z"; }, true],
    ["expiresAt 超出毫秒精度", ["key", "verification"], row => { row.expiresAt = "2026-12-03T12:34:56.7901Z"; }, true],
  ]);
  const observedAt = Date.parse("2026-12-01T00:00:00Z");
  const expiresAt = Date.parse("2026-12-08T00:00:00Z");
  assertRejectedExperience(t, "生效前一毫秒", receipt, true, observedAt - 1);
  assertRejectedExperience(t, "到期时点", receipt, true, expiresAt);
  assertRejectedExperience(t, "到期后一毫秒", receipt, true, expiresAt + 1);
});
