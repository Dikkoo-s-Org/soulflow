export { type QualityBinding, qualityBindingCurrent, qualityPolicyVersion } from "../../../delivery/quality-receipt.mts";

export const dimensions = ["scope", "evidence", "verification"] as const;

export const qualityReviewLimits = {
  summaryCharacters: 500,
  quoteMinCharacters: 2,
  quoteCharacters: 240,
  references: { scope: 6, evidence: 6, verification: 24 },
  breakdownReferences: 3,
} as const;
