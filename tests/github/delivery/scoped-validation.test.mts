import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { CheckedIssue } from "../../../src/delivery/execution-contracts.mts";
import { readFocusedTests, readSkippedTests } from "../../../src/execution/issue/validation-output.mts";
import { deliveryValidationEvidence } from "../../../src/workbench/issue/validation-evidence.mts";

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
