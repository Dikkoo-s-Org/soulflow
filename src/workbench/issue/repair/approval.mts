import { gitSha1Pattern } from "../../../connections/git/object-id.mts";
import { exactKeys } from "../../../integrity/fields.mts";
import { deliveryPath, deliveryPlanMaxFiles } from "../../../delivery/plan.mts";
import { isCandidateArtifactId, type FailedReviewDraft } from "../../../delivery/candidate-evidence.mts";
import { workerDigest } from "../../../execution/code-worker/protocol.mts";

import type { RecheckPermit } from "../../../delivery/issue/repair.mts";

export function readRecheckPermit(raw: string, repo: string): RecheckPermit {
  try {
    const value = JSON.parse(raw) as RecheckPermit;
    if (value && exactKeys(value, ["repo", "issue", "pull", "issueRevision", "head", "base", "baseRevision"])
      && typeof value.repo === "string" && value.repo.toLowerCase() === repo.toLowerCase()
      && [value.issue, value.pull].every(n => Number.isSafeInteger(n) && n > 0)
      && typeof value.issueRevision === "string" && workerDigest.test(value.issueRevision)
      && [value.head, value.baseRevision].every(sha => typeof sha === "string" && gitSha1Pattern.test(sha) && !/^0+$/.test(sha))
      && typeof value.base === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,199}$/.test(value.base)
      && !value.base.includes("..") && !value.base.endsWith(".")
      && value.base.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock"))) {
      return { repo: value.repo.toLowerCase(), issue: value.issue, issueRevision: value.issueRevision,
        pull: value.pull, head: value.head, base: value.base, baseRevision: value.baseRevision };
    }
  } catch { /* 无效配置不回显原文。 */ }
  throw Error("SOULFLOW_GITHUB_RECHECK 必须精确指定本仓仓库、工单及正文修订、PR、头提交、目标分支和目标提交。");
}

export const approvedReviewFixInstructionLimit = 4000;
export type ApprovedReviewFix = { issue: number; pull: number; head: string; base: string; files: string[]; instructions: string;
  testFiles?: string[]; testFailureNote?: string; failedDraft?: FailedReviewDraft; repairId?: string;
  once?: RecheckPermit & { expiresAt: number } };
const testPath = /^tests\/[\w./-]+\.test\.[cm]?[jt]s$/;
export type ReviewIntegrationRetry = { issue: number; repairId: string; revision: string; note: string; testFiles?: string[] };

export function readReviewIntegrationRetry(raw: string): ReviewIntegrationRetry {
  const value = JSON.parse(raw) as Partial<ReviewIntegrationRetry> | null;
  if (!value || !exactKeys(value, ["issue", "note", "repairId", "revision"], ["testFiles"])
    || !Number.isSafeInteger(value.issue) || (value.issue ?? 0) < 1
    || typeof value.repairId !== "string" || !workerDigest.test(value.repairId)
    || typeof value.revision !== "string" || !gitSha1Pattern.test(value.revision)
    || typeof value.note !== "string" || !value.note.trim() || value.note.length > approvedReviewFixInstructionLimit
    || (value.testFiles !== undefined && (!Array.isArray(value.testFiles) || !value.testFiles.length || value.testFiles.length > deliveryPlanMaxFiles
      || new Set(value.testFiles).size !== value.testFiles.length || !value.testFiles.every(path => typeof path === "string"
        && deliveryPath.test(path) && testPath.test(path))))) {
    throw Error("集成续修需要指定原修复 ID、目标分支提交和失败依据。");
  }
  return value as ReviewIntegrationRetry;
}

