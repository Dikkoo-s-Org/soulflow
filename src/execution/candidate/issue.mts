import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { codeEditFileBytes, codeEditFileHardLimit, evidenceGitTimeoutMs } from "../../config/runtime.mts";
import { newFileMode } from "../create-file-path.mts";
import { gitFileMode, isGitFileMode } from "../../connections/git/file-mode.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { assertGitPathMissing } from "../../connections/git/sources.mts";
import { isCandidateArtifactId, type IssueCandidate } from "../../delivery/candidate-evidence.mts";
import type { CheckedIssue, IssueRunReceipt, ReviewRun, ReviewRunReceipt, TestedDeviceAttempt, PreparedDelivery, WorkerProof } from "../../delivery/execution-contracts.mts";
import { uuidPattern } from "../../audit/checkpoint-validation.mts";
import { deliveryPath, deliveryPlanMaxFiles, validateCreateFiles, type DeliverySpec } from "../../delivery/plan.mts";
import { sha256Hex, sha256HexPattern } from "../../integrity/sha256.mts";
import { readEditableFile, readLocalCodePatch, type LocalCodePatch } from "../local-code-changes.mts";

const exec = promisify(execFile);
type Scope = { issue: number; proof: WorkerProof; spec: DeliverySpec; head: string; round: number;
  authorization?: string | undefined; parentDigest?: string | undefined };
const invalid = () => Error("普通工单候选与批准范围、基线或原始补丁不一致。");

function binding({ issue, proof, spec, head, round }: Scope) {
  if (!Number.isSafeInteger(issue) || issue < 1 || !Number.isSafeInteger(round) || round < 1
    || !gitSha1Pattern.test(head)) throw invalid();
  return sha256Hex(JSON.stringify([issue, proof.repo, proof.issueRevision, proof.plan.flowId, proof.plan.version,
    proof.plan.flowDigest, proof.plan.batchDigest, head, round, spec.baseRevision, spec.instructions, spec.files,
    spec.createFiles, spec.dependsOn, spec.sourcePaths, spec.sourceFrom, spec.basePlanPath]));
}

