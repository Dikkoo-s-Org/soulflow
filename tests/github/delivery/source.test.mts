import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { assertGitPathMissing } from "../../../src/connections/git/sources.mts";
import { githubPull } from "../../../src/connections/github/delivery.mts";
import { qualitySources } from "../../../src/workbench/review-adapters/quality.mts";
import { proveRefreshedSources } from "../../../src/execution/issue/source-handoff.mts";
import { createDispatchMonitor } from "../../../src/execution/dispatch-monitor.mts";
import { checkoutReviewedIssueBase, createIssueDeveloper, IssueDeliverySourcesChanged, parseDeliveryPlan,} from "../../../src/execution/issue/deliver.mts";
import { spec } from "../../fixtures/github/delivery.mts";

const manifestPath = "docs/acceptance/research/sample-manifest.md";
const skillPath = "config/research/sources/skill.json";

async function createPathRepository(t: TestContext) {
  const repo = await mkdtemp(join(tmpdir(), "souflow-missing-path-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  git("init", "-q");
  const commitFiles = async (...paths: string[]) => {
    for (const path of paths) {
      const file = join(repo, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "target");
    }
    git("add", "-f", "--", ...paths);
    git("commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  return { repo, git, commitFiles };
}

test("AC-1 固定提交中两条获批路径的目标或部分祖先缺失时允许新建", async t => {
  const { repo, commitFiles } = await createPathRepository(t);
  const partial = await commitFiles("docs/acceptance/other.md", "config/research/other.json");
  const parents = await commitFiles(`${manifestPath}.bak`, `${skillPath}.bak`);
  // 当前提交已有目标，前两个提交仍应分别按各自的目录结构判断。
  await commitFiles(manifestPath, skillPath);
  for (const revision of [partial, parents]) {
    for (const path of [manifestPath, skillPath]) {
      await assert.doesNotReject(assertGitPathMissing(repo, revision, path));
    }
  }
});

test("AC-2 拒绝已有目标及不同层级的普通文件、符号链接和 Git 子模块祖先", async t => {
  const { repo, git, commitFiles } = await createPathRepository(t);
  const base = await commitFiles("seed", "target/child");
  const blob = git("rev-parse", `${base}:seed`);
  const directory = await commitFiles(`${manifestPath}/child`, `${skillPath}/child`);
  for (const path of [manifestPath, skillPath]) {
    await assert.rejects(assertGitPathMissing(repo, directory, path), /目标已存在/);
  }

  // 直接构造索引条目，避免宿主机的符号链接支持和子模块配置影响 Git 模式。
  for (const mode of ["100644", "100755", "120000", "160000"]) {
    for (const entry of ["docs", "docs/acceptance", "docs/acceptance/research", manifestPath]) {
      git("read-tree", base);
      git("update-index", "--add", "--cacheinfo", mode, mode === "160000" ? base : blob, entry);
      const revision = git("commit-tree", git("write-tree"), "-m", "fixture");
      const expected = entry === manifestPath ? /目标已存在/ : /祖先不是目录/;
      await assert.rejects(assertGitPathMissing(repo, revision, manifestPath), expected, `${mode} ${entry}`);
    }
  }
});

test("AC-3 拒绝无效提交、非提交对象和不精确的相对路径", async t => {
  const { repo, git, commitFiles } = await createPathRepository(t);
  const revision = await commitFiles("seed");
  for (const invalid of ["HEAD", revision.slice(0, 12), "0".repeat(revision.length),
    git("rev-parse", "HEAD^{tree}"), git("rev-parse", "HEAD:seed")]) {
    await assert.rejects(assertGitPathMissing(repo, invalid, manifestPath));
  }
  for (const path of ["", "/docs/file", "docs//file", "docs/./file", "docs/../file", "docs/",
    "docs\\file", "docs/*.md", ":(glob)docs/file", ".git/config", "docs/file\0extra"]) {
    await assert.rejects(assertGitPathMissing(repo, revision, path), /精确的仓库相对路径/);
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(assertGitPathMissing(repo, revision, manifestPath, controller.signal), { name: "AbortError" });
});

test("AC-3 Git 查询失败、截断或返回异常条目时不能判为缺失", { skip: process.platform === "win32" }, async t => {
  const { repo, git, commitFiles } = await createPathRepository(t);
  const revision = await commitFiles("docs/other.md");
  const tree = git("rev-parse", `${revision}:docs`);
  const bin = join(repo, "bin");
  await mkdir(bin);
  // 只替换第二级查询，提交检查和第一级目录仍由真实 Git 读取。
  await writeFile(join(bin, "git"), `#!/bin/sh
if [ "$3" = "ls-tree" ] && [ "$8" = "acceptance" ]; then
  cat "$2/bin/result"
  if [ -n "$TEST_GIT_WARNING" ]; then echo warning >&2; fi
  exit "$TEST_GIT_STATUS"
fi
PATH="$TEST_GIT_PATH" exec git "$@"
`, { mode: 0o700 });
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, PATH: [bin, original.PATH].join(delimiter), TEST_GIT_PATH: original.PATH,
    TEST_GIT_STATUS: "0", TEST_GIT_WARNING: "" };
  const check = () => assertGitPathMissing(repo, revision, manifestPath);
  const result = join(bin, "result");
  await writeFile(result, "");
  await assert.doesNotReject(check());
  process.env.TEST_GIT_STATUS = "7";
  await assert.rejects(check(), { code: 7 });
  process.env.TEST_GIT_STATUS = "0";
  process.env.TEST_GIT_WARNING = "1";
  await assert.rejects(check(), /异常诊断/);
  process.env.TEST_GIT_WARNING = "";
  const record = `040000 tree ${tree}\tacceptance\0`;
  for (const output of [record.slice(0, -1), record.slice(0, 20), "\0", "invalid\0", record + record,
    `${record}extra`, record.replace("acceptance", "other"), record.replace("tree", "blob"),
    record.replace(tree, tree.slice(1)), record.replace(tree, "0".repeat(tree.length)), record.replace(tree, revision)]) {
    await writeFile(result, output);
    await assert.rejects(check(), /Git 条目无效/);
  }
  await writeFile(result, Buffer.alloc(128 * 1024));
  await assert.rejects(check(), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
});

test("AC-4 固定提交的结论不随工作区变化，调用不改变文件、链接和 Git 状态", async t => {
  const { repo, git, commitFiles } = await createPathRepository(t);
  const revision = await commitFiles(`${manifestPath}.bak`, skillPath);
  const snapshot = async () => {
    const status = git("--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all");
    const files = new Map<string, Buffer | string | null>();
    for (const entry of await readdir(repo, { recursive: true, withFileTypes: true })) {
      const file = join(entry.parentPath, entry.name);
      files.set(file, entry.isSymbolicLink() ? await readlink(file) : entry.isDirectory() ? null : await readFile(file));
    }
    return { status, files };
  };
  const verify = async () => {
    for (const path of [manifestPath, skillPath]) {
      const before = await snapshot();
      const result = assertGitPathMissing(repo, revision, path);
      if (path === manifestPath) await assert.doesNotReject(result);
      else await assert.rejects(result, /目标已存在/);
      assert.deepEqual(await snapshot(), before);
    }
  };
  await verify();
  await writeFile(join(repo, manifestPath), "工作区新建");
  await rm(join(repo, skillPath));
  await verify();
  git("add", "-A");
  git("commit", "-qm", "change current targets");
  await verify();
  await rm(join(repo, "docs"), { recursive: true });
  await symlink(join(repo, "config"), join(repo, "docs"), process.platform === "win32" ? "junction" : "dir");
  await rm(join(repo, "config/research/sources"), { recursive: true });
  await writeFile(join(repo, "config/research/sources"), "祖先已变为普通文件");
  await verify();
});

test("GitHub 允许编辑的 TS 和 JS 文件使用固定提交的内容复核", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-quality-sources-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const paths = ["src/feature.ts", "tests/feature.js"];
  const code = `// ${"注释".repeat(1800)}\nexport const approved = true;\n`;
  git("init", "-q");
  await Promise.all(paths.map(async path => {
    await mkdir(join(repo, path.split("/")[0] ?? ""), { recursive: true });
    await writeFile(join(repo, path), code);
  }));
  git("add", "--", ...paths);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  await writeFile(join(repo, "src/feature.ts"), "未提交");
  const revision = git("rev-parse", "HEAD");
  const signal = new AbortController().signal;
  assert.deepEqual(await qualitySources(repo, revision, paths, signal),
    Object.fromEntries(paths.map(path => [path, code])));
  await t.test("复核源码读取应用单文件和文件数配置", async t => {
    const original = process.env;
    t.after(() => { process.env = original; });
    process.env = { ...original, SOULFLOW_QUALITY_SOURCE_MAX_FILES: "1",
      SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: String(Buffer.byteLength(code)) };
    assert.deepEqual(await qualitySources(repo, revision, paths, signal), { "src/feature.ts": code });
    process.env.SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES = String(Buffer.byteLength(code) - 1);
    assert.deepEqual(await qualitySources(repo, revision, paths, signal), {});
  });
  await t.test("Git 读取应用配置的命令超时", { skip: process.platform === "win32" }, async t => {
    const bin = join(repo, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "git"), "#!/bin/sh\nexec /bin/sleep 1\n", { mode: 0o700 });
    const original = process.env;
    t.after(() => { process.env = original; });
    process.env = { ...original, PATH: [bin, original.PATH].join(delimiter), SOULFLOW_QUALITY_SOURCE_GIT_TIMEOUT_MS: "25" };
    await assert.rejects(qualitySources(repo, revision, paths.slice(0, 1), signal), { killed: true, signal: "SIGTERM" });
  });
});

test("派发只使用已校验基线或声明的前置合并，拒绝其间变更的已审查文件", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-issue-base-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = async (path: string, text: string) => {
    await writeFile(join(repo, path), text);
    git(["add", "--", path]);
    git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", text]);
    return git(["rev-parse", "HEAD"]);
  };
  git(["init", "-q"]);
  await mkdir(join(repo, "src"));
  const approved = await commit("src/main.mts", "已审查的文件");
  const prerequisite = await commit("src/upstream.mts", "指定的前置产物");
  const pushedAfter = await commit("src/main.mts", "未经审查的源码");
  const delivery = { ...spec, baseRevision: approved };
  const runGit = async (args: string[]) => git(args);
  await checkoutReviewedIssueBase(runGit, delivery, []);
  assert.equal(git(["rev-parse", "HEAD"]), approved);
  git(["switch", "--detach", pushedAfter]);
  await checkoutReviewedIssueBase(runGit, delivery, [prerequisite]);
  assert.equal(git(["rev-parse", "HEAD"]), prerequisite);
  await assert.rejects(checkoutReviewedIssueBase(runGit, { ...delivery, sourcePaths: ["src/upstream.mts"] },
    [prerequisite]), IssueDeliverySourcesChanged);
  git(["switch", "--detach", pushedAfter]);
  await assert.rejects(checkoutReviewedIssueBase(runGit, delivery, [pushedAfter]), IssueDeliverySourcesChanged);
});

test("只接受直接上游合并改变的只读资料并固定实际 Git 对象", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-handoff-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const runGit = async (args: string[]) => git(...args);
  const source = "src/upstream.mts";
  const main = "src/main.mts";
  const change = async (path: string, value: string) => {
    await writeFile(join(repo, path), value);
    git("add", "--", path);
    git("commit", "-qm", value);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "--initial-branch=main");
  await mkdir(join(repo, "src"));
  await change(main, "approved edit");
  const original = await change(source, "original source");
  const delivery = { ...spec, baseRevision: original, dependsOn: [1], sourcePaths: [source], sourceFrom: [{ path: source, issue: 1 }] };
  for (const mode of ["--no-ff", "--squash"]) {
    git("switch", "-C", "main", original);
    git("switch", "-C", "feat/upstream", original);
    const head = await change(source, "merged source");
    git("switch", "main");
    git("merge", mode, "--no-edit", "feat/upstream");
    if (mode === "--squash") git("commit", "-qm", "squash");
    const merge = git("rev-parse", "HEAD");
    const latest = await change(main, "unrelated later change");
    const producer = { issue: 1, pull: 10, head, merge, baseName: "main", files: [source], sources: [source] };
    const result = await checkoutReviewedIssueBase(runGit, delivery, [merge], async () => [producer]);
    assert.deepEqual(result?.producers, [producer]);
    assert.equal(result?.execution, merge);
    assert.equal(result?.blobs.find(blob => blob.path === source)?.sha, git("rev-parse", `${merge}:${source}`));
    assert.equal(git("rev-parse", "HEAD"), merge);
    git("switch", "--detach", latest);
    const refreshed = await proveRefreshedSources(runGit, original, latest, [main, source], undefined, [merge], [producer]);
    assert.equal(refreshed.refreshed, true);
    assert.deepEqual(refreshed.changedPaths, [main, source]);
    assert.equal(refreshed.blobs.find(blob => blob.path === main)?.sha, git("rev-parse", `${latest}:${main}`));
    await assert.rejects(proveRefreshedSources(runGit, original, merge, [main, source], undefined, [merge], [producer]), IssueDeliverySourcesChanged);
    await assert.rejects(proveRefreshedSources(runGit, original, latest, [main, source], main, [merge], [producer]), IssueDeliverySourcesChanged);
    await assert.rejects(checkoutReviewedIssueBase(runGit, delivery, [latest], async () => [producer]), IssueDeliverySourcesChanged);
    if (mode === "--squash") {
      let accountAcquired = false;
      const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
        root: join(repo, "artifacts"), image: "unused", timeoutMs: 5000,
        codexAccounts: { async run(_signal, _assigned, execute) {
          accountAcquired = true;
          return execute({});
        } },
        startTask: () => assert.fail("等待账号时上游变更，不能启动 Codex"),
      });
      await assert.rejects(prepare({
        number: 2, branch: "feat/2-test", spec: delivery, upstream: [merge],
        publisher: {
          async checkout(target) {
            git("clone", "-q", "--branch", "main", "--", repo, target);
            return { base: "main", author: "Fixture", email: "fixture@example.invalid" };
          },
          find: async () => assert.fail("已有父工单凭据"),
          publish: async () => assert.fail("失效交接不得发布"),
        },
        sourceHandoff: {
          current: async () => [accountAcquired ? { ...producer, head: original } : producer],
          review: async proof => assert.deepEqual(proof.changedPaths, [source]),
          ready() { assert.equal(accountAcquired, false); },
        },
      }, () => assert.fail("不得启动会话"), new AbortController().signal), IssueDeliverySourcesChanged);
      assert.equal(accountAcquired, true);
    }
    git("switch", "-C", "main", original);
    await change(source, "unrelated earlier change");
    const later = await change(source, "merged source");
    await assert.rejects(checkoutReviewedIssueBase(runGit, delivery, [later],
      async () => [{ ...producer, merge: later }]), IssueDeliverySourcesChanged);
  }
  git("switch", "-C", "main", original);
  await writeFile(join(repo, main), "out of scope in the same merge");
  git("add", "--", main);
  const merge = await change(source, "merged and unapproved");
  await assert.rejects(checkoutReviewedIssueBase(runGit, delivery, [merge],
    async () => [{ issue: 1, pull: 10, head: original, merge, baseName: "main", files: [source], sources: [source] }]), IssueDeliverySourcesChanged);
});

test("拒绝任何越出已批准源码的路径以及缺失、循环或重复的依赖", () => {
  const parse = (child: object = spec) => parseDeliveryPlan(JSON.stringify({ 1: spec, 2: child }));
  assert.deepEqual(parse({ ...spec, dependsOn: [1] }).get(2)?.dependsOn, [1]);
  for (const bad of [{ files: ["src/../.env"] }, { files: [".github/workflows/check.yml"] },
    { dependsOn: [2] }, { dependsOn: [3] }, { dependsOn: [1, 1] }]) {
    assert.throws(() => parse({ ...spec, ...bad }), /工单计划/);
  }
});

test("只展示 PR 当前提交的 CI，合并 SHA 独立记录", () => {
  const commit = { oid: "old", statusCheckRollup: { state: "SUCCESS" } };
  const pull = { number: 42, state: "MERGED", isDraft: false, headRefOid: "current", mergeCommit: { oid: "merged" },
    commits: { nodes: [{ commit }] } };
  assert.equal(githubPull("a/b", pull).ci, "NONE");
  commit.oid = "current";
  assert.equal(githubPull("a/b", pull).ci, "SUCCESS");
  assert.equal(githubPull("a/b", pull).mergeCommit, "merged");
});
