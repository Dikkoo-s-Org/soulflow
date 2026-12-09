import { sha256HexPattern } from "../integrity/sha256.mts";

export const qualityPolicyVersion = 1;

export type QualityBinding = { policy: number; flowDigest: string; batchDigest: string };

export function qualityBindingCurrent(binding: QualityBinding | undefined) {
  return !!binding && binding.policy === qualityPolicyVersion && sha256HexPattern.test(binding.flowDigest)
    && sha256HexPattern.test(binding.batchDigest);
}
