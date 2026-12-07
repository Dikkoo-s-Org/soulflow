export const qualityPolicyVersion = 1;
export const dimensions = ["scope", "evidence", "verification"] as const;

export const qualityReviewLimits = {
  summaryCharacters: 500,
  quoteMinCharacters: 2,
  quoteCharacters: 240,
  references: { scope: 6, evidence: 6, verification: 24 },
  breakdownReferences: 3,
} as const;

export type QualityBinding = { policy: number; flowDigest: string; batchDigest: string };

export function qualityBindingCurrent(binding: QualityBinding | undefined) {
  return !!binding && binding.policy === qualityPolicyVersion && /^[a-f0-9]{64}$/.test(binding.flowDigest)
    && /^[a-f0-9]{64}$/.test(binding.batchDigest);
}
