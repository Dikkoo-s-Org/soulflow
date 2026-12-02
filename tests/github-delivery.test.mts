import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openActivityStore } from "../src/audit/activity-store.mts";
import { createDeliveryRecoveryHistory } from "../src/delivery/recovery-history.mts";
import { createGitHubDelivery, githubPull } from "../src/connections/github-delivery.mts";
import { type DeliveryTracker, issueRevision, type IssueDetail, type IssuePull } from "../src/connections/issue-tracker.mts";
import { qualitySources } from "../src/execution/codex-quality-review.mts";
import { proveRefreshedSources } from "../src/execution/dependency-source-handoff.mts";
import { recoverCheckedWorkspace } from "../src/execution/checked-issue-recovery.mts";
import { restoreFailedReviewDraft } from "../src/execution/failed-review-draft.mts";
import { contentDigest } from "../src/execution/code-worker-protocol.mts";
import { createDispatchMonitor } from "../src/execution/dispatch-monitor.mts";
import { checkoutReviewedIssueBase, createIssueDeveloper, type DeliveryFailure, IssueDeliveryFailed, IssueDeliverySourcesChanged, parseDeliveryPlan,
  passingAcceptanceTests } from "../src/execution/issue-delivery.mts";
import { type Claim, createIssueDispatch } from "../src/workbench/issue-dispatch.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../src/workbench/planned-issue-publication.mts";
import { approvedRepairFiles, repairFromApproval, repairFromReceipt } from "../src/workbench/delivery-review-repair.mts";
import { readApprovedReviewFix, readApprovedReviewFixes } from "../src/workbench/approved-review-fix.mts";
import { readApprovedSourceRefresh } from "../src/workbench/approved-source-refresh.mts";

const spec = { files: ["src/main.mts"], instructions: "修改校验逻辑。", dependsOn: [] };

test("源码复核恢复配置只接受绑定到原工单的一次性派发 ID", () => {
  const input = { issue: 7, requestId: "00000000-0000-4000-8000-000000000001", version: 14,
    issueRevision: "a".repeat(64), revision: "b".repeat(40) };
  assert.deepEqual(readApprovedSourceRefresh(JSON.stringify(input)), input);
  const attemptId = "00000000-0000-4000-8000-000000000002";
  assert.deepEqual(readApprovedSourceRefresh(JSON.stringify({ ...input, attemptId })), { ...input, attemptId });
  assert.throws(() => readApprovedSourceRefresh(JSON.stringify({ ...input, attemptId: "not-an-id" })), /源码复核续派/);
  assert.throws(() => readApprovedSourceRefresh(JSON.stringify({ ...input, extra: true })), /源码复核续派/);
});

test("补充续修配置仅允许明确的测试文件，拒绝混入源码或重复文件", () => {
  const input = { issue: 7, pull: 8, head: "a".repeat(40), base: "main", files: spec.files, instructions: "补测试" };
  const testFile = "tests/member.test.mts";
  const parse = (testFiles: unknown) => readApprovedReviewFix(JSON.stringify({ ...input, testFiles }));
  assert.deepEqual(parse([testFile]).testFiles, [testFile]);
  assert.deepEqual(readApprovedReviewFixes(JSON.stringify([input, { ...input, issue: 9, pull: 10 }])).map(fix => fix.issue), [7, 9]);
  assert.throws(() => readApprovedReviewFixes(JSON.stringify([input, input])), /同一工单/);
  for (const files of [["src/access.test.mts"], ["tests/../src/main.test.mts"], [testFile, testFile], [], "test"]) {
    assert.throws(() => parse(files), /维护者要求/);
  }
});

test("已批准的补充测试由工作台建单并续修当前 PR，保存复核范围", async () => {
  const head = "a".repeat(40);
  const revised = "b".repeat(40);
  const baseRevision = "c".repeat(40);
  const hash = "d".repeat(64);
  const testFile = "tests/member.test.mts";
  let pull: IssuePull = { number: 8, state: "OPEN", url: "https://github.com/a/b/pull/8", head, baseName: "main" };
  const issue: IssueDetail = { number: 7, title: "成员切换", body: "核对身份", state: "OPEN", assignees: ["member"],
    url: "https://github.com/a/b/issues/7", pulls: [pull] };
  let stored: Claim = { ...issue, pull, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member", phase: "submitted",
    target: { branch: "feat/7-existing", head, base: "main" }, observedReviewLink: true, observedIssueRevision: issueRevision(issue),
    delivery: { ...spec, baseRevision }, approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue),
      quality: { policy: 1, flowDigest: hash, batchDigest: hash } } };
  const writes: string[] = [];
  const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], account: async () => "member",
    read: async () => ({ ...issue, pulls: [pull] }), assign: async () => assert.fail(),
    delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(), find: async () => pull,
      checkoutPublished: async () => {}, async updatePublished({ from, head: next }) {
        assert.equal(from, head);
        assert.equal(stored.reviewFix?.pendingHead, revised);
        writes.push("续修");
        pull = { ...pull, head: next };
        return pull;
      } } };
  const patch = createIssueDispatch(tracker, { load: () => [stored], save(_id, value) { stored = value; return true; } },
    async () => "", () => true, 1, new Map(), { specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
      reviewFix: { issue: 7, pull: 8, head, base: "main", files: spec.files, testFiles: [testFile], instructions: "只补身份测试" },
      async publishRepair(batch) {
        assert.match(batch.drafts[0]?.body ?? "", /补充批准的回归测试 tests\/member\.test\.mts/);
        writes.push("建单");
        return new Map([["REPAIR", { ...issue, number: 9 }]]);
      },
      async prepare(input) {
        assert.deepEqual(input.spec.files, [...spec.files, testFile]);
        assert.equal(stored.reviewRepairs?.[0]?.issue, 9);
        assert.equal(input.reviewTarget?.head, head);
        return { workspace: "fixture", base: "main", branch: input.branch, head: revised };
      } });
  for (let i = 0; i < 3; i++) {
    await patch.refresh();
    await setImmediate();
  }
  await patch.close();
  assert.deepEqual(writes, ["建单", "续修"]);
  assert.deepEqual(stored.reviewTestFiles, [testFile]);
  assert.equal(stored.reviewFix?.state, "complete");
  assert.equal(stored.reviewRepairs?.[0]?.completedHead, revised);
});

test("补充续修明确测试失败后只在原修订单内使用诊断纠正一次", async () => {
  const head = "a".repeat(40);
  const hash = "b".repeat(64);
  const testFile = "tests/member.test.mts";
  const pull: IssuePull = { number: 8, state: "OPEN", url: "https://github.com/a/b/pull/8", head, baseName: "main" };
  const issue: IssueDetail = { number: 7, title: "成员切换", body: "核对身份", state: "OPEN", assignees: ["member"],
    url: "https://github.com/a/b/issues/7", pulls: [pull] };
  const revision = issueRevision(issue);
  const fix = { issue: 7, pull: 8, head, base: "main", files: spec.files, testFiles: [testFile], instructions: "补成员回归" };
  const retry = { ...fix, testFailureNote: "TypeScript 类型检查失败，使用仓库支持的接口" };
  let stored: Claim = { ...issue, pull, requestId: "approval", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    target: { branch: "feat/7-fixed", head, base: "main" }, observedReviewLink: true, observedIssueRevision: revision,
    delivery: { ...spec, baseRevision: "c".repeat(40) }, approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: revision,
      quality: { policy: 1, flowDigest: hash, batchDigest: hash } } };
  const original = repairFromApproval("a/b", stored, fix);
  assert.ok(original);
  assert.equal(repairFromApproval("a/b", stored, retry)?.id, original.id);
  const failure = { stage: "tests", reason: "check-failed" } as const;
  stored = { ...stored, failure, reviewFix: { from: head, state: "failed", repairId: original.id, testFiles: [testFile], testCheckFailed: true },
    reviewRepairs: [{ id: original.id, head, decision: "approved", at: 0, issue: 9 }] };
  let prepares = 0;
  const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], read: async () => issue, account: async () => "member",
    assign: async () => assert.fail(), delivery: { checkout: async () => assert.fail(), checkoutPublished: async () => {},
      find: async () => pull, publish: async () => assert.fail(), updatePublished: async () => assert.fail() } };
  const draft = { artifact: "issue-7-trial", sha256: hash };
  for (const [i, repair] of [retry, retry, { ...retry, failedDraft: draft }, { ...retry, failedDraft: draft }].entries()) {
    const dispatch = createIssueDispatch(tracker, { load: () => [stored], save(_id, value) { stored = value; return true; } },
      async () => "", () => true, 1, new Map(), { specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
        reviewFix: repair, async publishRepair(batch) {
          assert.deepEqual(batch, original.batch);
          return new Map([["REPAIR", { ...issue, number: 9 }]]);
        },
        async prepare({ spec, reviewTarget, failedReviewDraft }) {
          assert.deepEqual(spec.files, [...fix.files, testFile]);
          assert.match(spec.instructions, /TypeScript 类型检查失败/);
          assert.equal(reviewTarget?.head, head);
          assert.deepEqual(failedReviewDraft, i >= 2 ? { ...draft, testFiles: [testFile] } : undefined);
          prepares++;
          throw new IssueDeliveryFailed(failure);
        },
      });
    await dispatch.refresh();
    await setImmediate();
    await dispatch.close();
  }
  assert.equal(prepares, 2);
  assert.equal(stored.reviewFix?.retriedTests, true);
  assert.deepEqual(stored.reviewFix?.replayedDraft, draft);
  assert.equal(stored.reviewFix?.state, "failed");
});

