import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { verifiedChanges } from "../../src/connections/git/precedents.mts";
import { regressionHint } from "../../src/execution/issue/precedents.mts";

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "precedent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
    ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const save = (file: string, content: string) => {
    writeFileSync(join(root, file), content);
    git("add", file);
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const path = "src/a.mts", other = "src/b.mts";
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "src"));
  save(path, "a");
  const base = save(other, "b");
  git("checkout", "-qb", "task");
  const head = save(path, "updated");
  save(other, "unrelated");
  git("checkout", "-q", "main");
  git("merge", "--no-ff", "-qm", "batch", "task");
  const merge = git("rev-parse", "HEAD");
  return { root, git, save, base, path, other, head, merge };
}

test("[AC-1] [Issue #580] 合并批次中只采用本 PR 和合入结果都改到的本单路径", async t => {
  const { root, base, path, other, head, merge } = repository(t);
  const row = { head, merge, files: [path, other, "../secret"] };
  const signal = new AbortController().signal;
  assert.deepEqual(await verifiedChanges(root, merge, [path, other], [row, row], signal), [[path]]);
  assert.deepEqual(await verifiedChanges(root, merge, [other], [row], signal), []);
  assert.deepEqual(await verifiedChanges(root, base, [path], [row], signal), []);
  assert.deepEqual(await verifiedChanges(root, merge, [path], [{ ...row, head: base }], signal), []);
});

test("[AC-3] [Issue #580] 缺失或无效记录只跳过本条，取消仍传播", async t => {
  const { root, path, head, merge } = repository(t);
  const row = { head, merge, files: [path] };
  const rows = [{ ...row, merge: "0".repeat(40) }, { ...row, head: "--help" }, row];
  assert.deepEqual(await verifiedChanges(root, merge, [path], rows, new AbortController().signal), [[path]]);
  await assert.rejects(verifiedChanges(root, merge, [path], rows, AbortSignal.abort()), { name: "AbortError" });
});

test("[AC-2] [AC-3] [Issue #580] 本机原仓与迁移检出分别核对，撤回、换仓、查询异常都不提供提示", async t => {
  const { root, git, path, head, merge } = repository(t);
  const local = repository(t);
  const proof = { repo: "old/project", issueRevision: "rev", plan: { version: 1, flowId: "flow", flowDigest: "a", batchDigest: "b" } };
  local.git("remote", "add", "origin", "git@github.com:old/project.git");
  git("remote", "add", "origin", "https://github.com/new/project.git");
  const source = { workspace: local.root, checkoutRepo: "new/project",
    read: () => [{ head, merge, files: [path, "src/extra.mts"], body: "private" }] };
  const hint = (read = source.read) => regressionHint({ ...source, read }, 7, proof, root, merge, [path], new AbortController().signal);
  const found = await hint();
  assert.deepEqual(found?.previouslyChangedFiles, [path]);
  assert.equal(found?.changedTogether, undefined);
  git("checkout", "-qb", "update");
  const testPath = "tests/one.test.mts";
  mkdirSync(join(root, "tests"));
  writeFileSync(join(root, testPath), "test");
  writeFileSync(join(root, path), "more");
  git("add", testPath, path);
  git("commit", "-qm", "joint change");
  const branch = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  git("merge", "--no-ff", "-qm", "integrate", "update");
  const tip = git("rev-parse", "HEAD");
  const joint = { head: branch, merge: tip, files: [path, testPath] };
  const paired = await regressionHint({ ...source, read: () => [...source.read(), joint, joint] },
    7, proof, root, tip, [path, testPath], new AbortController().signal);
  assert.deepEqual(paired?.changedTogether, [[path, testPath]]);
  assert.deepEqual(paired?.previouslyChangedFiles, [path, testPath]);
  assert.doesNotMatch(JSON.stringify(found), /private|extra|[a-f\d]{40}/);
  let reads = 0;
  assert.equal(await hint(() => ++reads === 1 ? source.read() : []), undefined);
  assert.equal(await hint(() => { throw Error("unavailable"); }), undefined);
  local.git("remote", "set-url", "origin", "git@github.com:other/project.git");
  assert.equal(await hint(), undefined);
  local.git("remote", "set-url", "origin", "git@github.com:old/project.git");
  git("remote", "set-url", "origin", "https://github.com/other/project.git");
  assert.equal(await hint(), undefined);
});
