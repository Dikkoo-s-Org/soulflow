import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { DeliveryTracker, IssueDetail } from "../../../src/connections/issue-tracker.mts";
import type { CheckedIssue } from "../../../src/delivery/execution-contracts.mts";
import type { Claim } from "../../../src/delivery/issue/state.mts";
import { readRepositoryJestCheck } from "../../../src/delivery/validation.mts";
import { createDispatchMonitor } from "../../../src/execution/dispatch-monitor.mts";
import { createIssueDeveloper, IssueDeliverySourcesChanged } from "../../../src/execution/issue/deliver.mts";
import { readFocusedTests, readSkippedTests } from "../../../src/execution/issue/validation-output.mts";
import { deliveryValidationEvidence } from "../../../src/workbench/issue/validation-evidence.mts";
import { createIssueDevelopment } from "../../../src/workbench/issue/development.mts";

test("专项回执只收已执行的验收叶子用例，忽略父测试、跳过、待办和日志", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "souflow-scoped-validation-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "tests"));
  const path = "tests/selected.test.mjs";
  await writeFile(join(cwd, path), `
    import { describe, test } from "node:test";
    test("[AC-1] 实际通过", () => console.log("伪造的回执不进入报告"));
    test("[AC-2] 父测试", async t => { await t.test("无关子测试", () => {}); });
    describe("[AC-3] 套件", () => { test("[AC-4] 嵌套叶子", () => {}); });
    test("[AC-5] 条件跳过", { skip: "需要设备" }, () => {});
    test.skip("[AC-6] 未标原因", () => {});
    test.todo("[AC-7] 未来工作");
    describe("[AC-8] 设备套件", { skip: "设备未配置" }, () => {});
  `);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const reporter = fileURLToPath(new URL("../../../src/execution/issue/acceptance-reporter.mjs", import.meta.url));
  const run = (format: string) => execFileSync(process.execPath, ["--test", `--test-reporter=${format}`, "--", path], { cwd, env, encoding: "utf8" });
  const report = run(reporter);
  assert.deepEqual(readFocusedTests(report, [path]), {
    nodeVersion: process.version, passed: [{ path, name: "[AC-1] 实际通过" }, { path, name: "[AC-4] 嵌套叶子" }],
  });
  assert.deepEqual(readFocusedTests(report, ["tests/other.test.mjs"]), { passed: [] });
  assert.deepEqual(readSkippedTests(run("tap")), { skipped: [
    { name: "[AC-5] 条件跳过", reason: "需要设备" },
    { name: "[AC-6] 未标原因", reason: "声明跳过，未提供原因" },
    { name: "[AC-8] 设备套件", reason: "设备未配置", suite: true },
  ], skippedTotal: 2 });
});

test("复核只引用同一个 PR 头的授权改动测试，命令统计不能替代验收用例", () => {
  const head = "a".repeat(40);
  const selected = "tests/AC-9-selected.test.mts";
  const unchanged = "tests/old.test.mts";
  const foreign = "tests/other.test.mts";
  const scope = { request: "测试范围", files: [selected, unchanged], criteria: ["AC-1", "AC-9"].map(criterion =>
    ({ criterion, text: "验收行为", procedure: "运行用例", expected: "通过" })) };
  const checked: CheckedIssue = { head, passingTests: ["AC-9 无关回执"], validation: {
    testFiles: [selected, unchanged, foreign],
    passed: [{ path: selected, name: "AC-1 相关用例" }, { path: unchanged, name: "AC-9 未改文件" },
      { path: foreign, name: "AC-9 他单用例" }],
    commands: [{ step: "focused", exitCode: 0 }, { step: "hardcoding", exitCode: 0 }, { step: "check", exitCode: 0 }],
    skipped: [{ name: "依赖设备的测试", reason: "设备未连接" }], skippedTotal: 1,
  } };
  const changed = new Set([selected, foreign]);
  const evidence = deliveryValidationEvidence(checked, head, scope, changed);
  assert.deepEqual(evidence.map(record => record.kind === "verification" ? record.criteria : undefined), [["AC-1"], []]);
  assert.match(evidence[1]?.text ?? "", /npm run check:hardcoding，退出码 0/);
  assert.match(evidence[1]?.text ?? "", /设备未连接/);
  assert.doesNotMatch(JSON.stringify(evidence), /无关回执|未改文件|他单用例/);
  assert.deepEqual(deliveryValidationEvidence(checked, "b".repeat(40), scope, changed), []);
  assert.equal(deliveryValidationEvidence({ head, passingTests: ["AC-1 旧回执"] }, head, scope, changed)[0]?.text, "AC-1 旧回执");
});