test("恢复同一失败候选需要原提交、允许路径和补丁摘要匹配", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-failed-review-draft-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "issue-7-trial";
  const source = join(root, name, "source");
  await mkdir(join(source, "src"), { recursive: true });
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  git(source, "init", "--quiet");
  git(source, "config", "user.name", "fixture");
  git(source, "config", "user.email", "fixture@example.test");
  const file = "src/main.mts";
  const fixed = "export const value = 2;\n";
  await writeFile(join(source, file), "export const value = 1;\n");
  git(source, "add", file);
  git(source, "commit", "-qm", "baseline");
  const head = git(source, "rev-parse", "HEAD").trim();
  await writeFile(join(source, file), fixed);
  const sha256 = contentDigest(git(source, "diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "HEAD", "--"));
  for (const scenario of ["match", "wrong-digest", "outside-scope"] as const) {
    const work = join(root, scenario);
    await mkdir(work);
    const checkout = join(work, "source");
    git(root, "clone", "--quiet", source, checkout);
    const action = restoreFailedReviewDraft(root, work, checkout, 7, head,
      { artifact: name, sha256: scenario === "wrong-digest" ? "a".repeat(64) : sha256 },
      scenario === "outside-scope" ? [] : [file], 5000, new AbortController().signal);
    if (scenario === "match") {
      assert.deepEqual(await action, [file]);
      assert.equal(await readFile(join(checkout, file), "utf8"), fixed);
    } else await assert.rejects(action, scenario === "wrong-digest" ? /摘要不符/ : /超出原修改范围/);
  }
});

test("旧续修只有本次失败回执能证明测试失败，继承的诊断不能作为依据", () => {
  const audit = openActivityStore();
  const history = createDeliveryRecoveryHistory(audit.readBusinessDetails);
  const subject = "a/b#7";
  const from = "a".repeat(40);
  const repairId = "b".repeat(64);
  const failure = { stage: "tests", reason: "check-failed" } as const;
  const record = (action: string, diagnosed?: typeof failure) => audit.record({ kind: "github.issue", subject,
    details: { action, reviewFix: { from, repairId, state: "failed" }, ...(diagnosed ? { failure: diagnosed } : {}) } });
  try {
    assert.ok(record("review-fix-started", failure));
    assert.ok(record("review-fix-failed", failure));
    assert.equal(history.legacyReviewTestFailure(subject, from, repairId), false);
    assert.ok(record("review-fix-started"));
    assert.ok(record("review-fix-failed", failure));
    assert.equal(history.legacyReviewTestFailure(subject, from, repairId), true);
    assert.equal(history.legacyReviewTestFailure(subject, from, "c".repeat(64)), false);
  } finally { audit.close(); }
});

test("恢复原设备已测试的提交，拒绝补丁摘要和文件范围不匹配", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-checked-artifact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifact = join(root, "issue-7-a", "source");
  await mkdir(join(artifact, "src"), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  git(artifact, "init", "--quiet");
  git(artifact, "config", "user.name", "fixture");
  git(artifact, "config", "user.email", "fixture@example.test");
  const file = "src/main.mts";
  const before = "export const value = 1;\n";
  const after = "export const value = 2;\n";
  await writeFile(join(artifact, file), before);
  git(artifact, "add", file);
  git(artifact, "commit", "-qm", "baseline");
  const revision = git(artifact, "rev-parse", "HEAD");
  await writeFile(join(artifact, file), after);
  git(artifact, "commit", "-qam", "device patch");
  const head = git(artifact, "rev-parse", "HEAD");
  const patch = contentDigest(JSON.stringify([{ path: file, before: contentDigest(before), after: contentDigest(after), mode: 0o100644 }]));
  for (const mode of ["match", "wrong-patch", "outside-scope"] as const) {
    const checkout = join(root, mode);
    git(root, "clone", "--quiet", artifact, checkout);
    git(checkout, "switch", "--quiet", "--detach", revision);
    const result = recoverCheckedWorkspace(root, checkout, 7, head, revision, mode === "wrong-patch" ? "a".repeat(64) : patch,
      mode === "outside-scope" ? [] : [file], 5000, new AbortController().signal);
    if (mode === "match") {
      await result;
      assert.equal(git(checkout, "rev-parse", "HEAD"), head);
    } else await assert.rejects(result, mode === "wrong-patch" ? /补丁不一致/ : /超出原工单范围/);
  }
});

test("发布前读取失败后原测试提交跨重启保留，恢复时再次读取并只发布一次", async () => {
  const issue: IssueDetail = { number: 7, title: "发布恢复", body: "条件", url: "https://github.com/a/b/issues/7",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const head = "a".repeat(40);
  let row: Claim = { ...issue, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member",
    phase: "waiting", delivery: spec };
  let prepares = 0;
  let publishes = 0;
  let unavailable = false;
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "member", assign: async () => {}, candidates: async () => [],
    async read() { if (unavailable) throw Error("连接失败"); return issue; },
    delivery: { checkout: async () => assert.fail(), find: async () => undefined,
      async publish(actual) {
        assert.equal(actual.head, head);
        assert.equal(row.target?.head, head);
        publishes++;
        return { number: 8, state: "OPEN", url: "https://github.com/a/b/pull/8" };
      },
    },
  };
  const service = () => createIssueDispatch(tracker, { load: () => [row], save(_id, value) { row = value; return true; } },
    async () => "", () => true, 1, new Map(), { specs: new Map([[7, spec]]), pollMs: 60_000,
      async prepare(input) {
        prepares++;
        unavailable = true;
        return { workspace: "fixture", branch: input.branch, base: "main", head, checked: { head, passingTests: ["[AC-1] 回执"] } };
      } });
  const first = service();
  await first.refresh();
  await setImmediate();
  await first.close();
  assert.equal(row.phase, "readyToPublish");
  assert.equal(row.prepared?.head, head);
  assert.equal(publishes, 0);
  unavailable = false;
  const restarted = service();
  for (let attempt = 0; attempt < 2; attempt++) {
    await restarted.refresh();
    await setImmediate();
  }
  await restarted.close();
  assert.equal(prepares, 1);
  assert.equal(publishes, 1);
  assert.equal((row as Claim).phase, "submitted");
});

test("恢复待发布提交时拒绝已失效的原规划授权", async () => {
  const head = "a".repeat(40);
  const issue: IssueDetail = { number: 7, title: "发布恢复", body: "条件", url: "https://github.com/a/b/issues/7",
    state: "OPEN", assignees: ["member"], pulls: [] };
  let claim: Claim = { ...issue, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member",
    phase: "readyToPublish", delivery: { ...spec, baseRevision: "b".repeat(40) },
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue),
      quality: { policy: 1, flowDigest: "c".repeat(64), batchDigest: "d".repeat(64) } },
    prepared: { workspace: "test", branch: "feat/7-existing", base: "main", head } };
  const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], read: async () => issue,
    account: async () => "member", assign: async () => {}, delivery: { checkout: async () => assert.fail(),
      find: async () => undefined, publish: async () => assert.fail("不能使用已失效的批准发布") } };
  const service = createIssueDispatch(tracker, { load: () => [claim], save(_id, value) { claim = value; return true; } },
    async () => "", () => true, 1, new Map(), { specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
      prepare: async () => assert.fail(), reviewScopeCurrent: () => false });
  await service.refresh();
  await setImmediate();
  await service.close();
  assert.equal(claim.phase, "uncertain");
  assert.equal(claim.target, undefined);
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