function readOnceReviewFix(value: Record<string, unknown>): ApprovedReviewFix {
  try {
    if (exactKeys(value, ["mode", "repo", "issue", "issueRevision", "pull", "head", "base", "baseRevision", "expiresAt", "files"])) {
      const { repo, issue, issueRevision, pull, head, base, baseRevision, expiresAt, files } = value;
      if (typeof repo === "string" && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)
        && typeof expiresAt === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(expiresAt)
        && Array.isArray(files) && files.length > 0 && files.length <= deliveryPlanMaxFiles
        && new Set(files).size === files.length && files.every(path => typeof path === "string" && deliveryPath.test(path))) {
        const deadline = Date.parse(expiresAt);
        const canonical = expiresAt.includes(".") ? expiresAt : expiresAt.replace(/Z$/, ".000Z");
        if (Number.isFinite(deadline) && new Date(deadline).toISOString() === canonical) {
          const permit = readRecheckPermit(JSON.stringify({ repo, issue, issueRevision, pull, head, base, baseRevision }), repo);
          return { issue: permit.issue, pull: permit.pull, head: permit.head, base: permit.base, files, instructions: "",
            once: { ...permit, expiresAt: deadline } };
        }
      }
    }
  } catch { /* 不回显启动配置原文。 */ }
  throw Error("一次性 PR 续修需要精确指定仓库、工单及正文修订、PR、头提交、目标分支和提交、UTC 到期时间及文件范围。");
}

export function readApprovedReviewFix(raw: string): ApprovedReviewFix {
  const value = JSON.parse(raw);
  if (value?.mode === "once") return readOnceReviewFix(value);
  if (!exactKeys(value, ["issue", "pull", "head", "base", "files", "instructions"],
    ["testFiles", "testFailureNote", "failedDraft", "repairId"])
    || ![value.issue, value.pull].every(number => Number.isSafeInteger(number) && number > 0)
    || typeof value.head !== "string" || !gitSha1Pattern.test(value.head)
    || typeof value.base !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,199}$/.test(value.base) || value.base.includes("..")
    || typeof value.instructions !== "string" || !value.instructions.trim() || value.instructions.length > approvedReviewFixInstructionLimit
    || !Array.isArray(value.files) || !value.files.length || value.files.length > deliveryPlanMaxFiles
    || new Set(value.files).size !== value.files.length
    || !value.files.every((path: unknown) => typeof path === "string" && deliveryPath.test(path))
    || (value.testFiles !== undefined && (!Array.isArray(value.testFiles) || !value.testFiles.length
      || new Set([...value.files, ...value.testFiles]).size !== value.files.length + value.testFiles.length
      || value.files.length + value.testFiles.length > deliveryPlanMaxFiles || !value.testFiles.every((path: unknown) =>
        typeof path === "string" && deliveryPath.test(path) && testPath.test(path))))
    || (value.testFailureNote !== undefined && (!value.testFiles || typeof value.testFailureNote !== "string"
      || !value.testFailureNote.trim() || value.testFailureNote.length > approvedReviewFixInstructionLimit))
    || (value.repairId !== undefined && (typeof value.repairId !== "string" || !workerDigest.test(value.repairId) || !value.failedDraft))
    || (value.failedDraft !== undefined && (!value.testFailureNote || !exactKeys(value.failedDraft, ["artifact", "sha256"])
      || !isCandidateArtifactId(value.issue, value.failedDraft.artifact)
      || typeof value.failedDraft.sha256 !== "string" || !workerDigest.test(value.failedDraft.sha256)))) {
    throw Error("PR 续修需要指定 Issue、PR、提交、文件范围和维护者要求。");
  }
  return { issue: value.issue, pull: value.pull, head: value.head, base: value.base, files: value.files, instructions: value.instructions,
    ...(value.testFiles ? { testFiles: value.testFiles } : {}),
    ...(value.testFailureNote ? { testFailureNote: value.testFailureNote } : {}),
    ...(value.repairId ? { repairId: value.repairId } : {}),
    ...(value.failedDraft ? { failedDraft: value.failedDraft } : {}) };
}

export function readApprovedReviewFixes(raw: string): ApprovedReviewFix[] {
  const input: unknown = JSON.parse(raw);
  const fixes = Array.isArray(input) ? input.map(value => readApprovedReviewFix(JSON.stringify(value))) : [readApprovedReviewFix(raw)];
  if (new Set(fixes.map(fix => fix.issue)).size !== fixes.length) throw Error("同一工单只能配置一次续修。");
  return fixes;
}
