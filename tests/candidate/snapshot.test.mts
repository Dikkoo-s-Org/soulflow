import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, access, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { contentDigest } from "../../src/execution/code-worker/protocol.mts";
import { locateFailedCandidate, readCandidateSnapshot, verifyCandidateSnapshot } from "../../src/execution/candidate/snapshot.mts";
import { applyLocalCodeChanges, readEditableFile } from "../../src/execution/local-code-changes.mts";
import { IssueDeliveryFailed, type DeliveryFailure } from "../../src/execution/issue/deliver.mts";
import { createRepairCandidateInspector } from "../../src/execution/candidate/repair-inspection.mts";
import { focusedIssueCheckFailure, issueCheckFailure } from "../../src/execution/issue/isolation.mts";
import { readIsolationEvidence } from "../../src/execution/isolation-evidence.mts";

test("[AC-1] [Issue #523] 固定头重建候选并核对真实 TS2322 的诊断范围与候选摘要", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-candidate-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, "issue-1-parent"), first = join(parent, "source");
  await mkdir(join(first, "src"), { recursive: true }); await mkdir(join(first, "tests"));
  const paths = ["src/main.mts", "tests/main.test.mts"];
  for (const path of paths) await writeFile(join(first, path), "export const value = 1;\n");
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(first, "init", "-q"); git(first, "add", "."); git(first, "commit", "-qm", "baseline");
  const head = git(first, "rev-parse", "HEAD"), signal = new AbortController().signal;
  const original = new Map(await Promise.all(paths.map(async path => [path, await readEditableFile(first, path)] as const)));
  await applyLocalCodeChanges(parent, first, original, paths.map(path => ({ path, before: "value = 1", after: "value = 2" })));
  const base = await readCandidateSnapshot(first, head, paths, signal);
  const next = join(root, "issue-1-next"), source = join(next, "source");
  await mkdir(next); git(root, "clone", "-q", "--", first, source);
  for (const path of paths) await writeFile(join(source, path), await readFile(join(first, path)));
  const file = paths[1] as string;
  const marker = "SOUFLOW_PRIVATE_FIXTURE";
  const candidateSource = `export const value = 3;\nexport const typed: "${marker}" = value;\n`;
  const latest = await applyLocalCodeChanges(next, source, new Map([[file, await readEditableFile(source, file)]]),
    [{ path: file, before: "export const value = 2;\n", after: candidateSource }]);
  const failure: DeliveryFailure = { stage: "tests", reason: "check-failed", candidateFiles: latest.changes as NonNullable<DeliveryFailure["candidateFiles"]>,
    candidateDigest: contentDigest(JSON.stringify(latest.changes)), candidatePatchDigest: latest.patchSha256,
    candidatePatch: await readFile(latest.patchPath, "utf8") };
  const ancestor = { draft: base, files: base.files, digest: base.digest };
  const snapshot = await locateFailedCandidate(root, 1, head, paths, failure, ancestor, signal);
  assert.equal(snapshot.artifact, "issue-1-next");
  assert.equal(snapshot.files.length, 2);
  assert.equal(snapshot.files.find(row => row.path === file)?.before, base.files.find(row => row.path === file)?.before);
  assert.notEqual(snapshot.files.find(row => row.path === file)?.after, base.files.find(row => row.path === file)?.after);
  assert.equal(await verifyCandidateSnapshot(root, 1, snapshot, head, paths, signal), await realpath(source));
  await assert.rejects(locateFailedCandidate(root, 1, head, paths, failure, { ...ancestor, digest: "0".repeat(64) }, signal));
  await assert.rejects(locateFailedCandidate(root, 1, head, paths, { ...failure, candidatePatch: `${failure.candidatePatch}changed` }, ancestor, signal));
  await assert.rejects(verifyCandidateSnapshot(root, 1, { ...snapshot, sha256: "0".repeat(64) }, head, paths, signal));
  await assert.rejects(verifyCandidateSnapshot(root, 1, snapshot, head, [file], signal));
  await writeFile(join(source, "untracked.mjs"), "throw Error('must never be copied');\n");
  await mkdir(join(source, "node_modules")); await writeFile(join(source, "node_modules/untrusted"), "untrusted");
  const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
  const hidden = { step: "quality", outcome: "exit", exitCode: 2, diagnosticsIncomplete: true,
    diagnosticsIncompleteReasons: ["outside-scope"] };
  const located = { step: "quality", outcome: "exit", exitCode: 2, diagnostics: [`${file}:2:14 TS2322`] };
  let installs = 0, checks = 0;
  const inspector = createRepairCandidateInspector({ root, image: "fixture", timeoutMs: 15_000,
    check: async (workspace, _image, timeout, deadline, install, hardcoding, assertions, approvedFiles) => {
      assert.notEqual(workspace, source);
      await assert.rejects(access(join(workspace, "untracked.mjs")));
      await assert.rejects(access(join(workspace, "node_modules/untrusted")));
      assert.equal(git(workspace, "rev-parse", "HEAD"), head);
      assert.equal(await readFile(join(workspace, file), "utf8"), candidateSource);
      assert.equal(assertions, undefined);
      if (install) { assert.equal(approvedFiles, undefined); installs++; return []; }
      checks++;
      assert.equal(hardcoding, false);
      const compiled = spawnSync(process.execPath, [tsc, "--noEmit", "--pretty", "false", file],
        { cwd: workspace, encoding: "utf8", timeout });
      assert.ifError(compiled.error);
      assert.equal(compiled.status, 2);
      assert.ok(compiled.stdout.includes(marker));
      const error = { code: compiled.status, stdout: compiled.stdout, stderr: compiled.stderr };
      assert.deepEqual(issueCheckFailure(error, false, deadline).failure,
        { stage: "tests", reason: "check-failed", isolation: hidden });
      assert.deepEqual(focusedIssueCheckFailure(error, deadline, [file]).failure.isolation, located);
      assert.deepEqual(focusedIssueCheckFailure(error, deadline, paths.slice(0, 1)).failure.isolation, hidden);
      assert.deepEqual(approvedFiles, paths);
      const failed = issueCheckFailure(error, false, deadline, approvedFiles);
      assert.ok(failed instanceof IssueDeliveryFailed);
      assert.deepEqual(failed.failure, { stage: "tests", reason: "check-failed", isolation: located });
      throw failed;
    } });
  const result = await inspector({ issue: 1, head, files: paths, branch: "feat/1-fixture", base: "main", failure, parent: ancestor,
    publisher: { checkout: async workspace => { git(root, "clone", "-q", "--", first, workspace); return { base: "main", author: "Test", email: "test@example.invalid" }; },
      checkoutPublished: async () => {}, find: async () => undefined, publish: async () => assert.fail() } }, signal);
  assert.equal(result.candidate.head, head);
  assert.equal(result.candidate.sha256, snapshot.sha256);
  assert.equal(result.candidate.digest, snapshot.digest);
  assert.deepEqual(result.candidate.files, snapshot.files);
  assert.deepEqual(result.isolation, located);
  const record = JSON.stringify({ stage: "tests", reason: "check-failed", candidateSnapshot: result.candidate, isolation: result.isolation });
  assert.doesNotMatch(record, /SOUFLOW_PRIVATE_FIXTURE|not assignable|export const/);
  const restored = JSON.parse(record);
  assert.deepEqual(readIsolationEvidence(restored.isolation), located);
  assert.deepEqual(restored.candidateSnapshot, result.candidate);
  assert.equal(restored.candidateSnapshot.version, 1);
  assert.equal(restored.candidateSnapshot.digest, contentDigest(JSON.stringify(restored.candidateSnapshot.files)));
  assert.equal(installs, 1); assert.equal(checks, 1);
});