test("同一个 PR 合并后仍能复核合并前的差异", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-pr-comparison-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "--template=", "--initial-branch=main");
  await writeFile(join(workspace, "file.txt"), "开始\n");
  git("add", "file.txt");
  git("commit", "-qm", "baseline");
  const initial = git("rev-parse", "HEAD");
  git("switch", "-qc", "feat/review");
  await writeFile(join(workspace, "file.txt"), "本批交付\n");
  git("commit", "-qam", "implement feature");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/2/head", head);
  git("switch", "-q", "main");
  await writeFile(join(workspace, "unrelated.txt"), "独立改动\n");
  git("add", "unrelated.txt");
  git("commit", "-qm", "advance target branch");
  let base = git("rev-parse", "HEAD");
  let merge: string | null = null;
  const repo = "example/repo";
  const publisher = createGitHubDelivery(repo, async ([endpoint]) => {
    assert.equal(endpoint, `repos/${repo}/pulls/2`);
    return JSON.stringify({ head: { sha: head, repo: { full_name: repo } }, base: { sha: base, repo: { full_name: repo } },
      merged: merge !== null, merge_commit_sha: merge });
  }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(workspace)}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
  const pull = { number: 2, state: "OPEN", head, url: `https://github.com/${repo}/pull/2` };
  assert.ok(publisher.reviewChanges);
  const signal = AbortSignal.timeout(10_000);
  const before = await publisher.reviewChanges(pull, signal);
  assert.equal(before.mergeBase, initial);
  assert.deepEqual(before.files.map(file => file.path), ["file.txt"]);
  await t.test("PR 复核接受配置的精确差异字节上限，超出时拒绝", async t => {
    const original = process.env;
    t.after(() => { process.env = original; });
    const bytes = before.files.reduce((sum, file) => sum + Buffer.byteLength(file.path) + Buffer.byteLength(file.diff), 0);
    process.env = { ...original, SOULFLOW_GITHUB_PR_DIFF_MAX_BYTES: String(bytes) };
    assert.ok(publisher.reviewChanges);
    assert.deepEqual(await publisher.reviewChanges(pull, AbortSignal.timeout(10_000)), before);
    process.env.SOULFLOW_GITHUB_PR_DIFF_MAX_BYTES = String(bytes - 1);
    await assert.rejects(publisher.reviewChanges(pull, AbortSignal.timeout(10_000)), /PR 差异超出完整复核范围/);
  });
  git("merge", "--no-ff", "--no-edit", "feat/review");
  merge = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "advance after merge");
  base = git("rev-parse", "HEAD");
  await assert.rejects(publisher.reviewChanges(pull, signal), /PR 提交或关联仓库已变化/);
  assert.deepEqual(await publisher.reviewChanges({ ...pull, state: "MERGED", mergeCommit: merge }, signal), before);
});

test("实际通过的验收测试回执去重，排除跳过的用例和汇总行", async t => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, ["--test-reporter=tap", "--input-type=module", "-e", `
    import { describe, it, test } from "node:test";
    test("[AC-1] 撤销后重连被拒绝", () => {});
    test("[AC-1] 撤销后重连被拒绝", () => {});
    test.skip("[AC-2] 同一工单只创建一次", () => {});
    test.todo("[AC-3] 返回版本");
    test("普通测试", () => {});
    describe("[AC-4] 套件没有通过的子用例", () => {
      it.skip("[AC-5] 未验证的子用例", () => {});
    });
    describe("[AC-6] 套件名不能给无关用例赋予编号", () => {
      describe("嵌套套件", () => {
        it("[AC-7] 嵌套验收检查已通过", () => {});
        it("无关用例", () => {});
      });
    });
    test("[AC-8] 父测试没有通过的子用例", async t => {
      await t.test("跳过的子用例", { skip: true }, () => {});
    });
  `], { encoding: "utf8", env });
  assert.match(output, /ok \d+ - \[AC-4\] 套件没有通过的子用例/);
  assert.match(output, /ok \d+ - \[AC-8\] 父测试没有通过的子用例/);
  assert.deepEqual(passingAcceptanceTests(output), ["[AC-1] 撤销后重连被拒绝", "[AC-7] 嵌套验收检查已通过"]);
  const directory = await mkdtemp(join(tmpdir(), "souflow-test-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const empty = join(directory, "AC-9-empty.test.mjs");
  await writeFile(empty, "export const noTests = true;");
  const fileSummary = execFileSync(process.execPath, ["--test", "--test-reporter=tap", empty], { encoding: "utf8", env });
  assert.match(fileSummary, /ok \d+ - .*AC-9-empty\.test\.mjs/);
  assert.deepEqual(passingAcceptanceTests(fileSummary), []);
});

test("隔离检查保留 TAP 回执，自选报告格式的子测试不受影响", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-check-reporter-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  // 子进程可以重设旧版脚本使用的变量，外层仍须调用自己选定的 Node。
  await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: {
    check: "SOUFLOW_CHECK_NODE=/does-not-exist npm test", test: "node --test",
  } }));
  await writeFile(join(workspace, "receipt.test.mjs"), `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { test } from "node:test";
    test("[AC-1] 保留测试回执", () => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const output = execFileSync(process.execPath, ["--test-reporter=tap", "--input-type=module", "-e",
        "import { test } from 'node:test'; test('child', () => {});"], { env, encoding: "utf8" });
      assert.match(output, /ok 1 - child/);
    });
    test.skip("[AC-2] 此项跳过", () => {});
  `);
  const script = fileURLToPath(new URL("../src/execution/isolated-issue-check.sh", import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync("sh", [script], { cwd: workspace, encoding: "utf8", env });
  assert.match(output, /TAP version/);
  assert.deepEqual(passingAcceptanceTests(output), ["[AC-1] 保留测试回执"]);
});

test("交付复核按当前头和工单版本保存，旧提交回执保留为历史", async () => {
  const originalHead = "a".repeat(40);
  const nextHead = "b".repeat(40);
  const hash = "c".repeat(64);
  const mergeBase = "d".repeat(40);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const initialPull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head: originalHead, baseName: "main" };
  const issue: IssueDetail = { number: 47, title: "核对重连", body: "保存重连状态", url: "https://github.com/a/b/issues/47",
    state: "OPEN", assignees: ["member"], pulls: [initialPull] };
  let remotePull = initialPull;
  let body = issue.body;
  let linked = true;
  let scopeCurrent = true;
  let networkFailure = false;
  let stored: Claim = { ...issue, pull: initialPull, target: { branch: "feat/47-123456789abc", head: originalHead },
    requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue), quality } };
  const tracker: DeliveryTracker = {
    repo: "a/b", candidates: async () => [], account: async () => "member", assign: async () => assert.fail(),
    read: async () => ({ ...issue, body, pulls: linked ? [remotePull] : [] }),
    delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(), find: async () => remotePull,
      reviewChanges: async () => assert.fail("测试只替换复核器") },
  };
  const seen: string[] = [];
  const open = () => createIssueDispatch(tracker, { load: () => [stored], save(_id, item) { stored = structuredClone(item); return true; } },
    async () => assert.fail(), () => true, 1, new Map(), {
      specs: new Map(), conversation: true, pollMs: 60_000, prepare: async () => assert.fail(),
      reviewScopeCurrent: () => scopeCurrent,
      async review(claim) {
        const head = claim.pull?.head;
        assert.ok(head);
        seen.push(head);
        if (networkFailure) throw Error("临时网络失败");
        return { packetId: head, key: { repo: tracker.repo, issue: issue.number, issueRevision: issueRevision(issue), pull: initialPull.number,
          head, mergeBase, plan: { id: "plan", version: 1, quality } }, ...(head === originalHead ? {
          status: "block" as const, implementation: { status: "block" as const, summary: "缺少失败测试", evidence: [] },
          requirements: { criteria: [] },
        } : { status: "incomplete" as const }) };
      },
    });
  const run = async (service: ReturnType<typeof open>) => {
    await service.refresh();
    await setImmediate();
    assert.deepEqual(service.reviewStatus("flow", "other"), []);
    return service.reviewStatus("flow", "member")[0];
  };
  const first = open();
  try { assert.deepEqual((await run(first))?.reviews.map(item => [item.status, item.current]), [["block", true]]); }
  finally { await first.close(); }
  const restored = open();
  try {
    await run(restored);
    assert.deepEqual(seen, [originalHead]);
    scopeCurrent = false;
    assert.equal(restored.reviewStatus("flow", "member")[0]?.reviews[0]?.current, false);
    scopeCurrent = true;
    linked = false;
    assert.equal((await run(restored))?.reviews[0]?.current, false);
    linked = true;
    remotePull = { ...initialPull, head: nextHead };
    networkFailure = true;
    assert.equal((await run(restored))?.unavailable, true);
    networkFailure = false;
    assert.deepEqual((await run(restored))?.reviews.map(item => [item.status, item.current]), [["block", false], ["incomplete", true]]);
    body = "已经修改过的工单";
    const updated = await run(restored);
    assert.equal(updated?.unavailable, true);
    assert.equal(updated?.reviews.some(item => item.current), false);
    assert.deepEqual(seen, [originalHead, nextHead, nextHead]);
  } finally { await restored.close(); }
});

test("超长复核阻塞保留完整结论，禁止只授权部分修复", () => {
  const head = "a".repeat(40);
  const hash = "b".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const pull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const issue: IssueDetail = { number: 47, url: "https://github.com/a/b/issues/47", title: "交付", body: "检查所有验收",
    assignees: ["member"], pulls: [pull], state: "OPEN" };
  const revision = issueRevision(issue);
  const claim: Claim = { ...issue, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    target: { branch: "feat/47-original", head }, delivery: { ...spec, baseRevision: head },
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality } };
  const finding = { status: "block" as const, summary: "独立阻塞".repeat(120), evidence: [] };
  const result = repairFromReceipt("a/b", claim, {
    packetId: hash, key: { repo: "a/b", issue: 47, issueRevision: revision, pull: 53, head,
      mergeBase: head, plan: { id: "plan", version: 1, quality } },
    status: "block", implementation: finding,
    requirements: { criteria: Array.from({ length: 10 }, (_, index) => ({ ...finding, criterion: `AC-${index + 1}` })) },
  });
  assert.deepEqual(result, { reason: "复核问题超过单次续修的内容限制。请核对完整复核记录。" });
});

