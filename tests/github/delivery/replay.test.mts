import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../../src/audit/store.mts";
import { createDeliveryRecoveryHistory } from "../../../src/delivery/recovery-history.mts";
import { type DeliveryTracker, issueRevision, type IssueDetail, type IssuePull } from "../../../src/connections/issue-tracker.mts";
import { recoverCheckedWorkspace } from "../../../src/execution/issue/checked-recovery.mts";
import { restoreFailedReviewDraft } from "../../../src/execution/candidate/failed-draft.mts";
import { contentDigest } from "../../../src/execution/code-worker/protocol.mts";
import { IssueDeliveryFailed, } from "../../../src/execution/issue/deliver.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { repairFromApproval, } from "../../../src/workbench/issue/repair/proposal.mts";
import { readApprovedReviewFix, readApprovedReviewFixes } from "../../../src/workbench/issue/repair/approval.mts";
import { readApprovedSourceRefresh } from "../../../src/workbench/issue/recovery/source-refresh.mts";
import { spec } from "../../fixtures/github/delivery.mts";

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
