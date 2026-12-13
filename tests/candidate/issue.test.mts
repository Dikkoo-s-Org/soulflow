import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import type { IssueCandidate } from "../../src/delivery/candidate-evidence.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { createIssueDeveloper, IssueDeliveryFailed, IssueDeliverySourcesChanged } from "../../src/execution/issue/deliver.mts";
import { captureIssueCandidate, readIssueCandidate } from "../../src/execution/candidate/issue.mts";
import { applyCheckedCodeChanges, prepareCodeProposal, readEditableFiles } from "../../src/execution/local-code-changes.mts";

const file = "src/fixture.mts";
const created = "docs/fixture.md";
const marker = "新增一行 🌱\n";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test",
  "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();

async function fixture(t: TestContext, mixed = true) {
  const root = await mkdtemp(join(tmpdir(), "souflow-issue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, "issue-12-one");
  const source = join(target, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await writeFile(join(source, file), "export const value = 1;\n", { mode: 0o755 });
  git(source, "init", "-q");
  git(source, "add", ".");
  git(source, "commit", "-qm", "base");
  const head = git(source, "rev-parse", "HEAD");
  const fresh = join(root, "fresh");
  git(root, "clone", "-q", "--no-local", "--", source, fresh);
  const spec = { instructions: "样本", files: [file], dependsOn: [], createFiles: mixed ? [created] : [], baseRevision: head };
  const proof = { repo: "fixture/repo", issueRevision: "a".repeat(64),
    plan: { flowId: "flow", version: 1, flowDigest: "b".repeat(64), batchDigest: "c".repeat(64) } };
  const scope = { issue: 12, head, proof, spec, round: 1 };
  const editable = await readEditableFiles(source, spec.files);
  const proposal = await prepareCodeProposal(target, editable, async () => JSON.stringify({
    report: "fixture", edits: [{ path: file, before: "value = 1", after: "value = 2" },
      ...(mixed ? [{ path: created, before: "", after: marker }] : [])],
  }), undefined, new Set(spec.createFiles));
  const applied = await applyCheckedCodeChanges(target, source, editable, proposal);
  const signal = new AbortController().signal;
  const capture = () => captureIssueCandidate(root, target, source, scope, applied, signal);
  return { root, source, target, fresh, scope, signal, applied, capture };
}

test("[AC-2] [Issue #440] 关闭 SQLite 并清理源码后，从原补丁及干净检出重建混合和纯修改候选", async t => {
  for (const mixed of [true, false]) {
    const { root, source, fresh, scope, signal, capture } = await fixture(t, mixed);
    const candidate = await capture();
    const db = join(root, "issue.sqlite");
    const store = openActivityStore(db);
    try {
      assert.ok(store.checkpoint<IssueCandidate>("candidates").save("12", candidate));
      assert.ok(!JSON.stringify(candidate).includes("新增一行"));
    } finally { store.close(); }
    git(source, "add", ".");
    assert.equal(candidate.tree, git(source, "write-tree"));
    await rm(source, { recursive: true });
    const reopened = openActivityStore(db);
    try {
      const [saved] = reopened.checkpoint<IssueCandidate>("candidates").load();
      assert.ok(saved);
      const contents = await readIssueCandidate(root, fresh, scope, saved, signal);
      assert.equal(contents.get(file), "export const value = 2;\n");
      assert.equal(saved.files.find(f => f.path === file)?.mode, 0o100755);
      if (mixed) {
        assert.equal(contents.get(created), marker);
        assert.equal(saved.files.find(f => f.path === created)?.before, null);
      } else assert.equal(contents.size, 1);
      assert.equal(git(fresh, "status", "--porcelain"), "");
    } finally { reopened.close(); }
  }
});

test("[AC-3] [Issue #440] 拒绝身份、基线、批准范围、执行位、候选记录及补丁变化", async t => {
  const { root, source, fresh, scope, signal, capture, applied } = await fixture(t);
  const saved = await capture();
  const read = (expected = scope, record = saved) => readIssueCandidate(root, fresh, expected, record, signal);
  for (const changed of [{ round: 2 }, { issue: 13 }, { head: "d".repeat(40) }, { proof: { ...scope.proof, repo: "other/project" } },
    { proof: { ...scope.proof, issueRevision: "e".repeat(64) } },
    { proof: { ...scope.proof, plan: { ...scope.proof.plan, version: 2 } } },
    { spec: { ...scope.spec, files: [] } }, { spec: { ...scope.spec, createFiles: [] } }]) {
    await assert.rejects(read({ ...scope, ...changed }));
  }
  await assert.rejects(read(scope, { ...saved, tree: scope.head }));
  await assert.rejects(read(scope, { ...saved, artifact: "../issue-12-one" }));
  await assert.rejects(read(scope, { ...saved, files: saved.files.slice(1) }));
  await chmod(join(source, file), 0o644);
  await assert.rejects(capture());
  const original = await readFile(applied.patchPath);
  await writeFile(applied.patchPath, "changed");
  await assert.rejects(read());
  await rm(applied.patchPath);
  await assert.rejects(read());
  const other = join(root, "other.patch");
  await writeFile(other, original);
  await symlink(other, applied.patchPath);
  await assert.rejects(read());
  assert.equal(git(fresh, "status", "--porcelain"), "");
});

test("[AC-1] [Issue #447] 旧版纯修改候选可在新检出精确续修且保留可执行位", async t => {
  const { root, fresh, scope, capture, signal } = await fixture(t, false);
  const parent = await capture();
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  await writeFile(join(root, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  let calls = 0;
  const next: IssueCandidate[] = [];
  const develop = createIssueDeveloper(createDispatchMonitor("fixture"), {
    root, image: "fixture", timeoutMs: 10_000,
    startTask(options) {
      calls++;
      assert.match(options.untrustedContext ?? "", /value = 2/);
      return { finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify({
        report: "修正数值", edits: [{ path: file, before: "value = 2", after: "value = 3" }],
      }) };
    },
  });
  const prepared = await develop({
    number: 12, spec: scope.spec, branch: "feat/test", upstream: [], workerProof: scope.proof,
    candidateCheckpoint: { round: 2, resume: parent, authorization: "d".repeat(64), save(candidate) { next.push(candidate); } },
    previousFailure: { stage: "tests", reason: "check-failed", issueCandidateDigest: parent.digest,
      isolation: { step: "quality", outcome: "exit", exitCode: 1 } },
    revalidateWorker: async () => {},
    publisher: {
      async checkout(path) {
        git(root, "clone", "-q", "--", fresh, path);
        return { base: "main", author: "test", email: "test@example.invalid" };
      },
      async find() { return undefined; },
      async publish() { return assert.fail(); },
    },
  }, () => {}, signal);
  assert.equal(calls, 1);
  assert.equal(next[0]?.parentDigest, parent.digest);
  assert.equal(next[0]?.tree, git(prepared.workspace, "rev-parse", "HEAD^{tree}"));
  assert.match(git(prepared.workspace, "ls-tree", "HEAD", "--", file), /^100755 blob /);
  assert.equal(git(prepared.workspace, "show", `HEAD:${file}`), "export const value = 3;");
});

test("[AC-1] [Issue #440] 纯修改在验证前持久化，失败精确关联，不允许混入额外暂存内容", async t => {
  const { root, fresh, scope, signal } = await fixture(t, false);
  const oldPath = process.env.PATH;
  process.env.PATH = `${root}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });
  await writeFile(join(root, "docker"), `#!/bin/sh
case "$*" in *target=/workspace,readonly*) exit 1 ;; esac
`, { mode: 0o700 });
  for (const dirty of [false, true]) {
    const develop = createIssueDeveloper(createDispatchMonitor("fixture"), {
      root, image: "fixture", timeoutMs: 10000,
      startTask: () => ({ finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify({
        report: "fixture", edits: [{ path: file, before: "value = 1", after: "value = 2" }],
      }) }),
    });
    const saved: IssueCandidate[] = [];
    await assert.rejects(develop({
      number: 12, spec: scope.spec, branch: "feat/test", upstream: [], workerProof: scope.proof,
      candidateCheckpoint: { round: 1, save(candidate) { saved.push(candidate); } },
      publisher: {
        async checkout(path) {
          git(root, "clone", "-q", "--", fresh, path);
          if (dirty) {
            await writeFile(join(path, "extra"), "extra");
            git(path, "add", "extra");
          }
          return { base: "main", author: "test", email: "test@example.invalid" };
        },
        async find() { return undefined; },
        async publish() { return assert.fail(); },
      },
    }, () => {}, signal), error => {
      if (dirty) return error instanceof IssueDeliverySourcesChanged;
      assert.ok(error instanceof IssueDeliveryFailed);
      assert.equal(error.failure.stage, "tests");
      assert.ok(saved[0]);
      assert.equal(error.failure.issueCandidateDigest, saved[0].digest);
      return true;
    });
    assert.equal(saved.length, dirty ? 0 : 1);
  }
});