test("批准关联修复后安全回读建单结果，只续修同一 PR 并复核最新提交", async () => {
  const head = "a".repeat(40);
  const revised = "b".repeat(40);
  const mergeBase = "c".repeat(40);
  const hash = "d".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  let pull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const original: IssueDetail = { number: 47, url: "https://github.com/a/b/issues/47", state: "OPEN", title: "重连时保存审计",
    body: "两次存储失败后只产生一条审计。", assignees: ["member"], pulls: [pull] };
  const revision = issueRevision(original);
  const writes: string[] = [];
  let accountReads = 0;
  let prepareAttempts = 0;
  let publishedRepair: IssueDetail | undefined;
  const rows = new Map<string, IssuePublication>();
  let stored: Claim = { ...original, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    target: { branch: "feat/47-original", head, base: "main" }, delivery: { ...spec, baseRevision: mergeBase },
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality } };
  const testFiles = ["tests/receipt.test.mts", "tests/dispatch.test.mts"];
  stored.sourceRefresh = { revision: mergeBase, state: "passed", amendmentId: "amendment" };
  stored.prePrAmendments = [{ id: "amendment", actor: "member", flowId: "flow", requestId: "approved", issue: 47,
    version: 1, issueRevision: revision, attemptId: "worker", blockedRevision: head, revision: mergeBase,
    testFiles, validation: [], approvedAt: 1 }];
  assert.deepEqual(approvedRepairFiles({ ...stored, claimedBy: "other" }), spec.files);
  assert.deepEqual(approvedRepairFiles({ ...stored, sourceRefresh: { ...stored.sourceRefresh, state: "blocked" } }), spec.files);
  assert.deepEqual(approvedRepairFiles({ ...stored, sourceRefresh: { ...stored.sourceRefresh, amendmentId: "other" } }), spec.files);
  const tracker: DeliveryTracker = {
    repo: "a/b", candidates: async () => [],
    async account() { return ++accountReads === 2 ? "other-account" : "member"; },
    assign: async () => assert.fail("续修沿用原工单和原 PR"),
    async read(number) {
      if (number === original.number) return { ...original, pulls: [pull] };
      assert.equal(number, publishedRepair?.number);
      assert.ok(publishedRepair);
      return publishedRepair;
    },
    creation: {
      async create({ title, body }, account) {
        assert.equal(account, "member");
        writes.push("创建修复单");
        publishedRepair = { number: 66, url: "https://github.com/a/b/issues/66", title, body, state: "OPEN", assignees: [], pulls: [] };
        throw Error("GitHub 建单后响应断开。");
      },
      async findCreated(marker) { return publishedRepair?.body.split("\n").includes(marker) ? [publishedRepair.number] : []; },
    },
    delivery: {
      checkout: async () => assert.fail(), publish: async () => assert.fail("不得创建新 PR"),
      checkoutPublished: async () => assert.fail("测试使用固定工作区"),
      find: async () => pull, reviewChanges: async () => assert.fail("测试使用已核对的复核回执"),
      async updatePublished({ from, head: proposed, pull: number }) {
        assert.equal(from, head);
        assert.equal(number, 53);
        writes.push("更新原 PR");
        pull = { ...pull, head: proposed };
        return pull;
      },
    },
  };
  const reviewed: string[] = [];
  const candidatePatch = "diff --git a/src/main.mts b/src/main.mts\n";
  const open = () => createIssueDispatch(tracker, { load: () => [stored], save(_key, value) { stored = structuredClone(value); return true; } },
    async () => assert.fail(), () => true, 1, new Map([["member", tracker]]), {
      specs: new Map(), conversation: true, pollMs: 60_000,
      publishRepair: createPlannedIssuePublication({ load: () => [...rows.values()], save(key, value) { rows.set(key, value); return true; } }),
      async prepare({ reviewTarget, spec: fix, number, branch, previousCandidate, previousFailure }) {
        assert.deepEqual(reviewTarget, { branch: "feat/47-original", head, base: "main" });
        assert.equal(number, 47);
        assert.deepEqual(fix.files, [...spec.files, ...testFiles]);
        assert.match(fix.instructions, /两次数据库写入失败/);
        assert.equal(stored.reviewRepairs?.[0]?.issue, 66);
        prepareAttempts++;
        if (prepareAttempts === 1) {
          throw new IssueDeliveryFailed({ stage: "tests", reason: "check-failed",
            isolation: { step: "quality", outcome: "exit", exitCode: 2, diagnostics: ["tests/main.test.mts:4:2 TS2322"] },
            candidateDigest: hash, candidateFiles: [{ path: "src/main.mts", before: "e".repeat(64), after: "f".repeat(64), mode: 0o100644 },
            ], candidatePatch, candidatePatchDigest: contentDigest(candidatePatch) });
        }
        assert.deepEqual(previousFailure?.isolation?.diagnostics, ["tests/main.test.mts:4:2 TS2322"]);
        assert.doesNotMatch(fix.instructions, /diff --git/);
        assert.deepEqual(previousCandidate, { patch: candidatePatch, sha256: contentDigest(candidatePatch) });
        writes.push("开发并测试");
        return { workspace: "fixture", branch, base: "main", head: revised, checked: { head: revised, passingTests: ["[AC-1] 只记一条"] } };
      },
      async review(claim) {
        const current = claim.pull?.head;
        assert.ok(current);
        reviewed.push(current);
        const blocked = current === head;
        return {
          packetId: hash, key: { repo: "a/b", issue: 47, issueRevision: revision, pull: 53, head: current,
            mergeBase, plan: { id: "plan", version: 1, quality } }, status: blocked ? "block" : "pass",
          implementation: { status: blocked ? "block" : "pass", summary: "核对连续两次数据库写入失败", evidence: [] },
          requirements: { criteria: [] },
        };
      },
    });
  const first = open();
  try {
    await first.refresh();
    await setImmediate();
    const card = first.repairCards("member")[0];
    assert.ok(card);
    assert.match(card.prompt, /原工单 #47 · 原 PR #53/);
    assert.ok(card.prompt.includes(`允许修改 ${[...spec.files, ...testFiles].join("、")}`));
    assert.deepEqual(first.repairCards("other"), []);
    const answer = { authorization: "授权创建修复 Issue 并续修" };
    assert.equal(first.answerRepair(card.id, "other", answer), 409);
    assert.equal(first.answerRepair(card.id, "member", { authorization: "允许改所有文件" }), 422);
    assert.deepEqual(writes, []);
    assert.equal(first.answerRepair(card.id, "member", answer), 200);
    assert.equal(first.answerRepair(card.id, "member", answer), 409);
    await setImmediate();
    assert.deepEqual(writes, []);
    assert.equal(rows.size, 0);
    assert.equal(stored.reviewFix?.state, "failed");
    await first.refresh();
    await setImmediate();
    assert.deepEqual(writes, ["创建修复单"]);
    assert.equal(stored.reviewFix?.state, "failed");
  } finally { await first.close(); }
  const restored = open();
  try {
    assert.deepEqual(restored.repairCards("member"), []);
    await restored.refresh();
    await setImmediate();
    for (let attempt = 0; String(stored.reviewFix?.state) !== "complete" && attempt < 10; attempt++) await setImmediate();
    assert.deepEqual(writes, ["创建修复单", "开发并测试", "更新原 PR"]);
    assert.equal(prepareAttempts, 2);
    assert.equal(stored.reviewFix?.retriedTests, true);
    assert.match(publishedRepair?.body ?? "", /原工单 #47 · 原 PR #53/);
    await restored.refresh();
    await setImmediate();
    const result = restored.reviewStatus("flow", "member")[0];
    assert.deepEqual(result?.reviews.map(receipt => [receipt.key.head, receipt.status, receipt.current]), [
      [head, "block", false], [revised, "pass", true],
    ]);
    assert.deepEqual(result?.repairs, [{ head, issue: 66, completedHead: revised, state: "complete", url: "https://github.com/a/b/issues/66" }]);
    assert.deepEqual(reviewed, [head, revised]);
  } finally { await restored.close(); }
});

test("已关联修复 Issue 的执行失败没有候选补丁时，刷新不会重复开工", async () => {
  const head = "a".repeat(40);
  const hash = "d".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const pull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const issue: IssueDetail = { number: 47, url: "https://github.com/a/b/issues/47", title: "交付", body: "验收",
    state: "OPEN", assignees: ["member"], pulls: [pull] };
  const revision = issueRevision(issue);
  const approval = { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality };
  const receipt = { packetId: hash, key: { repo: "a/b", issue: 47, issueRevision: revision, pull: 53, head,
    mergeBase: head, plan: { id: "plan", version: 1, quality } }, status: "block" as const,
    implementation: { status: "block" as const, summary: "实现失败", evidence: [] }, requirements: { criteria: [] } };
  const reviewObservation = JSON.stringify([pull.number, pull.head, pull.baseName, approval, revision, true, undefined]);
  const original: Claim = { ...issue, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    target: { branch: "feat/47-original", head, base: "main" }, delivery: { ...spec, baseRevision: head }, approval,
    observedIssueRevision: revision, observedReviewLink: true, deliveryReviews: [{ observed: reviewObservation, receipt }] };
  const proposed = repairFromReceipt("a/b", original, receipt);
  assert.ok(proposed && "fix" in proposed);
  let stored: Claim = { ...original, reviewRepairs: [{ id: proposed.id, head, decision: "approved", at: 1, issue: 66 }],
    reviewFix: { from: head, state: "failed", repairId: proposed.id }, failure: { stage: "dependencies", reason: "unavailable" } };
  let starts = 0;
  const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], read: async () => issue, account: async () => "member",
    assign: async () => assert.fail("续修不能重新认领"), delivery: { checkout: async () => assert.fail(),
      find: async () => pull, publish: async () => assert.fail(), checkoutPublished: async () => assert.fail(),
      updatePublished: async () => assert.fail() } };
  const dispatch = createIssueDispatch(tracker, { load: () => [stored], save(_key, value) { stored = structuredClone(value); return true; } },
    async () => assert.fail(), () => true, 1, new Map([['member', tracker]]), {
      specs: new Map(), conversation: true, pollMs: 60_000,
      publishRepair: async () => { starts++; return new Map(); },
      async prepare() { starts++; throw new Error("不应重试失败修复"); },
    });
  try {
    for (let attempt = 0; attempt < 3; attempt++) { await dispatch.refresh(); await setImmediate(); }
    assert.equal(starts, 0);
    assert.equal(stored.reviewFix?.state, "failed");
  } finally { await dispatch.close(); }
});

