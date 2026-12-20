import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../src/audit/store.mts";
import { createDeliveryRecoveryHistory } from "../../src/delivery/recovery-history.mts";
import type { DeliveryFailure, PrepareIssue } from "../../src/delivery/execution-contracts.mts";
import { reviewReceipt } from "../../src/execution/candidate/issue.mts";
import { issueReviewRun } from "../../src/workbench/issue/pull-review.mts";
import { repairContinuationLimit } from "../../src/config/runtime.mts";
import { issueRevision, type DeliveryTracker, type IssueDetail, type IssuePull } from "../../src/connections/issue-tracker.mts";
import { contentDigest } from "../../src/execution/code-worker/protocol.mts";
import { createRepairCandidateInspector } from "../../src/execution/candidate/repair-inspection.mts";
import { readCandidateSnapshot, type CandidateSnapshot } from "../../src/execution/candidate/snapshot.mts";
import { isolatedIssueCheck } from "../../src/execution/issue/isolation.mts";
import { applyLocalCodeChanges, readEditableFile } from "../../src/execution/local-code-changes.mts";
import { IssueDeliveryFailed } from "../../src/execution/issue/deliver.mts";
import { blockingTestDiagnostic, diagnoseIsolationFailure, readIsolationEvidence, type IsolationEvidence } from "../../src/execution/isolation-evidence.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { repairFromReceipt } from "../../src/workbench/issue/repair/proposal.mts";
import { createPlannedIssuePublication } from "../../src/workbench/issue/publication.mts";
import { createRepairContinuation } from "../../src/workbench/issue/repair/continuation.mts";
import { managedRepairRound, repairRoundComment, type RepairRound } from "../../src/workbench/issue/repair/lifecycle.mts";

const head = "a".repeat(40), next = "b".repeat(40), hash = "c".repeat(64);
const paths = ["src/main.mts", "tests/main.test.mts", "tests/other.test.mts"];
const snapshot = (round: number): CandidateSnapshot => {
  const files = paths.map(path => ({ path, before: hash, after: contentDigest(`candidate-${round}-${path}`), mode: 0o100644 as const }));
  return { version: 1, head, artifact: `issue-7-candidate${round}`, sha256: contentDigest(`diff-${round}`), files,
    digest: contentDigest(JSON.stringify(files)) };
};

