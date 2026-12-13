import assert from "node:assert/strict";
import test from "node:test";
import { reviewError, MissingBatchSources } from "../../src/planning/conversation/delivery-loop.mts";
import { TicketValidationError, QualityReviewError } from "../../src/planning/tickets/errors.mts";
import { readDispatchTickets, RetryableTicketDraftError } from "../../src/planning/tickets/draft.mts";
import { readVerification, prepareVerifiedDraft } from "../../src/planning/tickets/quality/acceptance.mts";
import { readFinding } from "../../src/planning/tickets/quality/finding.mts";

test("复核只展示领域异常，普通异常不能靠相同前缀外显", async () => {
  for (const message of ["工单校验：外部细节", "质量复核：外部细节", "独立质量复核：外部细节"]) {
    assert.equal(reviewError(Error(message), "安全提示"), "安全提示");
    assert.equal(reviewError({ message }, "安全提示"), "安全提示");
  }
  for (const error of [new MissingBatchSources(), new TicketValidationError("新校验提示"),
    new QualityReviewError("新复核提示"), new RetryableTicketDraftError("可纠正提示")]) {
    assert.equal(reviewError(error, "安全提示"), error.message);
  }
  assert.throws(() => readDispatchTickets(undefined, [], new Set()), error =>
    error instanceof TicketValidationError && reviewError(error, "安全提示") === "返回的工单结构无效。");
  assert.throws(() => readFinding(null, { references: {} }, 1), error =>
    error instanceof QualityReviewError && reviewError(error, "安全提示") === "质量复核需要返回 JSON 对象。");
  let attempts = 0;
  const result = await prepareVerifiedDraft(async () => {
    attempts++;
    return attempts === 1 ? "[]" : JSON.stringify([{ criterion: "AC-1", procedure: "核对结果", expected: "正确结果" }]);
  }, text => readVerification(JSON.parse(text ?? "null"), ["AC-1"]));
  assert.equal(attempts, 2);
  assert.equal(result.length, 1);
});