test("复核执行位释放后继续检查已合并的工单", async () => {
  const head = "a".repeat(40);
  const hash = "b".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const claims = [47, 48].map(number => {
    const pull: IssuePull = { number: number + 10, url: `https://github.com/a/b/pull/${number + 10}`, state: "MERGED", ci: "SUCCESS", head };
    const issue: IssueDetail = { number, title: `工单 ${number}`, body: "已完成", url: `https://github.com/a/b/issues/${number}`,
      assignees: ["member"], pulls: [pull], state: "CLOSED" };
    const claim: Claim = { ...issue, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
      target: { branch: `feat/${number}-123456789abc`, head },
      approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue), quality } };
    return { issue, pull, claim };
  });
  let releaseFirst = () => {};
  const firstSlot = new Promise<void>(resolve => { releaseFirst = resolve; });
  const reviewed: number[] = [];
  const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], account: async () => "member", assign: async () => assert.fail(),
    async read(number) {
      const item = claims.find(input => input.issue.number === number);
      assert.ok(item);
      return item.issue;
    }, delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(),
      find: async (_branch, _head, pull) => claims.find(input => input.pull.number === pull)?.pull,
      reviewChanges: async () => assert.fail() },
  };
  const service = createIssueDispatch(tracker, { load: () => claims.map(item => item.claim), save: () => true },
    async () => assert.fail(), () => true, 1, new Map(), {
      specs: new Map(), conversation: true, pollMs: 60_000, prepare: async () => assert.fail(),
      async review(claim) {
        reviewed.push(claim.number);
        if (reviewed.length === 1) await firstSlot;
        return { packetId: String(claim.number), key: { repo: tracker.repo, issue: claim.number,
          issueRevision: claim.approval?.issueRevision ?? "", pull: claim.pull?.number ?? 0, head, mergeBase: head,
          plan: { id: "plan", version: 1, quality } }, status: "block", implementation: { status: "block", summary: "待补", evidence: [] },
          requirements: { criteria: [] } };
      },
    });
  try {
    await service.refresh();
    assert.deepEqual(reviewed, [47]);
    releaseFirst();
    await setImmediate();
    await service.refresh();
    assert.deepEqual(reviewed, [47, 48]);
  } finally { releaseFirst(); await service.close(); }
});

test("续修沿用批准范围和现有 PR，推送响应丢失时只回读", async t => {
  const head = "b".repeat(40);
  const next = "c".repeat(40);
  const hash = "d".repeat(64);
  const branch = "feat/47-123456789abc";
  const initialPull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const issue: IssueDetail = { number: 47, title: "核对重连", body: "保存重连状态", url: "https://github.com/a/b/issues/47",
    state: "OPEN", assignees: ["member"], pulls: [initialPull] };
  for (const scenario of ["success", "changed-head", "scope", "interrupted-publish", "changed-base", "retargeted-before"] as const) {
    await t.test(scenario, async () => {
      let remotePull = { ...initialPull };
      let stored: Claim = { ...issue, pull: initialPull, target: { branch, head }, requestId: "authorized",
        claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
        delivery: { ...spec, baseRevision: "a".repeat(40) },
        approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue),
          quality: { policy: 1, flowDigest: hash, batchDigest: hash } } };
      if (scenario === "changed-head") remotePull.head = next;
      if (scenario === "retargeted-before") remotePull.baseName = "other";
      let prepares = 0;
      let pushes = 0;
      const events: string[] = [];
      const tracker: DeliveryTracker = {
        repo: "a/b", account: async () => "member", candidates: async () => [], read: async () => ({ ...issue, pulls: [remotePull] }),
        assign: async () => assert.fail("不可重新认领"),
        delivery: {
          checkout: async () => assert.fail("不用真实工作区"), checkoutPublished: async () => {},
          publish: async () => assert.fail("不可创建新 PR"),
          find: async () => structuredClone(remotePull),
          updatePublished: async input => {
            assert.equal(input.from, head);
            assert.equal(input.head, next);
            assert.equal(input.pull, 53);
            pushes++;
            if (scenario === "interrupted-publish") throw Error("响应丢失");
            if (scenario === "changed-base") {
              remotePull = { ...remotePull, head: next, baseName: "other" };
              throw Error("目标分支已变化");
            }
            remotePull = { ...remotePull, head: next };
            return structuredClone(remotePull);
          },
        },
      };
      const open = () => createIssueDispatch(tracker, {
        load: () => [structuredClone(stored)],
        save(_id, item, event) {
          stored = structuredClone(item);
          if (event?.details && "action" in event.details) events.push(String(event.details.action));
          return true;
        },
      }, async () => assert.fail(), () => true, 1, new Map(), {
        specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
        reviewFix: { issue: 47, pull: 53, head, base: "main", instructions: "仅修评审",
          files: scenario === "scope" ? ["src/other.mts"] : [...spec.files] },
        async prepare(input) {
          prepares++;
          assert.deepEqual(input.reviewTarget, { branch, head, base: "main" });
          assert.equal(input.flowId, "flow");
          assert.deepEqual(input.spec.files, spec.files);
          return { workspace: "fixture", base: "main", branch, head: next };
        },
      });
      const run = async (rounds: number) => {
        const instance = open();
        try {
          for (let i = 0; i < rounds; i++) {
            await instance.refresh();
            await setImmediate();
          }
        } finally { await instance.close(); }
      };
      await run(2);
      if (scenario === "interrupted-publish") {
        assert.equal(stored.reviewFix?.state, "publishing");
        assert.equal(stored.target?.head, head);
        remotePull = { ...remotePull, head: next };
      }
      await run(2);
      const completed = scenario === "success" || scenario === "interrupted-publish";
      assert.equal(prepares, Number(completed || scenario === "changed-base"));
      assert.equal(pushes, Number(completed || scenario === "changed-base"));
      assert.equal(events.filter(action => action === "review-fix-published").length, Number(completed));
      if (completed) {
        assert.equal(stored.reviewFix?.state, "complete");
        assert.equal(stored.target?.head, next);
        assert.equal(stored.pull?.number, 53);
      }
      if (scenario === "changed-base") assert.equal(stored.reviewFix?.state, "publishing");
    });
  }
});