async function realTypeFailureFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "souflow-continuation-typecheck-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifact = join(root, "issue-7-actual");
  const source = join(artifact, "source");
  const bin = join(root, "bin");
  await mkdir(join(source, "src"), { recursive: true });
  await mkdir(join(source, "tests"));
  await mkdir(bin);
  const testFile = "tests/main.test.mts";
  const original = "export const value = 1;\n";
  for (const path of paths) await writeFile(join(source, path), original);
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(source, "init", "-q", "--initial-branch=main");
  git(source, "add", ".");
  git(source, "commit", "-qm", "fixture");
  const revision = git(source, "rev-parse", "HEAD");
  await applyLocalCodeChanges(artifact, source, new Map([[testFile, await readEditableFile(source, testFile)]]), [{
    path: testFile, before: original, after: `${original}export const typed: "SOUFLOW_PRIVATE_FIXTURE" = value;\n`,
  }]);

  // 只替换 Docker 命令，检查入口仍从真实编译器的退出码和输出生成隔离回执。
  const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));
  await writeFile(join(bin, "docker"), `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const [command, ...args] = process.argv.slice(2);
if (command === "rm") process.exit(0);
if (command !== "run") process.exit(125);
const prefix = "type=bind,source=";
const bind = args.find(arg => arg.startsWith(prefix) && arg.includes(",target=/workspace"));
if (!bind) process.exit(125);
const [workspace, mount] = bind.slice(prefix.length).split(",target=/workspace");
if (mount === "" && args.slice(-3).join(" ") === "npm ci --ignore-scripts") process.exit(0);
if (mount !== ",readonly" || !args.includes("/souflow-issue-check.sh")) process.exit(125);
const result = spawnSync(process.execPath, [${JSON.stringify(tsc)}, "--noEmit", "--pretty", "false", ${JSON.stringify(testFile)}],
  { cwd: workspace, stdio: "inherit" });
process.exit(result.status ?? 125);
`, { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = [bin, dirname(process.execPath), previousPath].filter(Boolean).join(delimiter);
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const image = "fixture";
  const timeoutMs = 30_000;
  const signal = new AbortController().signal;
  async function checkFailure(files: readonly string[]) {
    let failure: DeliveryFailure | undefined;
    await assert.rejects(isolatedIssueCheck(source, image, timeoutMs, signal, false, false, undefined, files), error => {
      assert.ok(error instanceof IssueDeliveryFailed);
      failure = error.failure;
      return true;
    });
    assert.ok(failure);
    return failure;
  }
  const exit = { step: "quality", outcome: "exit", exitCode: 2 } as const;
  const failure = await checkFailure(paths);
  assert.deepEqual(failure, { stage: "tests", reason: "check-failed", isolation: {
    ...exit, diagnostics: [`${testFile}:2:14 TS2322`],
  } });
  const hidden = await checkFailure(paths.filter(path => path !== testFile));
  assert.deepEqual(hidden, { stage: "tests", reason: "check-failed", isolation: { ...exit, diagnosticsIncomplete: true,
    diagnosticsIncompleteReasons: ["outside-scope"] } });
  const candidate = await readCandidateSnapshot(source, revision, paths, signal);
  assert.equal(candidate.version, 1);
  assert.equal(candidate.head, revision);
  assert.deepEqual(candidate.files.map(file => file.path), [testFile]);
  assert.equal(candidate.digest, contentDigest(JSON.stringify(candidate.files)));
  return {
    candidate, failure: { ...failure, candidateSnapshot: candidate }, timeoutMs,
    inspect: createRepairCandidateInspector({ root, image, timeoutMs }),
    async checkout(workspace: string) {
      git(root, "clone", "-q", "--", source, workspace);
      return { base: "main", author: "Fixture", email: "fixture@example.invalid" };
    },
    async checkoutPublished(workspace: string, target: { head: string }) {
      assert.equal(target.head, revision);
      git(workspace, "checkout", "-q", "--detach", target.head);
    },
  };
}

test("固定集成续修只有停在模型启动之前才可使用新版本恢复", () => {
  const audit = openActivityStore();
  const history = createDeliveryRecoveryHistory(audit.readBusinessDetails);
  try {
    const subject = "a/b#7", repairId = hash, integrationRevision = "d".repeat(40);
    const reviewFix = { from: head, repairId, testCheckFailed: false, state: "failed" } as const;
    const failure = { stage: "tests", reason: "check-failed", candidateSnapshot: snapshot(0) } as const;
    const record = (action: string, session: string, observed?: Omit<DeliveryFailure, "candidatePatch">) =>
      audit.record({ kind: "github.issue", subject, details: { action, session, reviewFix,
        repairContinuation: { repairId, head, rounds: [], integrationRevision }, ...(observed ? { failure: observed } : {}) } });
    record("review-fix-started", "prior-session", failure);
    record("review-fix-failed", "prior-session", { stage: "checkout", reason: "unavailable" });
    assert.equal(history.integrationStoppedBeforeSession(subject, head, repairId, integrationRevision), true);
    assert.equal(history.integrationStoppedBeforeSession(subject, head, repairId, next), false);
    assert.deepEqual(history.integrationCheckoutFailureSource(subject, head, repairId, integrationRevision), failure);
    record("review-fix-started", "prior-session");
    record("review-fix-model-ready", "prior-session");
    record("review-fix-failed", "prior-session");
    assert.equal(history.integrationStoppedBeforeSession(subject, head, repairId, integrationRevision), false);
    assert.equal(history.integrationCheckoutFailureSource(subject, head, repairId, integrationRevision), undefined);
  } finally { audit.close(); }
});

test("历史回执形状无效时，不能作为旧测试失败或候选恢复证据", () => {
  const subject = "a/b#7";
  const revision = "d".repeat(40);
  const reviewFix = { from: head, repairId: hash, testCheckFailed: false };
  const repairContinuation = { integrationRevision: revision };
  const started = { action: "review-fix-started", reviewFix, repairContinuation };
  const failed = { action: "review-fix-failed", reviewFix, repairContinuation, failure: { stage: "tests", reason: "check-failed" } };
  let rows: unknown[] = [failed, started];
  const history = createDeliveryRecoveryHistory(() => rows);
  assert.equal(history.legacyReviewTestFailure(subject, head, hash), true);
  for (const malformed of [null, [], { action: "review-fix-failed", reviewFix: {} },
    { ...failed, failure: { stage: "tests" } }, { ...failed, session: { id: "invalid" } }]) {
    rows = [malformed, failed, started];
    assert.equal(history.legacyReviewTestFailure(subject, head, hash), false);
    assert.equal(history.hasIssueExecutionHistory(subject), true);
  }
  const checkout = { ...failed, failure: { stage: "checkout", reason: "unavailable" } };
  const withCandidate = { ...started, failure: { ...failed.failure, candidateSnapshot: snapshot(0) } };
  rows = [checkout, withCandidate];
  assert.deepEqual(history.integrationCheckoutFailureSource(subject, head, hash, revision), withCandidate.failure);
  rows = [checkout, { ...withCandidate, failure: { ...withCandidate.failure, candidateSnapshot: { files: [{}] } } }];
  assert.equal(history.integrationCheckoutFailureSource(subject, head, hash, revision), undefined);
  rows = [{ ...checkout, failure: { stage: "unknown-stage", reason: "unknown-reason" } }, withCandidate];
  assert.equal(history.integrationStoppedBeforeSession(subject, head, hash, revision), false);
  rows = [{ action: "unrecognized-old-event", failure: { stage: "preflight" } }];
  assert.equal(history.hasIssueExecutionHistory(subject), true);
});

test("续修次数读取共享环境缺省值与覆盖值，非法预算不能启动", () => {
  assert.equal(repairContinuationLimit({}), 3);
  assert.equal(repairContinuationLimit({ SOULFLOW_GITHUB_REPAIR_MAX_ROUNDS: "2" }), 2);
  for (const value of ["0", "17", "2.5", "no"]) assert.throws(() => repairContinuationLimit({ SOULFLOW_GITHUB_REPAIR_MAX_ROUNDS: value }));
});

test("正常派发入口从原批准修复单自动检查候选，有限修正不同诊断且不重建 Issue", async t => {
  const oldLimit = process.env.SOULFLOW_GITHUB_REPAIR_MAX_ROUNDS;
  t.after(() => { if (oldLimit === undefined) delete process.env.SOULFLOW_GITHUB_REPAIR_MAX_ROUNDS;
    else process.env.SOULFLOW_GITHUB_REPAIR_MAX_ROUNDS = oldLimit; });
  const rawTypeError = (path: string, line = 2) => `${path}(${line},14): error TS2322: SOUFLOW_PRIVATE_FIXTURE`;
  const allowed = rawTypeError("tests/main.test.mts");
  const outside = rawTypeError("tests/unapproved.test.mts");
  const parseTypeFailure = (lines: string[], files: readonly string[] = paths, byteLimit?: number) =>
    diagnoseIsolationFailure({ code: 2, stdout: lines.join("\n") }, false, new AbortController().signal, byteLimit, files);
  const typeEvidence = parseTypeFailure([allowed]);
  const rejectedEvidence = new Map<string, IsolationEvidence | undefined>([
    ["越界位置", parseTypeFailure([outside])],
    ["混合越界", parseTypeFailure([outside, allowed])],
    ["多因不完整", parseTypeFailure([outside, allowed, "error TS18003: SOUFLOW_PRIVATE_FIXTURE",
      "SOUFLOW_DIAGNOSTIC broken SOUFLOW_PRIVATE_FIXTURE", outside])],
    ["空名单", parseTypeFailure([allowed], [])],
    ["缺失隔离回执", undefined],
    ["不完整回执", { ...typeEvidence, diagnosticsIncomplete: true }],
    ["截断报告", parseTypeFailure([allowed, "SOUFLOW_DIAGNOSTICS_INCOMPLETE"])],
    ["超过十六条", parseTypeFailure(Array.from({ length: 17 }, (_, index) => rawTypeError("tests/main.test.mts", index + 1)))],
    ["超字节预算", parseTypeFailure([allowed, rawTypeError("tests/main.test.mts", 3)], paths, 48)],
    ["仅退出码", parseTypeFailure([])],
    ["获批源码位置", parseTypeFailure([rawTypeError("src/main.mts")])],
    ["非阻断诊断", { ...typeEvidence, diagnostics: ["tests/main.test.mts:2:1 BIOME:info:lint/style/useTemplate"] }],
  ]);
  const typeExit = { step: "quality", outcome: "exit", exitCode: 2 } as const;
  const incomplete = { ...typeExit, diagnosticsIncomplete: true } as const;
  const partial = { ...incomplete, diagnostics: ["tests/main.test.mts:2:14 TS2322"] };
  const outsideReasons = ["outside-scope"] as const;
  const expectedRejectedEvidence = new Map<string, IsolationEvidence>([
    ["越界位置", { ...incomplete, diagnosticsIncompleteReasons: outsideReasons }],
    ["混合越界", { ...partial, diagnosticsIncompleteReasons: outsideReasons }],
    ["多因不完整", { ...partial, diagnosticsIncompleteReasons: ["outside-scope", "parse-failed", "no-location"] }],
    ["空名单", { ...incomplete, diagnosticsIncompleteReasons: outsideReasons }],
    ["不完整回执", partial],
    ["截断报告", partial],
    ["仅退出码", typeExit],
  ]);
  const names = new Map([
    ["多因不完整", "[AC-3] [Issue #546] 多项缺失原因经派发入口重启后保留安全位置且零启动零轮次"],
    ["ts-location", "[AC-1] [Issue #523] 真实隔离检查的 TS2322 定位随同一候选回读并进入获准续修"],
    ["ts-repeat", "[AC-2] [Issue #523] 重启后同路径同错误码仅行列变化仍视为重复"],
    ["ts-budget", "[AC-2] [Issue #523] 不同类型诊断耗尽轮次后重启不会恢复预算"],
    ["integrated-assertion-type-error", "[AC-2] [Issue #523] 固定集成类型错误不能启动断言续修"],
    ["integrated-assertion-candidate-mismatch", "[AC-2] [Issue #523] 固定集成候选头不匹配时拒绝续修"],
    ["integrated-assertion-pr-mismatch", "[AC-2] [Issue #523] 固定集成原 PR 头不匹配时拒绝续修"],
  ]);
  for (const scenario of ["different", "repeat", "prior-repeat", "budget", "configured-budget", "transient", "revoked", "changed-link", "changed-head", "outside", "info", "incomplete",
    "managed-root", "managed-reused", "managed-changed-comment",
    "restart-started", "restart-preflight", "concurrent", "save-failed", "integrated", "integrated-base-moved", "integrated-bad-repair",
    "integrated-restart", "integrated-checkout-interrupted", "integrated-early", "integrated-early-model-ready", "integrated-early-outside",
    "integrated-assertion", "integrated-assertion-again", "integrated-assertion-base-moved", "integrated-assertion-outside",
    "integrated-assertion-candidate-mismatch", "integrated-assertion-pr-mismatch", "integrated-assertion-save-failed",
    "integrated-assertion-interrupted", "integrated-assertion-base-moved-before-push", "integrated-assertion-revoked-before-push",
    "integrated-assertion-type-error", "ts-location", "ts-repeat", "ts-budget", ...rejectedEvidence.keys()]) {
    const rejection = rejectedEvidence.has(scenario);
    const name = names.get(scenario) ?? (rejection ? `[AC-2] [Issue #523] ${scenario}经重启回读仍不会启动续修` : scenario);
    await t.test(name, async subtest => {
    const real = scenario === "ts-location" ? await realTypeFailureFixture(subtest) : undefined;
    const realRepair = real && new EventEmitter();
    const initialCandidate = real?.candidate ?? snapshot(0);
    const head = initialCandidate.head;
    const integrated = scenario.startsWith("integrated");
    const integratedAssertion = scenario.startsWith("integrated-assertion");
    const early = scenario.startsWith("integrated-early");
    const baseRevision = "d".repeat(40);
    process.env.SOULFLOW_GITHUB_REPAIR_MAX_ROUNDS = scenario === "configured-budget" || scenario === "ts-budget" ? "2" : "3";
    const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
    const traced = scenario === "integrated-assertion" || scenario === "different";
    const pull: IssuePull = { number: 8, url: "https://github.com/a/b/pull/8", state: "OPEN", head, baseName: "main", ...(traced ? { baseRevision } : {}) };
    const issue: IssueDetail = { number: 7, title: "真实行为", body: "固定验收", state: "OPEN", assignees: ["member"],
      url: "https://github.com/a/b/issues/7", pulls: [pull] };
    const revision = issueRevision(issue);
    const approval = { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality };
    const receipt = { packetId: hash, key: { repo: "a/b", issue: 7, issueRevision: revision, pull: 8, head, mergeBase: head,
      plan: { id: "plan", version: 1, quality } }, status: "block" as const,
      implementation: { status: "block" as const, summary: "修复断言", evidence: [] }, requirements: { criteria: [] } };
    let stored: Claim = { ...issue, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
      target: { branch: "feat/7-123456789abc", head, base: "main" }, delivery: { files: traced ? paths.slice(0, 2) : paths, baseRevision: head, dependsOn: [], instructions: "原要求" },
      ...(traced ? { reviewTestFiles: paths.slice(2) } : {}),
      approval, observedIssueRevision: revision, observedReviewLink: true,
      deliveryReviews: [{ observed: JSON.stringify([8, head, "main", approval, revision, true, undefined]), receipt }] };
    const repair = repairFromReceipt("a/b", stored, receipt);
    assert.ok(repair && "fix" in repair);
    if (scenario === "different") {
      const previous: Claim = { ...stored, reviewFix: { from: head, repairId: "previous", state: "complete" },
        repairContinuation: { head, repairId: "previous", rounds: [] } };
      const continuation = createRepairContinuation({ current: () => previous, repair: () => repair,
        signal: new AbortController().signal, start: () => assert.fail(), connection: () => assert.fail(),
        save: () => assert.fail(), track: () => assert.fail() });
      assert.equal(continuation.owns(previous), false, "旧授权的续修记录不能挡住当前提交的新卡");
    }
    let linked: IssueDetail | undefined;
    let published = false;
    let remotePull = { ...pull };
    let inspections = 0, starts = 0, pushes = 0, scopeCurrent = true;
    let rejectSave = scenario === "save-failed" || scenario === "integrated-assertion-save-failed", rejectedSaves = 0;
    const integrationTree = "e".repeat(40);
    const prepareSuccess = (input: Parameters<PrepareIssue>[0]) => {
      const prepared = { workspace: "fixture", branch: input.branch, head: next, base: "main" };
      if (!traced) return prepared;
      const run = input.reviewTarget?.reviewRun;
      assert.ok(run && run.scope.repair?.issue === 9 && input.failedReviewDraft);
      const executionRevision = integrated ? "1".repeat(40) : head;
      const checked = { head: next, passingTests: [] };
      const reviewRunReceipt = reviewReceipt(checked, run, "2".repeat(40), executionRevision, integrated ? integrationTree : undefined);
      return { ...prepared, executionRevision, checked: { ...checked, reviewRunReceipt } };
    };
    let integrationFailure: DeliveryFailure | undefined;
    let inspectedCandidate: CandidateSnapshot | undefined;
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const events: object[] = [];
    const tracker: DeliveryTracker = { repo: "a/b", account: async () => "member", candidates: async () => [], assign: async () => assert.fail(),
      read: async number => {
        if (number === 9) { assert.ok(linked); return { ...linked, ...(published && scenario === "changed-link" ? { body: "changed" } : {}) }; }
        assert.equal(number, 7); return { ...issue, pulls: [remotePull] };
      }, creation: { create: async ({ title, body }) => { linked = { ...issue, number: 9, title, body, pulls: [] }; return 9; }, findCreated: async () => [] },
      delivery: { find: async () => scenario === "changed-head" ? { ...remotePull, head: next } : remotePull,
        currentRevision: async () => scenario === "integrated-base-moved"
          || (scenario === "integrated-assertion-base-moved" && starts > 0)
          || (scenario === "integrated-assertion-base-moved-before-push" && starts > 1) ? next : baseRevision,
        checkout: real?.checkout ?? (async () => assert.fail()),
        checkoutPublished: real?.checkoutPublished ?? (async () => {}), publish: async () => assert.fail(),
        updatePublished: async input => { assert.equal(input.pull, 8); assert.equal(input.from, head);
          assert.equal(input.integrationRevision, integrated ? baseRevision : undefined);
          assert.equal(input.base, "main");
          pushes++;
          remotePull = { ...pull, head: next };
          if (traced) {
            assert.deepEqual(input.tested, { baseRevision, tree: "2".repeat(40) });
            throw Error("模拟推送成功后响应丢失");
          }
          return remotePull; } } };
    const round: RepairRound = { id: repair.id, head, decision: "approved", at: 1, issue: 9 };
    const rounds = [round];
    let linkedBatch = repair.batch;
    if (scenario === "managed-root") {
      round.publication = managedRepairRound(repair);
      linkedBatch = round.publication.batch;
    } else if (scenario === "managed-reused" || scenario === "managed-changed-comment") {
      const originalId = "0".repeat(64), originalHead = "e".repeat(40);
      const originalRepair = { ...repair, id: originalId,
        fix: { ...repair.fix, head: originalHead, instructions: "首次修复保存失败" },
        batch: { ...repair.batch, id: originalId,
          drafts: [{ id: "REPAIR", title: "首次修复", body: `首次修复 · ${originalHead}`, dependsOn: [] }] } };
      const publication = managedRepairRound(originalRepair);
      const root: RepairRound = { id: originalId, head: originalHead, issue: 9, completedHead: head, decision: "approved", at: 0, publication };
      rounds.unshift(root);
      round.publication = managedRepairRound(repair, root);
      linkedBatch = publication.batch;
      tracker.repairIssues = {
        comment: async () => assert.fail("预检不发送评论"), close: async () => assert.fail(), containsCommit: async () => false,
        async commentsWithMarker(number, marker, account) {
          const expected = repairRoundComment(round);
          assert.deepEqual([number, marker, account], [9, expected.marker, "member"]);
          return [scenario === "managed-changed-comment" ? "已修改的评论" : expected.comment];
        },
      };
    }
    await createPlannedIssuePublication({ load: () => [], save: () => true })(linkedBatch, tracker, new AbortController().signal, "member");
    published = true;
    assert.ok(tracker.creation);
    tracker.creation.create = async () => assert.fail("不能重新建单");
    stored.reviewRepairs = rounds;
    stored.reviewFix = { from: head, repairId: repair.id, state: "failed", testCheckFailed: true, retriedTests: true,
      replayedDraft: { artifact: "issue-7-old", sha256: hash },
      ...(scenario === "prior-repeat" ? { testFailureNote: "隔离质量检查 · 命令失败 · 退出码 2 · tests/main.test.mts:1:1 TS1345" } : {}) };
    stored.failure = real?.failure ?? { stage: "tests", reason: "check-failed", candidateSnapshot: initialCandidate, candidatePatch: "PRIVATE PATCH", isolation: {
      step: "quality", outcome: "exit", exitCode: 1 } };
    const typeRepair = scenario.startsWith("ts-");
    if (typeRepair && !real) stored.failure.isolation = typeEvidence;
    if (rejection) {
      const isolation = rejectedEvidence.get(scenario);
      if (isolation) stored.failure.isolation = isolation;
      else delete stored.failure.isolation;
    }
    const initialFingerprint = contentDigest(JSON.stringify(stored.failure));
    let checkoutBasis: Claim["failure"];
    if (integrated) {
      const candidate = snapshot(0);
      candidate.files = candidate.files.filter(file => file.path === "tests/main.test.mts");
      candidate.digest = contentDigest(JSON.stringify(candidate.files));
      stored.failure.candidateSnapshot = candidate;
      stored.repairContinuation = { repairId: repair.id, head, rounds: [], stopped: "已停止诊断续修" };
      if (early) {
        delete stored.failure;
        stored.repairContinuation = { repairId: "prior-repair", head, rounds: [], integrationRevision: next };
      }
      if (scenario === "integrated-checkout-interrupted") {
        checkoutBasis = stored.failure;
        stored.failure = { stage: "checkout", reason: "unavailable" };
        stored.repairContinuation.integrationRevision = next;
        stored.repairContinuation.integrationPreflightRetried = true;
      }
    }
    for (let restart = 0; restart < 3; restart++) {
      if (typeRepair || rejection) stored = JSON.parse(JSON.stringify(stored)) as Claim;
      const previousStarts = starts;
      const dispatch = createIssueDispatch(tracker, { load: () => [stored], save(_key, value, event) {
        const action = (event?.details as { action?: string } | undefined)?.action;
        if (action === "review-fix-draft-replay-started" && rejectSave) {
          rejectSave = false; rejectedSaves++; return false;
        }
        if (event) events.push(event);
        stored = structuredClone(value);
        if (action === "review-fix-published" || action === "review-fix-failed" || action === "review-continuation-stopped") {
          realRepair?.emit("settled", action);
        }
        return true;
      } }, async () => assert.fail(), () => true, 2, new Map(), { specs: new Map(), conversation: true, pollMs: 60_000,
        reviewScopeCurrent: () => scopeCurrent, publishRepair: async () => assert.fail("只能回读原修复单"),
        ...(integrated ? { reviewIntegrationRetry: { issue: 7, repairId: scenario === "integrated-bad-repair" ? hash : repair.id,
          revision: baseRevision, note: "断言失败", ...(early ? {
            testFiles: [scenario === "integrated-early-outside" ? "tests/unapproved.test.mts" : "tests/main.test.mts"],
          } : {}) } } : {}),
        integrationStoppedBeforeSession: () => early && scenario !== "integrated-early-model-ready",
        integrationCheckoutFailureSource: () => checkoutBasis,
        inspectRepairCandidate: async (input, signal) => {
          assert.equal(integrated, false, "集成续修不能重复调用诊断续修");
          inspections++;
          if (scenario === "transient" && inspections === 1) throw Error("短暂环境故障");
          if (["restart-preflight", "concurrent"].includes(scenario) && inspections === 1) await held;
          if (scenario === "revoked") scopeCurrent = false;
          const rule = ["repeat", "prior-repeat"].includes(scenario) ? "TS1345" : `BIOME:error:lint/correctness/rule${starts}`;
          const diagnostic = scenario === "outside" ? "src/main.mts:2:1 TS1345"
            : scenario === "info" ? "tests/main.test.mts:2:1 BIOME:info:lint/style/useTemplate"
              : `tests/main.test.mts:${starts + 2}:1 ${rule}`;
          assert.equal(input.head, head); assert.deepEqual(input.files, paths);
          assert.ok(input.failure.candidateSnapshot);
          if (real) {
            assert.notEqual(input.failure, real.failure);
            assert.deepEqual(input.failure, real.failure);
            const result = await real.inspect(input, signal).catch((error: unknown) => {
              realRepair?.emit("error", error);
              throw error;
            });
            const { artifact: _reconstructed, ...rechecked } = result.candidate;
            const { artifact: _original, ...recorded } = initialCandidate;
            assert.deepEqual(rechecked, recorded);
            assert.deepEqual(result.isolation, readIsolationEvidence(input.failure.isolation));
            inspectedCandidate = result.candidate;
            return result;
          }
          if (rejection) {
            const isolation = input.failure.isolation;
            return { candidate: input.failure.candidateSnapshot, ...(isolation ? { isolation } : {}) };
          }
          if (typeRepair) {
            if (!starts) assert.deepEqual(readIsolationEvidence(input.failure.isolation), typeEvidence);
            const line = `tests/main.test.mts:${starts + 2}:14 ${scenario === "ts-budget" && starts ? "TS2345" : "TS2322"}`;
            return { candidate: input.failure.candidateSnapshot, isolation: { ...typeEvidence, diagnostics: [line] } };
          }
          return { candidate: input.failure.candidateSnapshot, isolation: { step: "quality", outcome: "exit", exitCode: 1,
            diagnostics: [diagnostic], ...(scenario === "incomplete" ? { diagnosticsIncomplete: true as const } : {}) } };
        },
        prepare: async input => {
          starts++;
          if (integrated) {
            assert.equal(input.reviewTarget?.integrationRevision, baseRevision);
            assert.equal(stored.repairContinuation?.integrationRevision, baseRevision);
            if (integratedAssertion) {
              if (starts === 1) {
                assert.deepEqual(input.spec.files, ["tests/main.test.mts"]);
                assert.equal(input.reviewTarget.integrationTree, undefined);
                assert.equal(stored.repairContinuation?.integrationAssertionRetry, undefined);
                assert.ok(input.beforeIntegratedModel);
                input.beforeIntegratedModel();
                const candidate = snapshot(1);
                candidate.head = "f".repeat(40);
                candidate.files = candidate.files.filter(file => file.path === "tests/main.test.mts");
                candidate.digest = contentDigest(JSON.stringify(candidate.files));
                integrationFailure = { stage: "tests", reason: "check-failed", candidateSnapshot: candidate, isolation: {
                  step: "quality", outcome: "exit", exitCode: scenario === "integrated-assertion-type-error" ? 2 : 1,
                  diagnostics: [scenario === "integrated-assertion-outside" ? "tests/unapproved.test.mts:3:1 TEST:ERR_ASSERTION"
                    : scenario === "integrated-assertion-type-error" ? "tests/main.test.mts:2:14 TS2322"
                    : "tests/main.test.mts:3:1 TEST:ERR_ASSERTION"],
                  reviewCheckout: { head: scenario === "integrated-assertion-pr-mismatch" ? next : head,
                    base: "main", tree: integrationTree, integrationRevision: baseRevision,
                    candidateHead: scenario === "integrated-assertion-candidate-mismatch" ? head : candidate.head },
                } };
                throw new IssueDeliveryFailed(integrationFailure);
              }
              assert.equal(starts, 2, "固定集成只允许额外纠正一次");
              assert.ok(integrationFailure?.candidateSnapshot);
              assert.equal(input.reviewTarget.integrationTree, integrationTree);
              assert.deepEqual(input.failedReviewDraft, { artifact: integrationFailure.candidateSnapshot.artifact,
                sha256: integrationFailure.candidateSnapshot.sha256, evidence: integrationFailure.candidateSnapshot,
                testFiles: ["tests/main.test.mts"] });
              assert.match(input.spec.instructions, /tests\/main\.test\.mts:3:1 TEST:ERR_ASSERTION/);
              assert.deepEqual(stored.repairContinuation?.integrationAssertionRetry, {
                failure: contentDigest(JSON.stringify(stored.failure)), candidate: integrationFailure.candidateSnapshot.digest, tree: integrationTree,
              }, "重试许可必须在第二次 prepare 前持久化");
              assert.equal(stored.reviewFix?.state, "running");
              assert.ok(input.beforeIntegratedModel);
              input.beforeIntegratedModel();
              if (scenario === "integrated-assertion-interrupted") throw Error("已开工模型中断，不能再开工");
              if (scenario === "integrated-assertion-revoked-before-push") scopeCurrent = false;
              if (scenario === "integrated-assertion-again") {
                const candidate = snapshot(2);
                candidate.head = "9".repeat(40);
                const failure: DeliveryFailure = { stage: "tests", reason: "check-failed", candidateSnapshot: candidate, isolation: {
                  step: "quality", outcome: "exit", exitCode: 1, diagnostics: ["tests/other.test.mts:7:1 TEST:ERR_ASSERTION"],
                  reviewCheckout: { head, base: "main", tree: integrationTree, integrationRevision: baseRevision, candidateHead: candidate.head },
                } };
                assert.notEqual(contentDigest(JSON.stringify(failure)), contentDigest(JSON.stringify(integrationFailure)));
                throw new IssueDeliveryFailed(failure);
              }
            } else {
              assert.deepEqual(input.spec.files, ["tests/main.test.mts"]);
              assert.match(input.spec.instructions, /断言失败/);
            }
            if (scenario === "integrated-restart") throw Error("集成开工后中断");
            return prepareSuccess(input);
          }
          assert.deepEqual(input.failedReviewDraft?.testFiles, ["tests/main.test.mts"]);
          const expectedCandidate = starts === 1 ? initialCandidate : snapshot(starts - 1);
          assert.equal(input.failedReviewDraft?.evidence?.digest, expectedCandidate.digest);
          assert.equal(stored.repairContinuation?.rounds.length, starts);
          if (typeRepair) {
            const line = `tests/main.test.mts:${starts + 1}:14 ${starts === 1 ? "TS2322" : "TS2345"}`;
            assert.ok(input.spec.instructions.includes(line));
            assert.doesNotMatch(input.spec.instructions, /SOUFLOW_PRIVATE_FIXTURE|error TS2322:/);
            assert.equal(input.spec.baseRevision, head);
            assert.equal(input.reviewTarget?.head, head);
            if (real) {
              assert.ok(inspectedCandidate);
              assert.deepEqual(input.failedReviewDraft, { artifact: inspectedCandidate.artifact,
                sha256: initialCandidate.sha256, evidence: inspectedCandidate, testFiles: ["tests/main.test.mts"] });
              assert.deepEqual(stored.failure, real.failure);
            } else assert.deepEqual(input.failedReviewDraft?.evidence, expectedCandidate);
            assert.equal(stored.reviewFix?.testFailureNote, line);
            if (scenario !== "ts-location") {
              throw new IssueDeliveryFailed({ stage: "tests", reason: "check-failed", candidateSnapshot: snapshot(starts),
                isolation: { ...typeEvidence, diagnostics: [line] } });
            }
          }
          if (scenario === "restart-started") throw Error("开工后中断，没有新失败证据");
          if (["repeat", "budget", "configured-budget"].includes(scenario) || scenario === "different" && starts === 1) {
            throw new IssueDeliveryFailed({ stage: "tests", reason: "check-failed", candidateSnapshot: snapshot(starts), candidatePatch: "PRIVATE PATCH",
              isolation: { step: "quality", outcome: "exit", exitCode: 1 } });
          }
          return prepareSuccess(input);
        } });
      try {
        if (real && realRepair && restart === 0) {
          // 真实复验需要等待 Git 和编译器子进程完成，再按发布回执结束本轮。
          const [[action]] = await Promise.all([
            once(realRepair, "settled", { signal: AbortSignal.timeout(real.timeoutMs) }),
            dispatch.refresh(),
          ]);
          assert.equal(action, "review-fix-published");
        }
        for (let poll = 0; poll < 8; poll++) {
          await dispatch.refresh(); await setImmediate();
          if ((scenario === "ts-repeat" || scenario === "ts-budget") && starts > previousStarts
            && stored.reviewFix?.state === "failed") break;
          if (["restart-preflight", "concurrent"].includes(scenario) && restart === 0 && poll === 0) {
            await Promise.all([dispatch.refresh(), dispatch.refresh()]); await setImmediate();
            assert.equal(inspections, 1); assert.equal(starts, 0);
            if (scenario === "restart-preflight") { const stopped = dispatch.close(); release(); await stopped;
              assert.equal(stored.repairContinuation, undefined); assert.equal(starts, 0); }
            else release();
          }
        }
      } finally { await dispatch.close(); }
      if (scenario === "多因不完整") {
        assert.equal(starts, 0);
        assert.equal(pushes, 0);
        assert.deepEqual(stored.repairContinuation?.rounds, []);
        assert.ok(stored.repairContinuation?.stopped);
        assert.deepEqual(readIsolationEvidence(stored.failure?.isolation), expectedRejectedEvidence.get(scenario));
        assert.doesNotMatch(JSON.stringify(events), /unapproved\.test\.mts|SOUFLOW_PRIVATE_FIXTURE|error TS18003:/);
      }
      if (scenario === "ts-repeat") assert.equal(starts, 1);
      if (scenario === "ts-budget") assert.equal(starts, Math.min(restart + 1, 2));
    }
    const expected = ["different", "configured-budget", "ts-budget", "integrated-assertion", "integrated-assertion-again",
      "integrated-assertion-save-failed", "integrated-assertion-interrupted",
      "integrated-assertion-base-moved-before-push", "integrated-assertion-revoked-before-push"].includes(scenario) ? 2 : scenario === "budget" ? 3
      : ["repeat", "ts-location", "ts-repeat", "integrated-assertion-type-error", "transient", "restart-started", "restart-preflight", "concurrent", "save-failed", "managed-root", "managed-reused", "integrated", "integrated-restart",
        "integrated-checkout-interrupted", "integrated-early", "integrated-assertion-base-moved", "integrated-assertion-outside",
        "integrated-assertion-candidate-mismatch", "integrated-assertion-pr-mismatch"].includes(scenario) ? 1 : 0;
    assert.equal(starts, expected, JSON.stringify(events.map(event => (event as { details?: { action?: string } }).details?.action)));
    assert.equal(pushes, ["different", "ts-location", "transient", "restart-preflight", "concurrent", "save-failed", "managed-root", "managed-reused", "integrated",
      "integrated-checkout-interrupted", "integrated-early", "integrated-assertion", "integrated-assertion-save-failed"].includes(scenario) ? 1 : 0);
    if (rejection) {
      assert.equal(inspections, 1);
      assert.equal(stored.reviewFix?.state, "failed");
      assert.deepEqual(stored.repairContinuation?.rounds, []);
      assert.ok(stored.repairContinuation?.stopped);
      assert.equal(contentDigest(JSON.stringify(stored.failure)), initialFingerprint);
      const expectedIsolation = expectedRejectedEvidence.get(scenario);
      if (expectedIsolation) {
        assert.deepEqual(readIsolationEvidence(stored.failure?.isolation), expectedIsolation);
        assert.doesNotMatch(JSON.stringify(stored.failure), /unapproved\.test\.mts|SOUFLOW_PRIVATE_FIXTURE|error TS2322:/);
      }
    }
    if (typeRepair) {
      const key = blockingTestDiagnostic("tests/main.test.mts:2:14 TS2322")?.key;
      assert.ok(key);
      assert.deepEqual(stored.repairContinuation?.rounds[0],
        { failure: initialFingerprint, diagnostics: [key], candidate: initialCandidate.digest });
      if (real) {
        assert.equal(inspections, 1);
        const started = events.find(event => (event as { details?: { action?: string } }).details?.action === "review-fix-draft-replay-started") as
          { details: { failure: DeliveryFailure } } | undefined;
        assert.deepEqual(started?.details.failure, real.failure);
      }
      assert.equal(stored.repairContinuation?.rounds.length, expected);
      if (scenario === "ts-repeat" || scenario === "ts-budget") {
        assert.equal(stored.reviewFix?.state, "failed");
        assert.ok(stored.repairContinuation?.stopped);
        assert.ok(stored.repairContinuation?.rounds.every(round => round.failure !== contentDigest(JSON.stringify(stored.failure))));
      }
      assert.doesNotMatch(JSON.stringify(events), /SOUFLOW_PRIVATE_FIXTURE|error TS2322:/);
    }
    if (scenario === "integrated-assertion-type-error") {
      assert.equal(stored.reviewFix?.state, "failed");
      assert.deepEqual(readIsolationEvidence(stored.failure?.isolation)?.diagnostics, typeEvidence.diagnostics);
    }
    if (integratedAssertion) {
      assert.equal(inspections, 0, "集成候选使用固定失败证据，不退回普通 PR 诊断");
      assert.equal(events.filter(event => (event as { details?: { action?: string } }).details?.action === "review-fix-model-ready").length, expected);
      assert.equal(events.filter(event => (event as { details?: { action?: string } }).details?.action === "review-fix-draft-replay-started").length,
        expected === 2 ? 1 : 0);
      assert.equal(rejectedSaves, scenario === "integrated-assertion-save-failed" ? 1 : 0);
      if (expected === 2) assert.ok(stored.repairContinuation?.integrationAssertionRetry);
      else assert.equal(stored.repairContinuation?.integrationAssertionRetry, undefined);
      if (scenario === "integrated-assertion-again") {
        assert.equal(stored.reviewFix?.state, "failed");
        assert.deepEqual(stored.failure?.isolation?.diagnostics, ["tests/other.test.mts:7:1 TEST:ERR_ASSERTION"]);
      }
    }
    assert.equal(stored.reviewRepairs?.[0]?.issue, 9);
    if (traced) await subtest.test(`[AC-1] [Issue #464] ${integrated ? "集成" : "普通"}续修回读同一修复单和候选，只确认一次`, () => {
      assert.equal(pushes, 1);
      assert.equal(stored.reviewFix?.state, "complete");
      const read = (c: Claim) => issueReviewRun(JSON.parse(JSON.stringify(c)), () => tracker.repo);
      assert.equal(read(stored)?.valid, true);
      assert.equal(read({ ...stored, reviewTestFiles: [] })?.valid, false);
      assert.equal(read(stored)?.receipt?.integrationTree, integrated ? integrationTree : undefined);
      assert.equal(read({ ...stored, reviewRepairs: [] })?.valid, false);
      assert.equal(read({ ...stored, reviewRepairs: [{ ...round, issue: 11, completedHead: next }] })?.valid, false);
      const state = stored.reviewFix;
      assert.ok(state);
      const { replayedCandidate, ...incomplete } = state;
      assert.ok(replayedCandidate);
      assert.equal(read({ ...stored, reviewFix: incomplete })?.valid, false);
    });
    assert.deepEqual(stored.approval, approval);
    assert.ok(!JSON.stringify(events).includes("PRIVATE PATCH"));
    if (["repeat", "prior-repeat", "budget", "configured-budget", "restart-started", "outside", "info", "incomplete", "changed-link", "managed-changed-comment", "revoked"].includes(scenario)) {
      assert.ok(stored.repairContinuation?.stopped);
    }
    });
  }
});