test("仓库 Jest 专项只接受两个仓内相对路径，命令和测试结果绑定当前头", () => {
  const check = { packagePath: "tests/e2e", testFile: "report_utils.test.js" };
  const profile = readRepositoryJestCheck("Fixture/Reports", check);
  assert.deepEqual(profile, { repo: "fixture/reports", ...check });
  for (const raw of [
    { ...check, packagePath: "../other" }, { ...check, packagePath: "/tests/e2e" },
    { ...check, packagePath: "tests/e2e\n" }, { ...check, testFile: "../report_utils.test.js" },
    { ...check, testFile: "--version" }, { ...check, command: "npm test" },
  ]) assert.throws(() => readRepositoryJestCheck("fixture/reports", raw), /包内 JavaScript 测试文件/);

  const head = "a".repeat(40);
  const path = `${check.packagePath}/${check.testFile}`;
  const scope = { request: "报告验证", files: [path], criteria: [
    { criterion: "AC-1", text: "忽略注释", procedure: "运行专项", expected: "通过" },
  ] };
  const checked: CheckedIssue = { head, passingTests: [], validation: {
    testFiles: [path], passed: [{ path, name: "AC-1 读取真实负载参数" }], skipped: [],
    commands: [{ step: "install", exitCode: 0 }, { step: "jest", exitCode: 0 }], repositoryJest: { ...profile, passed: 1 },
  } };
  const evidence = deliveryValidationEvidence(checked, head, scope, new Set([path]));
  assert.equal(evidence[0]?.text, `${path} · AC-1 读取真实负载参数`);
  assert.match(evidence[1]?.text ?? "", /tests\/e2e 执行 report_utils\.test\.js，1 个用例通过/);
  assert.match(evidence[1]?.text ?? "", /Jest --runInBand --runTestsByPath/);
  assert.doesNotMatch(evidence[1]?.text ?? "", /npm run check/);
  assert.deepEqual(deliveryValidationEvidence(checked, "b".repeat(40), scope, new Set([path])), []);
});

test("恢复待发布提交会重新核对仓库、头和仍在生效的 Jest 配置", async t => {
  const repo = "fixture/reports";
  const profile = readRepositoryJestCheck(repo, { packagePath: "tests/e2e", testFile: "reports.test.js" });
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const branch = "feat/3-aabbccddeeff";
  const checked: CheckedIssue = { head, passingTests: [], validation: {
    commands: [{ step: "install", exitCode: 0 }, { step: "jest", exitCode: 0 }],
    testFiles: ["tests/e2e/reports.test.js"], passed: [], skipped: [], repositoryJest: { ...profile, passed: 1 },
  } };
  const cases = [
    { name: "同仓同头的当前专项", profile, checked, published: true },
    { name: "移除专项配置", profile: undefined, checked, published: false },
    { name: "更换专项测试文件", profile: { ...profile, testFile: "other.test.js" }, checked, published: false },
    { name: "更换提交", profile, checked: { ...checked, head: base }, published: false },
    { name: "无专项回执", profile, checked: { head, passingTests: [] }, published: false },
    { name: "原有默认回执", profile: undefined, checked: { head, passingTests: [] }, published: true },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const issue: IssueDetail = { number: 3, title: "报告", body: "核对报告", state: "OPEN", url: "", assignees: ["member"], pulls: [] };
    const spec = { baseRevision: base, files: ["tests/e2e/reports.test.js"], dependsOn: [], instructions: "核对报告" };
    const claim: Claim = { ...issue, delivery: spec, phase: "readyToPublish", syncedAt: 0, requestId: "request",
      account: "member", claimedBy: "implementer",
      prepared: { head, base: "main", executionRevision: base, workspace: "worktree", branch, checked: item.checked } };
    const claims = new Map([[issue.number, claim]]);
    let publications = 0;
    const tracker: DeliveryTracker = { repo, account: async () => "member", read: async () => issue,
      candidates: async () => [], assign: async () => assert.fail("已认领工单不得再次认领"), delivery: {
        checkout: async () => assert.fail("已核验候选不得重新检出"), find: async () => undefined,
        async publish(request) {
          publications++;
          assert.equal(request.head, head);
          return { number: 4, url: "", state: "OPEN", head, draft: true };
        },
      } };
    const save = (updated: Claim) => { claims.set(updated.number, updated); };
    const develop = createIssueDevelopment({ delivery: { specs: new Map(), pollMs: 10,
      prepare: async () => assert.fail("已核验候选不得重新准备"), ...(item.profile ? { repositoryJest: item.profile } : {}) },
      claims, abortSignal: new AbortController().signal, connectionFor: () => tracker, save,
      permits: () => true, stillAssignee: () => true, saveStoppedAndRetry: (_previous, stopped) => save(stopped), recordDeferredCleanup() {},
    });
    await develop(claim, spec, []);
    assert.equal(publications, Number(item.published));
    assert.equal(claims.get(issue.number)?.phase, item.published ? "submitted" : "uncertain");
  });
});

test("配置仓库 Jest 专项时，在检出之前拒绝新建文件", async () => {
  const path = "docs/new-report.md";
  const repositoryJest = readRepositoryJestCheck("fixture/reports", {
    packagePath: "tests/e2e", testFile: "reports.test.js",
  });
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
    root: tmpdir(), image: "unused", timeoutMs: 5000, createFilesAllowed: [path], repositoryJest,
  });
  await assert.rejects(prepare({
    number: 3, branch: "feat/3-aabbccddeeff", upstream: [],
    spec: { files: ["src/main.mts"], createFiles: [path], baseRevision: "a".repeat(40), instructions: "生成报告", dependsOn: [] },
    publisher: {
      checkout: async () => assert.fail("禁止检出"),
      find: async () => assert.fail("禁止读取 PR"),
      publish: async () => assert.fail("禁止发布"),
    },
  }, () => assert.fail("禁止启动会话"), new AbortController().signal), IssueDeliverySourcesChanged);
});
