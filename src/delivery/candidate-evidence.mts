import type { CandidateFile } from "../execution/code-worker-protocol.mts";

export type CandidateSnapshot = { version: 1; artifact: string; head: string; sha256: string; files: CandidateFile[]; digest: string };
export type FailedReviewDraft = { artifact: string; sha256: string };
export type FailedReviewDraftEvidence = { files: CandidateFile[]; patch: string; sha256: string; digest: string };
export type LocalCandidate = { revision: string; sha256: string; patchFile: string };