test("交付失败留存可用诊断，仅在原授权内重试一次", async t => {
  const hash = "a".repeat(64);
  const baseRevision = "b".repeat(40);
  const issue: IssueDetail = { number: 7, title: "修复回执", body: "保留批准范围。", url: "https://github.com/a/b/issues/7",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const first: Claim = { ...issue, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member",
    phase: "waiting", delivery: { ...spec, baseRevision }, approval: { flowId: "flow", planId: "plan", version: 1,
      issueRevision: issueRevision(issue), quality: { policy: 1, flowDigest: hash, batchDigest: hash } } };

  for (const scenario of ["normal", "legacy", "scope", "reassigned", "changed", "linked", "published", "unconfigured", "worker-recheck-failed",
    "old-format", "old-format-unconfigured", "new-format"] as const) {
    await t.test(scenario, async sub => {
      const directory = await mkdtemp(join(tmpdir(), "souflow-delivery-retry-"));
      sub.after(() => rm(directory, { recursive: true, force: true }));
      const path = join(directory, "audit.sqlite");
      let stored = structuredClone(first);
      if (scenario !== "normal" && scenario !== "scope" && scenario !== "worker-recheck-failed") stored.phase = "deliveryFailed";
      if (scenario === "published") stored.target = { branch: "feat/7-existing", head: baseRevision };
      if (scenario.includes("format")) {
        stored.retryCount = 1;
        stored.failure = { stage: "patch", reason: "format", ...(scenario === "new-format" ? { patchIssue: { code: "edit-count" } } : {}) };
      }
      const seed = openActivityStore(path);
      assert.ok(seed.checkpoint<Claim>("github-issues:a/b").save("7", stored));
      seed.close();
      const observed = structuredClone(issue);
      if (scenario === "reassigned") observed.assignees = ["another"];
      if (scenario === "changed") observed.body = "工单被重新编辑。";
      if (scenario === "linked") observed.pulls = [{ number: 8, state: "OPEN", url: "https://github.com/a/b/pull/8" }];
      let retries = 0;
      const attempts: (DeliveryFailure | undefined)[] = [];
      let published = 0;
      const tracker: DeliveryTracker = {
        repo: "a/b", candidates: async () => [], read: async () => structuredClone(observed), account: async () => "member",
        assign: async () => assert.fail("不能再次改动 GitHub 负责人"),
        delivery: {
          checkout: async () => assert.fail("调度测试不需要真实工作区"), find: async () => undefined,
          publish: async () => { published++; return { number: 9, state: "OPEN", url: "https://github.com/a/b/pull/9" }; },
        },
      };
      const run = async () => {
        const audit = openActivityStore(path);
        const checkpoint = audit.checkpoint<Claim>("github-issues:a/b");
        const dispatch = createIssueDispatch(tracker, checkpoint, async () => assert.fail("不能改走另一类派发"),
          audit.record, 1, new Map([["member", tracker]]), {
            specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
            ...(scenario === "worker-recheck-failed" ? { hasWorkerAttempt: () => true } : {}),
            ...(!scenario.includes("unconfigured") ? { recoverFailedIssue: 7 } : {}),
            async prepare(input) {
              attempts.push(input.previousFailure);
              assert.deepEqual(input.spec, first.delivery);
              if (scenario === "old-format") {
                input.repairing?.({ code: "edit-count", count: 17 });
                throw new IssueDeliveryFailed({ stage: "patch", reason: "format", patchIssue: { code: "edit-count", count: 17 } });
              }
              if (scenario === "worker-recheck-failed") throw new IssueDeliveryFailed({ stage: "tests", reason: "check-failed" });
              if (scenario !== "legacy") throw new IssueDeliveryFailed({ stage: "patch", reason: scenario === "scope" ? "scope" : "match" });
              return { workspace: "fixture", branch: input.branch, base: baseRevision, head: "c".repeat(40) };
            },
          });
        try {
          for (let i = 0; i < 3; i++) {
            await dispatch.refresh();
            await setImmediate();
          }
        } finally {
          await dispatch.close();
          const [current] = checkpoint.load();
          assert.ok(current);
          stored = current;
          retries = audit.report(1).recent.filter(event => (event.details as { action?: string } | null)?.action === "retry-queued").length;
          audit.close();
        }
      };
      await run();
      await run();
      assert.deepEqual(attempts, scenario === "normal" ? [undefined, { stage: "patch", reason: "match" }]
        : scenario === "worker-recheck-failed" ? [undefined]
        : scenario === "legacy" ? [{ stage: "legacy", reason: "unavailable" }] : scenario === "scope" ? [undefined]
        : scenario === "old-format" ? [{ stage: "patch", reason: "format" }] : []);
      assert.equal(published, scenario === "legacy" ? 1 : 0);
      if (scenario === "normal") assert.deepEqual(stored.failure, { stage: "patch", reason: "match" });
      if (scenario === "old-format") {
        assert.equal(stored.retryCount, 2);
        const audit = openActivityStore(path);
        try {
          const recent = audit.report(1).recent.map(event => event.details as { action?: string; patchCheck?: unknown } | null);
          assert.equal(recent.filter(details => details?.action === "patch-recovery-queued").length, 1);
          assert.deepEqual(recent.find(details => details?.action === "patch-repair")?.patchCheck, { code: "edit-count", count: 17 });
        } finally { audit.close(); }
      }
      assert.equal(retries, ["normal", "legacy", "reassigned", "changed", "linked"].includes(scenario) ? 1 : 0);
    });
  }
});

test("确有设备失败回执的已授权工单只重试一次，仍复核授权和 GitHub 状态", async t => {
  const baseRevision = "b".repeat(40);
  const quality = { policy: 1, flowDigest: "c".repeat(64), batchDigest: "d".repeat(64) };
  const issue: IssueDetail = { number: 7, title: "恢复派发", body: "原工单", url: "https://github.com/a/b/issues/7",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const approval = { flowId: "flow", planId: "plan", version: 4, issueRevision: issueRevision(issue), quality };
  for (const scenario of ["old", "current", "restart-before-failure-save", "restart-without-receipt", "missing-receipt",
    "stale-approval", "changed-issue", "linked-pr", "already-pushed", "recovery-configured", "recovery-other-attempt",
    "recovery-previous-attempt", "recovery-codex-failure", "recovery-diagnostics", "recovery-exhausted", "evidence-without-recovery-config"] as const) {
    await t.test(scenario, async () => {
      const events: { action?: string; workerAttempt?: string }[] = [];
      let prepares = 0;
      let stored: Claim = { ...issue, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member",
        phase: scenario === "current" ? "waiting" : scenario.startsWith("restart-") || scenario === "evidence-without-recovery-config" ? "developing" : "uncertain",
        delivery: { ...spec, baseRevision }, approval,
        ...(!scenario.startsWith("restart-") && scenario !== "evidence-without-recovery-config"
          ? { failure: { stage: "preflight", reason: "unavailable" } } : {}),
        ...(scenario === "already-pushed" ? { target: { branch: "feat/7-existing", head: baseRevision } } : {}) };
      const observed = structuredClone(issue);
      if (scenario === "changed-issue") observed.body = "另一个版本";
      if (scenario === "linked-pr") observed.pulls = [{ number: 9, state: "OPEN", url: "https://github.com/a/b/pull/9" }];
      if (scenario.startsWith("recovery-")) stored = { ...stored, phase: "deliveryFailed",
        retryCount: scenario === "recovery-exhausted" ? 2 : 1,
        retriedWorkerAttempt: scenario === "recovery-previous-attempt" ? "confirmed-attempt" : "first-attempt",
        failure: { stage: "device", reason: "device-failed", workerStage: scenario === "recovery-codex-failure" ? "codex" : "tests",
          ...(scenario === "recovery-diagnostics" || scenario === "recovery-exhausted" ? { isolation: { step: "quality" as const, outcome: "exit" as const,
            exitCode: 2, diagnostics: ["src/example.mts:3:4 TS2322"] },
            candidateDigest: contentDigest("candidate") } : {}) } };
      const tracker: DeliveryTracker = {
        repo: "a/b", candidates: async () => [], read: async () => observed, account: async () => "member", assign: async () => {},
        delivery: { checkout: async () => ({ base: "main", author: "fixture", email: "fixture@example.test" }), find: async () => undefined,
          publish: async () => { assert.fail("失败的执行不能发布"); } },
      };
      for (let restart = 0; restart < 2; restart++) {
        const dispatch = createIssueDispatch(tracker, { load: () => [stored], save(_id, next, event) {
          stored = next;
          if (event) events.push(event.details as typeof events[number]);
          return true;
        } }, async () => "", () => true, 2, new Map(), {
          specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
          ...(scenario.startsWith("recovery-") || scenario === "restart-before-failure-save" ? { recoverDeviceTestAttempts:
            new Set([scenario === "recovery-other-attempt" ? "different-attempt" : "confirmed-attempt"]) } : {}),
          reviewScopeCurrent: () => scenario !== "stale-approval",
          failedWorkerAttempt(scope) {
            assert.deepEqual(scope, { repo: "a/b", issue: 7, issueRevision: approval.issueRevision,
              plan: { flowId: "flow", version: 4, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest } });
            return scenario === "missing-receipt" || scenario === "restart-without-receipt" ? undefined : {
              id: "confirmed-attempt", failureStage: scenario === "recovery-codex-failure" ? "codex" : "tests",
              ...(scenario === "recovery-diagnostics" || scenario === "recovery-exhausted" ? { isolation: { step: "quality" as const, outcome: "exit" as const,
                exitCode: 2, diagnostics: ["src/example.mts:3:4 TS2322"] }, candidateDigest: contentDigest("candidate"),
                candidateFiles: [{ path: "src/example.mts", before: "a".repeat(64), after: "b".repeat(64), mode: 0o100644 as const }],
                candidatePatch: "diff --git a/src/example.mts b/src/example.mts\n",
                candidatePatchDigest: contentDigest("diff --git a/src/example.mts b/src/example.mts\n") } : {}) };
          },
          async prepare(input, _connected, signal) {
            prepares++;
            assert.deepEqual(input.spec, { ...spec, baseRevision });
            if (scenario === "recovery-diagnostics" || scenario === "recovery-exhausted") {
              assert.match(input.previousFailure?.isolation?.diagnostics?.[0] ?? "", /TS2322/);
              assert.match(input.previousFailure?.candidateDigest ?? "", /^[a-f0-9]{64}$/);
              assert.match(input.previousFailure?.candidatePatch ?? "", /^diff --git/);
            }
            await input.revalidateWorker?.(signal);
            throw new IssueDeliveryFailed({ stage: "device", reason: "device-failed", workerStage: "tests" });
          },
        });
        try {
          if ((scenario === "recovery-diagnostics" || scenario === "recovery-exhausted") && restart === 0) {
            const snapshot = dispatch.snapshot(true);
            const item = snapshot.items.find(candidate => candidate.number === issue.number);
            const evidence = (item as { failureEvidence?: { diagnostics: string[]; summary: string; candidateDigest?: string } } | undefined)?.failureEvidence;
              assert.equal(evidence?.diagnostics[0], "src/example.mts:3:4 TS2322");
            assert.match(evidence?.summary ?? "", /退出码 2/);
            assert.match(evidence?.candidateDigest ?? "", /^[a-f0-9]{64}$/);
            assert.doesNotMatch(JSON.stringify(item), /diff --git/);
          }
          for (let i = 0; i < 3; i++) {
            await dispatch.refresh();
            await setImmediate();
          }
        } finally { await dispatch.close(); }
      }
      assert.equal(prepares, scenario === "current" ? 1 : 0);
      const retries = events.filter(event => event.action === "worker-retry-queued");
      assert.equal(retries.length, 0);
      if (scenario === "recovery-exhausted") {
        assert.equal(stored.retryCount, 2);
        assert.deepEqual(stored.failure?.isolation?.diagnostics, ["src/example.mts:3:4 TS2322"]);
      }
      if (scenario === "evidence-without-recovery-config") {
        assert.equal(stored.failure?.stage, "device");
        assert.equal(stored.failure?.workerStage, "tests");
        assert.equal(stored.interruptedDevelopment, undefined);
        assert.equal(stored.phase, "uncertain");
      }
    });
  }
});

test("当前主干复核续派沿用原工单，重复刷新及重启只开工一次", async t => {
  const baseRevision = "a".repeat(40);
  const head = "b".repeat(40);
  const mergeCommit = "c".repeat(40);
  const revision = "d".repeat(40);
  const source = "src/upstream.mts";
  const requestId = "00000000-0000-4000-8000-000000000001";
  const quality = { policy: 1, flowDigest: "a".repeat(64), batchDigest: "b".repeat(64) };
  const merged: IssuePull = { number: 10, url: "https://github.com/a/b/pull/10", state: "MERGED", head, mergeCommit, baseName: "main", ci: "SUCCESS" };
  const upstream: IssueDetail = { number: 1, title: "上游", body: "已批准的上游", url: "https://github.com/a/b/issues/1",
    state: "CLOSED", assignees: ["member"], pulls: [merged] };
  const downstream: IssueDetail = { number: 2, title: "下游", body: "固定需求", url: "https://github.com/a/b/issues/2",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const approval = (issue: IssueDetail) => ({ flowId: "original-flow", planId: "original-plan", version: 14, issueRevision: issueRevision(issue), quality });
  const sourceRefresh = { issue: 2, requestId, version: 14, issueRevision: issueRevision(downstream), revision };
  for (const scenario of ["passed", "prior-offer", "scope-changed", "source-block", "issue-changed", "restart-before-offer", "transient-review",
    "recovery-after-worker-failure", "recovery-wrong-attempt", "recovery-no-paired-config", "recovery-newer-attempt",
    "recovery-transient-review", "recovery-restarted-after-review", "recovery-legacy-waiting", "recovery-legacy-no-paired-config",
    "recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted", "recovery-legacy-independent", "recovery-pending-revoked",
    "recovery-source-block", "recovery-publish-read-retry"] as const) {
    await t.test(scenario, async () => {
      const attemptId = "00000000-0000-4000-8000-000000000002";
      const requestedRefresh = scenario.startsWith("recovery-")
        ? { ...sourceRefresh, ...(!["recovery-no-paired-config", "recovery-legacy-no-paired-config"].includes(scenario) ? { attemptId:
          scenario === "recovery-wrong-attempt" ? "00000000-0000-4000-8000-000000000003" : attemptId } : {}) }
        : sourceRefresh;
      const records = new Map<string, Claim>();
      const make = (row: IssueDetail) => ({ ...row, requestId, claimedBy: "member", account: "member", syncedAt: 0, approval: approval(row) });
      records.set("1", { ...make(upstream), phase: "submitted", target: { branch: "feat/upstream", head }, pull: merged,
        delivery: { ...spec, files: [source], baseRevision } });
      const recovery = scenario.startsWith("recovery-");
      const preReviewRestart = scenario === "recovery-restarted-after-review";
      const legacyWaiting = ["recovery-legacy-waiting", "recovery-legacy-no-paired-config", "recovery-legacy-newer-attempt",
        "recovery-legacy-retry-exhausted", "recovery-legacy-independent"].includes(scenario);
      const revokedPending = scenario === "recovery-pending-revoked";
      records.set("2", { ...make(downstream), phase: preReviewRestart ? "developing"
        : legacyWaiting ? "waiting" : recovery ? "deliveryFailed" : "uncertain",
        failure: scenario.startsWith("recovery-") ? { stage: "device", reason: "device-failed",
          workerStage: scenario === "recovery-legacy-newer-attempt" ? "codex" : "tests" }
          : { stage: "preflight", reason: "unavailable" },
        ...(preReviewRestart || revokedPending ? { pendingWorkerAttempt: attemptId } : {}),
        ...(legacyWaiting ? { retryCount: scenario === "recovery-legacy-retry-exhausted" ? 2 : 1, retriedWorkerAttempt: attemptId } : {}),
        delivery: { ...spec, baseRevision, dependsOn: [1], sourcePaths: [source],
          ...(scenario === "recovery-legacy-independent" ? {} : { sourceFrom: [{ path: source, issue: 1 }] }) },
        ...(scenario.startsWith("recovery-") ? { ...(preReviewRestart ? {} : { sessionId: "previous-session" }),
          sourceRefresh: { revision: preReviewRestart ? revision : "e".repeat(40), state: "passed" as const, woken: true } }
          : scenario === "restart-before-offer" ? { phase: "developing", sourceRefresh: { revision, state: "passed" as const, woken: true } } : {}) });
      const events: string[] = [];
      let starts = 0;
      let publications = 0;
      let transientReviewThrown = false;
      let restartAfterReviewThrown = false;
      let workerWasOffered = false;
      let failPublishRead = true;
      const childPull: IssuePull = { number: 11, state: "OPEN", baseName: "main", head: revision, url: "https://github.com/a/b/pull/11" };
      const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], read: async number => {
        if (scenario === "recovery-publish-read-retry" && number === 2 && workerWasOffered && failPublishRead) {
          failPublishRead = false;
          throw Error("模拟一次 GitHub 回读失败");
        }
        return number === 1 ? upstream
          : { ...downstream, ...(scenario === "issue-changed" ? { body: "未批准的需求变更" } : {}), pulls: publications ? [childPull] : [] };
      },
        account: async () => "member", assign: async () => assert.fail("不能重新认领"), delivery: {
          checkout: async () => { throw Error("本用例隔离调度状态"); },
          find: async branch => branch === "feat/upstream" ? merged : publications ? childPull : undefined,
          publish: async input => { assert.equal(input.issue, 2); publications++; return childPull; },
        } };
      for (let restart = 0; restart < 2; restart++) {
        const dispatch = createIssueDispatch(tracker, { load: () => [...records.values()], save(id, claim, event) {
          records.set(id, claim);
          const action = (event?.details as { action?: string } | undefined)?.action;
          if (action) events.push(action);
          return true;
        } }, async () => assert.fail("不能改走只读核验"), () => true, 2, new Map(), {
          specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000, sourceRefresh: requestedRefresh,
          ...(["recovery-after-worker-failure", "recovery-wrong-attempt", "recovery-transient-review", "recovery-no-paired-config",
            "recovery-newer-attempt", "recovery-restarted-after-review", "recovery-legacy-waiting", "recovery-legacy-no-paired-config",
            "recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted", "recovery-legacy-independent", "recovery-pending-revoked",
            "recovery-source-block", "recovery-publish-read-retry"].includes(scenario) ? {
            recoverDeviceTestAttempts: new Set(scenario === "recovery-pending-revoked" ? [] : [attemptId]),
          failedWorkerAttempt: () => ({ id: ["recovery-newer-attempt", "recovery-legacy-newer-attempt"].includes(scenario)
            ? "00000000-0000-4000-8000-000000000004" : attemptId,
            failureStage: scenario === "recovery-legacy-newer-attempt" ? "codex" as const : "tests" as const }),
          } : {}),
          hasWorkerAttempt: () => scenario.startsWith("recovery-") || scenario === "prior-offer" || starts > 0,
          reviewScopeCurrent: () => scenario !== "scope-changed",
          reviewSourceHandoff: async () => ({ status: ["source-block", "recovery-source-block"].includes(scenario) ? "block" : "pass", ticket: "T3",
            revision, paths: [source], sourceDigest: quality.flowDigest, summary: "引用原工单的固定源码",
            evidence: [{ ref: `repo:${source}`, quote: "approved source" }] }),
          async prepare({ spec: received, sourceHandoff: refresh, upstream: merges, branch, previousFailure, workerOffered, revalidateWorker }, connected, signal) {
            assert.ok(refresh);
            assert.equal(received.baseRevision, baseRevision);
            assert.equal(refresh.refreshRevision, revision);
            assert.deepEqual(merges, [mergeCommit]);
            if (scenario === "recovery-after-worker-failure") assert.equal(previousFailure?.workerStage, "tests");
            if (["transient-review", "recovery-transient-review"].includes(scenario) && !transientReviewThrown) {
              transientReviewThrown = true;
              throw Error("短时读取错误");
            }
            const producers = await refresh.current("main", signal);
            await refresh.review({ original: baseRevision, execution: revision, producers, changedPaths: [source], blobs: [], refreshed: true },
              { [source]: "approved source" }, signal);
            await revalidateWorker?.(signal);
            refresh.ready();
            if (scenario === "recovery-restarted-after-review" && !restartAfterReviewThrown) {
              restartAfterReviewThrown = true;
              throw Error("模拟复核通过后、派发前重启");
            }
            await revalidateWorker?.(signal);
            if (workerOffered) {
              workerOffered("new-attempt-id");
              workerWasOffered = true;
            }
            starts++;
            connected("original-model-session");
            return { workspace: "fixture", base: "main", branch, head: revision, executionRevision: revision };
          },
        });
        try { for (let count = 0; count < 3; count++) { await dispatch.refresh(); await setImmediate(); } }
        finally { await dispatch.close(); }
      }
      const expected = ["passed", "restart-before-offer", "transient-review", "recovery-after-worker-failure", "recovery-transient-review",
        "recovery-restarted-after-review", "recovery-legacy-waiting", "recovery-publish-read-retry"].includes(scenario) ? 1 : 0;
      assert.equal(starts, expected);
      assert.equal(publications, expected);
      if (!scenario.startsWith("recovery-")) assert.equal(events.filter(action => action === "woken").length,
        scenario === "restart-before-offer" ? 0 : expected);
      assert.equal(events.filter(action => action === "source-refresh-resumed").length,
        scenario === "restart-before-offer" ? 1 : 0);
      assert.equal(events.filter(action => action === "worker-redispatched").length,
        ["recovery-after-worker-failure", "recovery-transient-review", "recovery-restarted-after-review", "recovery-legacy-waiting",
          "recovery-publish-read-retry"].includes(scenario) ? 1 : 0);
      assert.equal(events.filter(action => action === "approved-source-refresh").length,
        ["transient-review", "issue-changed"].includes(scenario) ? 2
          : ["recovery-transient-review", "recovery-restarted-after-review"].includes(scenario) ? 2
            : ["scope-changed", "prior-offer", "recovery-wrong-attempt", "recovery-no-paired-config", "recovery-newer-attempt",
              "recovery-legacy-no-paired-config", "recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted",
              "recovery-legacy-independent", "recovery-pending-revoked"].includes(scenario) ? 0 : 1);
      assert.equal(events.filter(action => action === "worker-retry-queued").length,
        ["recovery-after-worker-failure", "recovery-transient-review", "recovery-source-block", "recovery-publish-read-retry"].includes(scenario) ? 1 : 0);
      assert.equal(events.filter(action => action === "worker-recovery-migrated").length,
        scenario === "recovery-legacy-waiting" ? 1 : 0);
      if (["recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted", "recovery-legacy-independent",
        "recovery-pending-revoked"].includes(scenario)) {
        assert.equal(starts, 0);
        assert.equal(publications, 0);
        assert.equal(records.get("2")?.phase, "uncertain");
        assert.equal(events.filter(action => action === "worker-recovery-configuration-required").length, 1);
        assert.equal(events.filter(action => action === "worker-retry-resumed").length, 0);
      }
      if (["recovery-after-worker-failure", "recovery-transient-review", "recovery-restarted-after-review", "recovery-legacy-waiting"].includes(scenario)) {
        assert.equal(records.get("2")?.retriedWorkerAttempt, attemptId);
        assert.equal(records.get("2")?.recoveryDispatchAttempt, "new-attempt-id");
        assert.equal(records.get("2")?.pendingWorkerAttempt, undefined);
        assert.equal(records.get("2")?.retryCount, 1);
        assert.equal(records.get("2")?.sourceRefresh?.revision, revision);
      }
      assert.deepEqual(records.get("2")?.approval, approval(downstream));
      assert.equal(records.get("2")?.delivery?.baseRevision, baseRevision);
      if (scenario === "recovery-source-block") {
        assert.equal(records.get("2")?.phase, "uncertain");
        assert.equal(events.filter(action => action === "dependency-source-block").length, 1);
        assert.equal(events.filter(action => action === "worker-retry-resumed").length, 0);
      }
    });
  }
});

test("开 PR 回执丢失后只做回读，指定 PR 关闭重开并合并后才唤醒一次", async () => {
  const specs = parseDeliveryPlan(JSON.stringify({ 1: spec, 2: { ...spec, dependsOn: [1] } }));
  const rows: IssueDetail[] = [1, 2, 3].map(number => ({
    number, title: `Issue ${number}`, url: `https://github.com/a/b/issues/${number}`, state: "OPEN",
    assignees: [], body: "外部正文不进入开发配置", pulls: [],
  }));
  const item = (number: number) => {
    const found = rows.find(row => row.number === number);
    assert.ok(found);
    return found;
  };
  const records = new Map<string, Claim>();
  const steps: { number: number; upstream: string[] }[] = [];
  const pulls = new Map<string, IssuePull>();
  let pushes = 0;
  const tracker: DeliveryTracker = {
    repo: "a/b",
    candidates: async () => rows.filter(row => !row.assignees.length),
    read: async number => structuredClone(item(number)),
    account: async () => "member",
    assign: async (number, login) => { item(number).assignees = [login]; },
    delivery: {
      checkout: async () => { throw Error("仅验证调度。"); },
      find: async branch => structuredClone(pulls.get(branch)),
      publish: async ({ branch, issue }) => {
        pushes++;
        const pull = { number: issue + 100, url: `https://github.com/a/b/pull/${issue + 100}`, state: "OPEN", ci: "SUCCESS" };
        pulls.set(branch, pull);
        if (issue === 1) throw Error("GitHub 回执丢失。");
        return pull;
      },
    },
  };
  const store = { load: () => [...records.values()], save(id: string, row: Claim) { records.set(id, structuredClone(row)); return true; } };
  const open = (activeSpecs = specs) => createIssueDispatch(tracker, store, async () => assert.fail("交付计划不能进入核验分支。"), () => true, 2,
    new Map([["member", tracker]]), {
      specs: activeSpecs, pollMs: 60_000, async prepare({ number, branch, upstream }, connected, _signal, assigned) {
        steps.push({ number, upstream });
        assigned?.({ label: number === 1 ? "primary" : "secondary", active: 0, capacity: 1, reason: "测试账号" });
        connected(`session-${number}`);
        return { workspace: "fixture", branch, base: "main", head: "a".repeat(40) };
      },
    });
  let first = open();
  try {
    await first.claim("a", "member");
    await first.claim("b", "member");
    await setImmediate();
    assert.equal(records.get("1")?.phase, "uncertain");
    assert.equal(records.get("1")?.accountAssignment?.label, "primary");
    assert.equal(records.get("2")?.phase, "waiting");
    await assert.rejects(first.claim("c", "member"), /没有可领取/);
  } finally { await first.close(); }

  const waiting = records.get("2");
  assert.ok(waiting);
  for (const activeSpecs of [new Map([[1, spec]]), parseDeliveryPlan(JSON.stringify({
    1: spec, 2: { ...spec, files: ["tests/only.mts"], dependsOn: [1] },
  })), parseDeliveryPlan(JSON.stringify({ 1: spec, 2: spec }))]) {
    const restarted = open(activeSpecs);
    try {
      await restarted.refresh();
      assert.equal(records.get("2")?.phase, "uncertain");
      assert.equal(steps.length, 1);
    } finally { await restarted.close(); }
    records.set("2", waiting);
  }

  first = open();
  try {
    item(1).pulls = [{ number: 999, url: "https://github.com/a/b/pull/999", state: "MERGED", mergeCommit: "b".repeat(40) }];
    await first.refresh();
    assert.equal(records.get("1")?.phase, "submitted");
    assert.equal(records.get("2")?.phase, "waiting");
    const target = records.get("1")?.target;
    assert.ok(target);
    const pull = pulls.get(target.branch);
    assert.ok(pull);
    for (const state of ["CLOSED", "OPEN"]) {
      pull.state = state;
      await first.refresh();
      assert.equal(records.get("1")?.pull?.state, state);
      assert.equal(records.get("2")?.phase, "waiting");
      assert.equal(steps.length, 1);
    }
    const mergeCommit = "c".repeat(40);
    Object.assign(pull, { state: "MERGED", mergeCommit });
    await Promise.all([first.refresh(), first.refresh()]);
    await setImmediate();
    await first.refresh();
    assert.equal(records.get("2")?.phase, "submitted");
    const items = new Map(first.snapshot(false).items.map(item => [item.number, item]));
    const firstItem = items.get(1);
    const nextItem = items.get(2);
    assert.ok(firstItem && "accountAssignment" in firstItem && firstItem.accountAssignment);
    assert.ok(nextItem && "accountAssignment" in nextItem && nextItem.accountAssignment);
    assert.partialDeepStrictEqual(firstItem.accountAssignment, { label: "primary" });
    assert.partialDeepStrictEqual(nextItem.accountAssignment, { label: "secondary" });
    assert.deepEqual(steps, [{ number: 1, upstream: [] }, { number: 2, upstream: [mergeCommit] }]);
    assert.equal(pushes, 2);
  } finally { await first.close(); }
});
