import type { GitFileMode } from "../connections/git/file-mode.mts";

export type CandidateFile = { path: string; before: string; after: string; mode: GitFileMode };

// 普通工单可含新建文件。null 表示基线无此路径，区别于修改一个空文件。
export type IssueCandidate = {
  version: 1; artifact: string; head: string; tree: string; round: number;
  parentDigest?: string;
  authorization?: string;
  binding: string; sha256: string; digest: string;
  files: { path: string; before: string | null; after: string; mode: GitFileMode }[];
};

export type CandidateSnapshot = { version: 1; artifact: string; head: string; sha256: string; files: CandidateFile[]; digest: string };
export type FailedReviewDraft = { artifact: string; sha256: string };
export type FailedReviewDraftEvidence = { files: CandidateFile[]; patch: string; sha256: string; digest: string };
export type LocalCandidate = { revision: string; sha256: string; patchFile: string };

export function isCandidateArtifactId(issue: number, artifact: unknown): boolean {
  const prefix = `issue-${issue}-`;
  if (typeof artifact !== "string" || !artifact.startsWith(prefix)) return false;
  const suffix = artifact.slice(prefix.length);
  return suffix.length > 0 && !/[^A-Za-z0-9]/.test(suffix);
}

export type PatchIssue = {
  code: "output-missing" | "output-too-large" | "json" | "envelope" | "edit-count" | "edit-fields"
    | "unauthorized-file" | "redaction-marker" | "anchor-missing" | "anchor-ambiguous" | "file-size" | "patch-size" | "no-change"
    | "workspace-changed" | "apply-failed" | "prepare-failed";
  edit?: number;
  count?: number;
  bytes?: number;
  limitBytes?: number;
  fileState?: "empty";
};

export type PatchDiagnostic = PatchIssue & { attempt: 1 | 2 };
