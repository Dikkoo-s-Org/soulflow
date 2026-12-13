export { type QualityBinding, qualityBindingCurrent, qualityPolicyVersion } from "../../../delivery/quality-receipt.mts";

export const dimensions = ["scope", "evidence", "verification"] as const;

// 每项验收至少需要一条复核依据，二者必须能容纳同一批次。
export const maxAcceptanceCriteria = 24;

export const qualityReviewLimits = {
  summaryCharacters: 500,
  quoteMinCharacters: 2,
  quoteCharacters: 240,
  references: { scope: 6, evidence: 6, verification: maxAcceptanceCriteria },
  breakdownReferences: 3,
} as const;