// 在独立索引重放已核验的补丁字节。源码目录可被清理，重建只需新的同基线检出与原产物目录。
async function reconstruct(root: string, workspace: string, scope: Scope, artifact: string, sha256: string, signal: AbortSignal) {
  const { head, spec, round } = scope;
  const bound = binding(scope);
  if (!isCandidateArtifactId(scope.issue, artifact)) throw invalid();
  const folder = join(await realpath(root), artifact);
  if (await realpath(folder) !== folder) throw invalid();
  const patch = await readLocalCodePatch(join(folder, "changes.patch"), sha256);
  const created = new Set(validateCreateFiles({ files: spec.files, sourcePaths: spec.sourcePaths ?? [],
    createFiles: spec.createFiles, maxFiles: deliveryPlanMaxFiles, isAllowed: path => !!spec.createFiles?.includes(path) }));
  const temporary = await mkdtemp(join(tmpdir(), "souflow-index-"));
  const git = async (...args: string[]) => (await exec("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", ...args], {
    signal, encoding: "buffer", timeout: evidenceGitTimeoutMs(), maxBuffer: Math.max(codeEditFileBytes(), 65536),
    env: { ...process.env, GIT_INDEX_FILE: join(temporary, "index"), GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  })).stdout;
  try {
    if ((await git("rev-parse", "HEAD")).toString().trim() !== head) throw invalid();
    const copy = join(temporary, "changes.patch");
    await writeFile(copy, patch, { flag: "wx", mode: 0o600, signal });
    await git("read-tree", head);
    await git("apply", "--cached", "--whitespace=nowarn", "-p2", "--", copy);
    const tree = (await git("write-tree")).toString().trim();
    if (!gitSha1Pattern.test(tree)) throw invalid();
    const raw = (await git("diff-tree", "-r", "--no-renames", "--raw", "--no-abbrev", "-z", head, tree, "--")).toString();
    const entries = raw.split("\0").slice(0, -1);
    if (!entries.length || entries.length > deliveryPlanMaxFiles * 2) throw invalid();
    const files: IssueCandidate["files"] = [];
    const contents = new Map<string, string>();
    for (let i = 0; i < entries.length; i += 2) {
      const path = entries[i + 1];
      const match = /^:(\d{6}) (\d{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([AM])$/.exec(entries[i] ?? "");
      if (!path || !match || contents.has(path)) throw invalid();
      const [, oldMode, newMode, original, revised, operation] = match;
      if (!newMode || !original || !revised) throw invalid();
      const mode = Number.parseInt(newMode, 8);
      if (!isGitFileMode(mode)) throw invalid();
      let before: string | null = null;
      if (operation === "A") {
        if (!created.delete(path) || mode !== gitFileMode(0o644) || !spec.baseRevision) throw invalid();
        await assertGitPathMissing(workspace, spec.baseRevision, path, signal);
      } else {
        if (!deliveryPath.test(path) || !spec.files.includes(path) || oldMode !== newMode) throw invalid();
        before = sha256Hex(await git("cat-file", "blob", original));
      }
      const bytes = await git("cat-file", "blob", revised);
      const content = bytes.toString("utf8");
      if (bytes.length > codeEditFileBytes() || content.includes("\0") || !Buffer.from(content).equals(bytes)) throw invalid();
      contents.set(path, content);
      files.push({ path, before, after: sha256Hex(bytes), mode });
    }
    if (created.size) throw invalid();
    const record = { version: 1 as const, artifact, head, tree, round, binding: bound, sha256, files,
      ...(scope.authorization ? { authorization: scope.authorization } : {}),
      ...(scope.parentDigest ? { parentDigest: scope.parentDigest } : {}) };
    return { candidate: { ...record, digest: sha256Hex(JSON.stringify(record)) }, contents };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function captureIssueCandidate(root: string, target: string, workspace: string, scope: Scope,
  applied: LocalCodePatch, signal: AbortSignal) {
  const { candidate } = await reconstruct(root, workspace, scope, basename(target), applied.patchSha256, signal);
  const expected = applied.changes.map(({ path, before, after, mode, created }) =>
    ({ path, before: created ? null : before, after, mode }));
  if (!isDeepStrictEqual(candidate.files, expected)) throw invalid();
  for (const file of candidate.files) {
    const actual = await readEditableFile(workspace, file.path);
    if (gitFileMode(actual.mode) !== file.mode || sha256Hex(actual.content) !== file.after) throw invalid();
  }
  return candidate;
}

export async function readIssueCandidate(root: string, workspace: string, scope: Scope, saved: IssueCandidate, signal: AbortSignal) {
  if (saved.version !== 1 || saved.binding !== binding(scope)) throw invalid();
  const restored = await reconstruct(root, workspace, scope, saved.artifact, saved.sha256, signal);
  if (!isDeepStrictEqual(saved, restored.candidate)) throw invalid();
  return restored.contents;
}

export async function resumeIssueFiles(root: string, workspace: string, scope: Scope, saved: IssueCandidate,
  baseline: ReadonlyMap<string, { content: string; mode: number }>, signal: AbortSignal) {
  const contents = await readIssueCandidate(root, workspace, scope, saved, signal);
  const editable = new Map(baseline);
  for (const { path, before, mode } of saved.files) {
    const original = baseline.get(path);
    const content = contents.get(path);
    if (content === undefined || (before === null ? !!original
      : !original || sha256Hex(original.content) !== before || gitFileMode(original.mode) !== mode)) throw invalid();
    editable.set(path, { content, mode: original?.mode ?? newFileMode });
  }
  let remaining = codeEditFileHardLimit;
  for (const file of editable.values()) {
    remaining -= Buffer.byteLength(file.content);
    if (remaining < 0) throw invalid();
  }
  return editable;
}

export function issueRunReceipt(checked: CheckedIssue, candidateDigest: string, tree: string,
  executionRevision: string): IssueRunReceipt {
  const { head, passingTests, validation } = checked;
  const result = { passingTests, ...(validation === undefined ? {} : { validation }) };
  return { version: 1, candidateDigest, tree, executionRevision, head, resultDigest: sha256Hex(JSON.stringify(result)) };
}

export function reviewReceipt(checked: CheckedIssue, run: ReviewRun, tree: string,
  executionRevision: string, integrationTree?: string): ReviewRunReceipt {
  const { resultDigest } = issueRunReceipt(checked, run.scope.roundDigest, tree, executionRevision);
  const record = { version: 1 as const, run, executionRevision, ...(integrationTree ? { integrationTree } : {}),
    tree, head: checked.head, resultDigest };
  return { ...record, digest: sha256Hex(JSON.stringify(record)) };
}

export function readReviewRun(checked: CheckedIssue | undefined, run: ReviewRun, head: string) {
  const receipt = checked?.reviewRunReceipt;
  if (!checked || !receipt || receipt.version !== 1 || !run?.scope || !run.baseRevision || !gitSha1Pattern.test(run.baseRevision)
    || !isDeepStrictEqual(receipt.run, run) || receipt.head !== head || checked.head !== head || !gitSha1Pattern.test(head)
    || head === run.scope.from || head === receipt.executionRevision || !gitSha1Pattern.test(receipt.tree)
    || !gitSha1Pattern.test(receipt.executionRevision) || !Array.isArray(checked.passingTests)
    || checked.passingTests.some(name => typeof name !== "string")
    || Object.hasOwn(checked, "runReceipt") || Object.hasOwn(checked, "deviceRunReceipt")) return;
  if (run.integrationRevision ? run.integrationRevision !== run.baseRevision || receipt.executionRevision === run.scope.from
    || !gitSha1Pattern.test(receipt.integrationTree ?? "")
    : receipt.executionRevision !== run.scope.from || receipt.integrationTree !== undefined) return;
  const expected = reviewReceipt(checked, run, receipt.tree, receipt.executionRevision, receipt.integrationTree);
  if (isDeepStrictEqual(receipt, expected)) return receipt;
}

function issueCandidateContentDigest({ digest: _digest, ...record }: IssueCandidate) {
  return sha256Hex(JSON.stringify(record));
}

// 复核只依赖持久化数据，发布还要独立核对 Git 对象。
export function verifyIssueRun(checked: CheckedIssue | undefined, head: string, executionRevision: string | undefined,
  scope: Omit<Scope, "round" | "head">, candidates: readonly IssueCandidate[], round: number, parent: IssueCandidate | undefined) {
  const candidate = candidates.at(-1);
  if (!candidate || !checked || checked.head !== head || !gitSha1Pattern.test(head)
    || !executionRevision || !gitSha1Pattern.test(executionRevision)
    || candidate.round !== round || candidates.length !== (parent ? 2 : 1)
    || (parent && (candidates[0] !== parent || round !== 2 || parent.round !== 1 || parent.parentDigest !== undefined
      || (parent.authorization !== undefined && parent.authorization !== scope.authorization)))
    || candidate.parentDigest !== parent?.digest || !scope.authorization || candidate.authorization !== scope.authorization
    || !Array.isArray(checked.passingTests) || checked.passingTests.some(name => typeof name !== "string")
    || !isDeepStrictEqual(checked.runReceipt, issueRunReceipt(checked, candidate.digest, candidate.tree, executionRevision))) {
    throw invalid();
  }
  verifyCandidateRecords(scope, candidates, executionRevision);
  return candidate;
}

export async function verifyPreparedRun(prepared: PreparedDelivery, scope: Omit<Scope, "round" | "head">,
  candidates: readonly IssueCandidate[], round: number, parent: IssueCandidate | undefined, signal: AbortSignal) {
  const candidate = verifyIssueRun(prepared.checked, prepared.head, prepared.executionRevision, scope, candidates, round, parent);
  await verifyPreparedCommit(prepared, candidate, signal);
}

export async function verifyPreparedRetry(prepared: PreparedDelivery, scope: Omit<Scope, "round" | "head">,
  parent: IssueCandidate, child: IssueCandidate, signal: AbortSignal) {
  verifyCandidateRecords(scope, [parent, child], prepared.executionRevision);
  await verifyPreparedCommit(prepared, child, signal);
}

function verifyCandidateRecords(scope: Omit<Scope, "round" | "head">, candidates: readonly IssueCandidate[],
  executionRevision: string | undefined) {
  if (!executionRevision || !gitSha1Pattern.test(executionRevision)) throw invalid();
  for (const record of candidates) {
    if (record?.version !== 1 || record.head !== executionRevision || !isCandidateArtifactId(scope.issue, record.artifact)
      || !gitSha1Pattern.test(record.tree) || !sha256HexPattern.test(record.sha256)
      || record.binding !== binding({ ...scope, round: record.round, head: executionRevision })
      || issueCandidateContentDigest(record) !== record.digest) throw invalid();
  }
}

type DeviceRunScope = Pick<Scope, "issue" | "proof" | "spec"> & { authorization: string };

export function deviceRunReceipt(checked: CheckedIssue, attempt: TestedDeviceAttempt,
  tree: string, scope: DeviceRunScope): NonNullable<CheckedIssue["deviceRunReceipt"]> {
  const { head } = checked;
  const { id: attemptId, patch: patchDigest, revision: executionRevision } = attempt;
  if (!uuidPattern.test(attemptId) || !sha256HexPattern.test(patchDigest)
    || !sha256HexPattern.test(scope.authorization) || !gitSha1Pattern.test(tree) || !gitSha1Pattern.test(head)) throw invalid();
  const { resultDigest } = issueRunReceipt(checked, patchDigest, tree, executionRevision);
  const approvedScope = binding({ ...scope, head: executionRevision, round: 1 });
  const receiptBinding = sha256Hex(JSON.stringify([approvedScope, scope.authorization, attemptId, patchDigest, tree, head, resultDigest]));
  return { version: 1, binding: receiptBinding, attemptId, patchDigest, tree, executionRevision, head, resultDigest };
}

export function verifyDeviceRun(checked: CheckedIssue | undefined, head: string, executionRevision: string | undefined,
  scope: DeviceRunScope, attempt: TestedDeviceAttempt | undefined,
  dispatch: { deviceWait?: { offered?: string }; recoveryDispatchAttempt?: string }) {
  const receipt = checked?.deviceRunReceipt;
  if (!receipt || !checked || checked.head !== head || !attempt || executionRevision !== attempt.revision
    || (dispatch.deviceWait?.offered !== undefined && dispatch.deviceWait.offered !== attempt.id)
    || (dispatch.recoveryDispatchAttempt !== undefined && dispatch.recoveryDispatchAttempt !== attempt.id)
    || Object.hasOwn(checked, "runReceipt") || !Array.isArray(checked.passingTests)
    || checked.passingTests.some(name => typeof name !== "string")
    || !isDeepStrictEqual(receipt, deviceRunReceipt(checked, attempt, receipt.tree, scope))) throw invalid();
  return receipt;
}

// 回读 Git 对象可以核对受检提交，恢复时无需重新运行模型或应用补丁。
export async function verifyPreparedCommit(prepared: PreparedDelivery, child: { tree: string }, signal: AbortSignal) {
  const { head, workspace, executionRevision } = prepared;
  if (!executionRevision || !gitSha1Pattern.test(head) || prepared.checked?.head !== head
    || !gitSha1Pattern.test(child.tree)) throw invalid();
  const git = async (...args: string[]) => (await exec("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", ...args], {
    signal, timeout: evidenceGitTimeoutMs(), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  })).stdout;
  if ((await git("cat-file", "-t", head)).trim() !== "commit") throw invalid();
  const headers = (await git("cat-file", "commit", head)).split("\n\n", 1)[0]?.split("\n") ?? [];
  if (headers[0] !== `tree ${child.tree}`
    || !isDeepStrictEqual(headers.filter(line => line.startsWith("parent ")), [`parent ${executionRevision}`])) throw invalid();
}
