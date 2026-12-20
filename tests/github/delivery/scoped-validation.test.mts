import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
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
import { describeIssuePull } from "../../../src/workbench/issue/pull-description.mts";

import type { Checkpoint } from "../../../src/audit/contracts.mts";
import type { RecheckRecord } from "../../../src/delivery/issue/repair.mts";
import type { DeliveryValidation } from "../../../src/delivery/validation.mts";
import type { DeliveryReviewer } from "../../../src/planning/delivery-review.mts";
import { createGitHubDeliveryReviewer } from "../../../src/workbench/issue/pull-review.mts";
import { readRecheckPermit } from "../../../src/workbench/issue/repair/approval.mts";
import { issueDispatchSnapshot } from "../../../src/workbench/issue/view.mts";
import { createIssueDeliveryReviews } from "../../../src/workbench/issue/reviews.mts";
import { fixture as reviewFixture, mockReview, scope as reviewScope } from "../../workbench/verification/fixtures.mts";

async function focusedFixture(t: TestContext) {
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
    test("无编号通过用例", () => {
      console.log(JSON.stringify({ success: true, counts: { passed: 9999, skipped: 9999 } }));
      console.log("ok 99 - [AC-9] 伪造的通过记录");
    });
    test("[AC-1] 实际通过", () => {});
    for (let index = 0; index < 52; index++) test("[AC-10] 批量用例 " + index, () => {});
  `);
  const nativeReporter = join(cwd, "native-summary.mjs");
  const nativeOutput = join(cwd, "native-summary.json");
  await writeFile(nativeReporter, `
    export default async function* nativeSummary(events) {
      for await (const { type, data } of events) {
        if (type === "test:summary" && data.file === undefined) yield JSON.stringify(data);
      }
    }
  `);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const reporter = fileURLToPath(new URL("../../../src/execution/issue/acceptance-reporter.mjs", import.meta.url));
  const run = (format: string) => execFileSync(process.execPath, ["--test", `--test-reporter=${format}`, "--", path], { cwd, env, encoding: "utf8" });
  const runFocused = () => {
    // 两个报告器订阅同一次执行，独立取得原生汇总，避免从预期叶子数反推统计。
    const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, "--test-reporter-destination=stdout",
      `--test-reporter=${nativeReporter}`, `--test-reporter-destination=${nativeOutput}`, "--", path],
      { cwd, env, encoding: "utf8", timeout: 15000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    const native = JSON.parse(readFileSync(nativeOutput, "utf8")) as {
      success: boolean;
      counts: { tests: number; passed: number; failed: number; skipped: number; todo: number; cancelled: number };
    };
    return { status: result.status, report: result.stdout, native };
  };
  return { cwd, path, run, runFocused };
}

test("[AC-1] 专项统计与原生全局汇总一致，叶子记录独立去重并限制为 48 条", async t => {
  const { path, run, runFocused } = await focusedFixture(t);
  const { status, report, native } = runFocused();
  assert.equal(status, 0);
  assert.equal(native.success, true);
  const { passed, failed, skipped, todo, cancelled, tests } = native.counts;
  assert.ok(passed > 48);
  assert.equal(failed, 0);
  assert.equal(cancelled, 0);
  assert.equal(skipped, 2);
  assert.equal(todo, 1);
  assert.equal(tests, passed + failed + skipped + todo + cancelled);
  assert.deepEqual(readFocusedTests(report, [path]), {
    nodeVersion: process.version, focusedCounts: { passed, failed, skipped, todo },
    passed: [{ path, name: "[AC-1] 实际通过" }, { path, name: "[AC-4] 嵌套叶子" },
      ...Array.from({ length: 46 }, (_, index) => ({ path, name: `[AC-10] 批量用例 ${index}` }))],
  });
  assert.deepEqual(readFocusedTests(report, ["tests/other.test.mjs"]), { passed: [] });
  const tap = run("tap");
  const tapCounts = Object.fromEntries([...tap.matchAll(/^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (\d+(?:\.\d+)?)$/gm)]
    .map(([, field, value]) => [field, Number(value)]));
  assert.deepEqual(readSkippedTests(tap), { skipped: [
    { name: "[AC-5] 条件跳过", reason: "需要设备" },
    { name: "[AC-6] 未标原因", reason: "声明跳过，未提供原因" },
    { name: "[AC-8] 设备套件", reason: "设备未配置", suite: true },
  ], skippedTotal: 2, fullCheckCounts: tapCounts });
});

test("[AC-1] 失败、取消及缺失全局汇总时不采信已通过的叶子记录", async t => {
  const { cwd, path, run, runFocused } = await focusedFixture(t);
  for (const [key, body] of [["failed", "throw Error('失败')"], ["cancelled", "return new Promise(() => {})"]] as const) {
    await writeFile(join(cwd, path), `
      import { test } from "node:test";
      test("[AC-1] 已通过", () => {});
      test("未完成的测试", () => { ${body} });
    `);
    const { status, report, native } = runFocused();
    assert.notEqual(status, 0);
    assert.ok(native.counts[key] > 0);
    assert.deepEqual(readFocusedTests(report, [path]), { passed: [] });
  }
  await writeFile(join(cwd, path), `
    import { test } from "node:test";
    test("[AC-1] 已通过", () => {});
  `);
  const partial = join(cwd, "without-global.mjs");
  const reporter = new URL("../../../src/execution/issue/acceptance-reporter.mjs", import.meta.url);
  await writeFile(partial, `
    import reporter from ${JSON.stringify(reporter.href)};
    export default async function* withoutGlobal(events) {
      async function* fileEvents() {
        for await (const event of events) {
          if (event.type !== "test:summary" || event.data.file !== undefined) yield event;
        }
      }
      yield* reporter(fileEvents());
    }
  `);
  const output = run(partial);
  assert.equal(output, "null");
  assert.deepEqual(readFocusedTests(output, [path]), { passed: [] });
});

test("[AC-1] 畸形和矛盾的新报告不降级采信，合法旧报告不补造统计", () => {
  const path = "tests/selected.test.mjs";
  const row = { path, name: "[AC-1] 真实通过" };
  const legacy = { nodeVersion: process.version, passed: [row] };
  const counts = { tests: 3, passed: 1, failed: 0, skipped: 1, todo: 1, cancelled: 0 };
  const report = { ...legacy, success: true, counts };
  const read = (raw: unknown) => readFocusedTests(JSON.stringify(raw), [path]);
  const rejected = { passed: [] };
  assert.deepEqual(read(legacy), legacy);
  assert.deepEqual(read(report), { ...legacy, focusedCounts: { passed: 1, failed: 0, skipped: 1, todo: 1 } });
  assert.deepEqual(read({ ...report, passed: [], counts: { ...counts, tests: 2, passed: 0 } }), {
    nodeVersion: process.version, passed: [], focusedCounts: { passed: 0, failed: 0, skipped: 1, todo: 1 },
  });
  assert.deepEqual(readFocusedTests("{", [path]), rejected);
  assert.deepEqual(readFocusedTests(`日志\n${JSON.stringify(report)}`, [path]), rejected);
  for (const invalid of [null, {}, { ...legacy, success: true }, { ...legacy, counts },
    { ...report, success: false }, { ...report, success: 1 }, { ...report, counts: null },
    { ...report, counts: {} }, { ...report, file: path }, { ...legacy, summary: null }]) {
    assert.deepEqual(read(invalid), rejected);
  }
  for (const key of Object.keys(counts)) {
    const partial: Record<string, number> = { ...counts };
    delete partial[key];
    assert.deepEqual(read({ ...report, counts: partial }), rejected, key);
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "0", null]) {
      assert.deepEqual(read({ ...report, counts: { ...counts, [key]: value } }), rejected, key);
    }
  }
  for (const changes of [{ tests: 4 }, { tests: 4, failed: 1 }, { tests: 4, cancelled: 1 },
    { tests: 2, passed: 0 }, { tests: Number.MAX_SAFE_INTEGER, passed: Number.MAX_SAFE_INTEGER }]) {
    assert.deepEqual(read({ ...report, counts: { ...counts, ...changes } }), rejected);
  }
  assert.deepEqual(read({ ...report, passed: [row, row] }), rejected);
  assert.deepEqual(read({ ...report, passed: Array.from({ length: 49 }, () => row),
    counts: { ...counts, tests: 51, passed: 49 } }), rejected);
  assert.deepEqual(read({ ...report, passed: [{ ...row, path: "tests/other.test.mjs" }] }), rejected);
  assert.deepEqual(read({ ...report, passed: [{ ...row, name: "没有编号" }] }), rejected);
});

test("[AC-2] 真实专项统计随 checked 保存恢复，仅在当前提交的完整授权范围展示", async t => {
  const { cwd, path, run, runFocused } = await focusedFixture(t);
  const { status, report, native } = runFocused();
  assert.equal(status, 0);
  const focused = readFocusedTests(report, [path]);
  const { passed, failed, skipped, todo } = native.counts;
  assert.deepEqual(focused.focusedCounts, { passed, failed, skipped, todo });
  assert.equal(focused.passed.length, 48);
  assert.ok(passed > focused.passed.length);
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const issue: IssueDetail = { number: 3, title: "专项统计", body: "> 可演示结果：恢复后仍能读懂专项检查\n> password=synthetic-secret", state: "OPEN", url: "", assignees: ["member"], pulls: [] };
  const spec = { baseRevision: base, files: [path], dependsOn: [], instructions: "核对专项统计" };
  const checked: CheckedIssue = { head, passingTests: [], validation: {
    testFiles: [path], ...focused, ...readSkippedTests(run("tap")), stripTypes: true,
    commands: [{ step: "install", exitCode: 0 }, { step: "focused", exitCode: 0 },
      { step: "hardcoding", exitCode: 0 }, { step: "check", exitCode: 0 }],
  } };
  const initial: Claim = { ...issue, delivery: spec, phase: "developing", syncedAt: 0, requestId: "request",
    account: "member", claimedBy: "implementer" };
  const receipt = join(cwd, "checked.json");
  const restore = () => JSON.parse(readFileSync(receipt, "utf8")) as Claim;
  let preparations = 0;
  let publications = 0;
  const develop = async (claim: Claim, interrupt: boolean) => {
    const claims = new Map([[issue.number, claim]]);
    const save = (updated: Claim) => {
      claims.set(updated.number, updated);
      writeFileSync(receipt, JSON.stringify(updated));
    };
    const tracker: DeliveryTracker = { repo: "fixture/reports", account: async () => "member",
      async read() {
        if (interrupt && claims.get(issue.number)?.phase === "readyToPublish") throw Error("模拟发布前断线");
        return issue;
      },
      candidates: async () => [], assign: async () => assert.fail("不得重新认领"), delivery: {
        checkout: async () => assert.fail("不得重新检出"), find: async () => undefined,
        async publish(request) {
          publications++;
          assert.equal(request.head, head);
          assert.equal(checked.head, request.head);
          assert.equal(request.title, "专项统计");
          assert.ok(request.body);
          assert.match(request.body, /恢复后仍能读懂专项检查/);
          assert.match(request.body, /依赖安装、相关测试、硬编码检查、仓库全量检查/);
          assert.doesNotMatch(request.body, /synthetic-secret|Closes|#/);
          return { number: 4, url: "", state: "OPEN", head, draft: true };
        },
      } };
    const execute = createIssueDevelopment({ delivery: { specs: new Map(), pollMs: 10,
      async prepare({ branch }) {
        preparations++;
        return { head, base: "main", executionRevision: base, workspace: cwd, branch, checked };
      } }, claims, abortSignal: new AbortController().signal, connectionFor: () => tracker, save,
      permits: () => true, stillAssignee: () => true, saveStoppedAndRetry: (_previous, stopped) => save(stopped),
      recordDeferredCleanup() {},
    });
    await execute(claim, spec, []);
  };
  await develop(initial, true);
  const pending = restore();
  assert.equal(pending.phase, "readyToPublish");
  assert.deepEqual(pending.prepared?.checked, checked);
  assert.equal(publications, 0);
  await develop(pending, false);
  const saved = restore();
  assert.equal(saved.phase, "submitted");
  assert.equal(preparations, 1);
  assert.equal(publications, 1);
  assert.deepEqual(saved.checked, checked);
  const restored = saved.checked;
  assert.ok(restored?.validation);
  const validation = restored.validation;
  const counts = validation.focusedCounts;
  assert.ok(counts);
  assert.deepEqual(counts, { passed, failed, skipped, todo });
  assert.equal(restored.head, head);
  const unchanged = "tests/unchanged.test.mjs";
  const foreign = "tests/foreign.test.mjs";
  const scope = { request: "专项验收", files: [path, unchanged], criteria: Array.from({ length: 10 }, (_, index) =>
    ({ criterion: `AC-${index + 1}`, text: "核对行为", procedure: "执行专项", expected: "通过" })) };
  const changed = new Set([path, foreign]);
  const evidence = deliveryValidationEvidence(restored, head, scope, changed, 3).evidence;
  assert.deepEqual(evidence.map(item => item.kind === "verification" ? item.criteria : undefined),
    Array.from({ length: 49 }, () => []));
  assert.deepEqual(evidence.slice(0, 48).map(item => item.text), focused.passed.map(test => `${path} · ${test.name}`));
  const commands = evidence.find(item => item.id === "verification:commands");
  assert.ok(commands);
  assert.ok(commands.text.includes(`Node 专项通过 ${passed} 个，失败 ${failed} 个，跳过 ${skipped} 个，待办 ${todo} 个。`));
  assert.ok(commands.text.includes(`专项使用 Node ${process.version}。`));
  assert.match(commands.text, /node --test --experimental-strip-types，退出码 0/);
  assert.match(commands.text, /npm run check:hardcoding，退出码 0/);
  assert.match(commands.text, /npm run check，退出码 0/);
  assert.match(commands.text, /全量跳过 2 个测试用例/);
  assert.match(commands.text, /需要设备/);
  assert.match(commands.text, /设备未配置/);
  assert.doesNotMatch(JSON.stringify(evidence), /9999|伪造的通过记录|父测试|未来工作/);
  assert.deepEqual(deliveryValidationEvidence(restored, base, scope, changed, 3).evidence, []);
  const hidden = (candidate: typeof validation, files = changed) => {
    const records = deliveryValidationEvidence({ ...restored, validation: candidate }, head, scope, files, 3).evidence;
    const command = records.find(item => item.id === "verification:commands");
    assert.ok(command && command.kind === "verification");
    assert.deepEqual(command.criteria, []);
    assert.doesNotMatch(command.text, /Node 专项通过/);
    if (!candidate.repositoryJest) assert.match(command.text, /全量跳过 2 个测试用例/);
    return records;
  };
  hidden({ ...validation, commands: validation.commands.filter(command => command.step !== "focused") });
  hidden({ ...validation, testFiles: [] });
  hidden(validation, new Set());
  hidden({ ...validation, testFiles: [unchanged], passed: [] });
  hidden({ ...validation, testFiles: [foreign], passed: [] });
  for (const extra of [unchanged, foreign]) {
    const mixed = hidden({ ...validation, testFiles: [path, extra] });
    assert.deepEqual(mixed.slice(0, 48), evidence.slice(0, 48));
  }
  for (const invalid of [{ passed: 47 }, { failed: 1 }, { skipped: -1 }, { todo: 0.5 },
    { passed: Number.MAX_SAFE_INTEGER + 1 }, { passed: Number.MAX_SAFE_INTEGER }]) {
    hidden({ ...validation, focusedCounts: { ...counts, ...invalid } });
  }
  const legacy = { ...validation };
  delete legacy.focusedCounts;
  assert.deepEqual(hidden(legacy).slice(0, 48), evidence.slice(0, 48));
  const jest = hidden({ ...validation, commands: [{ step: "jest", exitCode: 0 }], repositoryJest: {
    repo: "fixture/reports", packagePath: "tests", testFile: "selected.test.mjs", passed: 48,
  } });
  assert.match(jest.find(item => item.id === "verification:commands")?.text ?? "", /Jest --runInBand --runTestsByPath/);
});

test("[AC-2] 说明只使用首段单行安全目标，脏输入回退且回执严格绑定当前提交", () => {
  const head = "a".repeat(40);
  const issue = { title: "完善草稿说明", body: "> 可演示结果：读者能理解目标\n> 后续文字不得拼接" };
  const checked: CheckedIssue = { head, passingTests: ["不得作为检查的日志"], validation: {
    commands: [{ step: "install", exitCode: 0 }, { step: "focused", exitCode: 0 },
      { step: "hardcoding", exitCode: 0 }, { step: "check", exitCode: 0 }, { step: "jest", exitCode: 0 }],
    testFiles: [], passed: [], skipped: [],
  } };
  const valid = describeIssuePull(issue, checked, head);
  assert.equal(valid.title, issue.title);
  assert.match(valid.body, /预期变化[\s\S]+读者能理解目标[\s\S]+创建草稿时已成功运行的检查[\s\S]+合并前请确认/);
  assert.ok(valid.body.includes("依赖安装、相关测试、硬编码检查、仓库全量检查、Jest 专项测试"));
  assert.ok(valid.body.includes(head.slice(0, 8)));
  assert.doesNotMatch(valid.body, /后续文字|不得作为检查的日志|Closes|#/);

  const dirty = ["password=synthetic-secret", `ghp_${"x".repeat(24)}`, "控制\u0000字符", "控制\u001b字符",
    "控制\u0085字符", "隐藏\u200b字符", "换行\u2028字符", "@someone", "https://example.invalid/path",
    "密码是synthetic-secret", "API key synthetic-example", "登录口令为 synthetic-example", "Authorization Basic c3ludGhldGlj",
    "token synthetic-example", "pin 123456", "Closes GH-99", head, "www.example.invalid",
    "[链接](https://example.invalid)", "Closes #99", "Fixes owner/repo#99"];
  for (const text of dirty) {
    for (const input of [
      { title: text, body: `> 可演示结果：${text}\n> 后续内容` },
      { title: issue.title, body: `> 可演示结果：${text}\n> 后续内容` },
    ]) {
      const output = describeIssuePull(input, checked, head);
      assert.equal(output.title, input.title === issue.title ? issue.title : "工单改动说明");
      assert.equal(output.body.split("\n")[2], output.title);
      const combined = `${output.title}\n${output.body}`;
      assert.doesNotMatch(combined, /synthetic-secret|ghp_x+|@|https?:|www\.|#|后续内容/i);
      assert.doesNotMatch(combined.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      assert.match(output.body, /^\*\*预期变化/);
      assert.ok(Array.from(output.title).length <= 120);
    }
  }
  for (const body of ["", "> 普通首段\n\n> 可演示结果：不得采用", "普通说明\n> 可演示结果：不得采用", "> 可演示结果：\n> 不得拼接"]) {
    assert.equal(describeIssuePull({ title: issue.title, body }, undefined, head).body.split("\n")[2], issue.title);
  }
  assert.equal(describeIssuePull({ title: "@someone", body: "" }, undefined, head).title, "工单改动说明");
  assert.equal(describeIssuePull({ title: "长".repeat(200), body: "" }, undefined, head).title.length, 120);
  assert.equal(describeIssuePull({ title: issue.title, body: `> 可演示结果：${"长".repeat(300)}` }, undefined, head)
    .body.split("\n")[2], `${"长".repeat(239)}…`);

  const receipt = (commands: unknown) => ({ ...checked, validation: { ...checked.validation, commands } }) as unknown as CheckedIssue;
  for (const candidate of [undefined, { head, passingTests: [] }, { ...checked, head: "b".repeat(40) },
    receipt([]), receipt([{ step: "focused", exitCode: 1 }]), receipt([{ step: "unknown-check", exitCode: 0 }]),
    receipt([{ step: "focused", exitCode: 0 }, { step: "focused", exitCode: 1 }])]) {
    const output = describeIssuePull(issue, candidate, head);
    assert.match(output.body, /待核实/);
    assert.doesNotMatch(output.body, /已成功运行|aaaaaaaa/);
    assert.match(output.body, /GitHub CI/);
  }
  const mixed = describeIssuePull(issue, receipt([
    { step: "check", exitCode: 0 }, { step: "focused", exitCode: 1 },
    { step: "unknown-check", exitCode: 0 }, { step: "password=synthetic-secret", exitCode: 0 },
  ]), head);
  assert.match(mixed.body, /仓库全量检查/);
  assert.doesNotMatch(mixed.body, /相关测试|unknown-check|synthetic-secret/);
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
    passed: [{ path: selected, name: "[AC-1] [Issue #3] 相关用例" }, { path: unchanged, name: "AC-9 未改文件" },
      { path: foreign, name: "AC-9 他单用例" }],
    commands: [{ step: "focused", exitCode: 0 }, { step: "hardcoding", exitCode: 0 }, { step: "check", exitCode: 0 }],
    skipped: [{ name: "依赖设备的测试", reason: "设备未连接" }], skippedTotal: 1,
  } };
  const changed = new Set([selected, foreign]);
  const evidence = deliveryValidationEvidence(checked, head, scope, changed, 3).evidence;
  assert.deepEqual(evidence.map(record => record.kind === "verification" ? record.criteria : undefined), [[], []]);
  assert.match(evidence[0]?.text ?? "", /相关用例/);
  assert.match(evidence[1]?.text ?? "", /npm run check:hardcoding，退出码 0/);
  assert.match(evidence[1]?.text ?? "", /设备未连接/);
  assert.doesNotMatch(JSON.stringify(evidence), /无关回执|未改文件|他单用例/);
  assert.deepEqual(deliveryValidationEvidence(checked, "b".repeat(40), scope, changed, 3).evidence, []);
  assert.equal(deliveryValidationEvidence({ head, passingTests: ["AC-1 旧回执"] }, head, scope, changed, 3).evidence[0]?.text, "AC-1 旧回执");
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
    testFiles: [path], passed: [{ path, name: "[AC-1] [Issue #3] 读取真实负载参数" }], skipped: [],
    commands: [{ step: "install", exitCode: 0 }, { step: "jest", exitCode: 0 }], repositoryJest: { ...profile, passed: 1 },
  } };
  const evidence = deliveryValidationEvidence(checked, head, scope, new Set([path]), 3).evidence;
  assert.equal(evidence[0]?.text, `${path} · [AC-1] [Issue #3] 读取真实负载参数`);
  assert.deepEqual(evidence[0]?.kind === "verification" && evidence[0].criteria, []);
  assert.match(evidence[1]?.text ?? "", /tests\/e2e 执行 report_utils\.test\.js，1 个用例通过/);
  assert.match(evidence[1]?.text ?? "", /Jest --runInBand --runTestsByPath/);
  assert.doesNotMatch(evidence[1]?.text ?? "", /npm run check/);
  assert.deepEqual(deliveryValidationEvidence(checked, "b".repeat(40), scope, new Set([path]), 3).evidence, []);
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
          assert.ok(request.body);
          if (item.profile) assert.match(request.body, /Jest 专项测试/);
          else assert.match(request.body, /待核实/);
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

async function publishedFixture(t: TestContext) {
  const f = await reviewFixture(t, 466);
  const { claim, tracker, head, integration, root } = f;
  assert.ok(claim.pull && claim.delivery && claim.approval && claim.target);
  const path = "tests/device.test.mts";
  const scope = { ...reviewScope, files: [...reviewScope.files, path] };
  claim.delivery.files = [...scope.files];
  claim.pull.baseRevision = integration;
  claim.target.branch = "feat/466-0123456789ab";
  const permit = { repo: tracker.repo, issue: claim.number, issueRevision: claim.approval.issueRevision, pull: claim.pull.number,
    head, base: "main", baseRevision: integration };
  const validation: DeliveryValidation = { commands: [{ step: "install", exitCode: 0 }, { step: "focused", exitCode: 0 },
    { step: "check", exitCode: 0 }], testFiles: [path], skipped: [], passed: [
      { path, name: "[AC-1] [Issue #466] 设备上线" }, { path, name: "[AC-2] [Issue #465] 其他工单" },
    ] };
  validation.focusedRun = { counts: { passed: 2, failed: 0, skipped: 0, todo: 0, suites: 0 },
    events: validation.passed.map((test, index) => ({ ...test, kind: "leaf", status: "passed", line: index + 1, column: 1 })) };
  const remote = tracker.delivery;
  const control = { allowed: true, approved: true, runs: 0, checkouts: 0, during: () => {}, reviewing: () => {} };
  remote.reviewChanges = async () => ({ mergeBase: head, files: scope.files.map(path => ({ path, diff: "+guarded" })) });
  remote.checkoutPublished = async (_root, target) => {
    assert.deepEqual(target, { branch: claim.target?.branch, head });
    control.checkouts++;
  };
  const records: RecheckRecord[] = [];
  const store: Checkpoint<RecheckRecord> = {
    save: (id, item) => { assert.equal(item.id, id); records.push(structuredClone(item)); return true; },
    load: validate => records.slice(-1).map(item => {
      if (validate?.(item, { area: "rechecks", id: item.id, version: 1 })) throw Error("回执损坏");
      return structuredClone(item);
    }),
  };
  const packets = new Map<string, string>();
  const reviewer: DeliveryReviewer = async (axis, packet, signal) => {
    control.reviewing();
    packets.set(axis, JSON.stringify(packet.evidence));
    const output = await mockReview(axis, packet, signal);
    return packet.evidence.some(item => item.text.includes("隔离补验摘要"))
      ? output?.replaceAll("夹具观测", "隔离补验摘要") : output;
  };
  const claims = new Map([[466, claim]]);
  const open = (raw: string | null = JSON.stringify(permit), trusted?: Parameters<typeof createGitHubDeliveryReviewer>[3]) => {
    const review = createGitHubDeliveryReviewer(root, () => control.approved ? scope : undefined, reviewer, trusted, undefined,
      raw === null ? undefined : { raw, repo: tracker.repo, image: "fixture", timeoutMs: 1000, store, execute: async input => {
        assert.equal(records.at(-1)?.state, "started");
        control.runs++;
        await input.checkout(root, input.signal);
        control.during();
        return { tree: "e".repeat(40), validation };
      } });
    const service = createIssueDeliveryReviews({ claims, delivery: { review, reviewScopeCurrent: () => control.approved },
      repo: tracker.repo, signal: new AbortController().signal, maxActive: 1, connectionFor: () => tracker,
      save: c => { claims.set(c.number, c); }, log: () => true, permits: () => control.allowed, syncDelivery: async () => {} });
    const queue = () => service.queueReview(claims.get(466) ?? claim, tracker, remote, false);
    const finish = async () => {
      queue();
      await Promise.all(service.pending());
      return service.reviewStatus("flow", "member")[0]?.reviews.at(-1);
    };
    return { service, queue, finish };
  };
  return { ...f, open, control, claims, records, packets, permit, validation, remote };
}

test("[AC-1] [Issue #466] 未执行和明确获准的换头各补验一次，双项复核引用同一结果且保留原授权", async t => {
  for (const moved of [false, true]) {
    const { open, claim, records, packets, control, integration, validation, claims } = await publishedFixture(t);
    if (moved) {
      claim.checked = { head: integration, passingTests: [], validation };
      assert.ok(claim.target);
      claim.target.head = integration;
    }
    const before = structuredClone(claim);
    const first = open();
    first.queue();
    assert.equal(first.queue(), false);
    const review = await first.finish();
    const result = records.at(-1);
    assert.ok(result?.state === "complete" && review?.current);
    assert.deepEqual(records.map(row => row.state), ["started", "complete"]);
    assert.deepEqual(review.evidenceSummary?.criteria.map(row => row.passedTests), [1, 0]);
    assert.deepEqual([...packets.keys()].sort(), ["implementation", "requirements"]);
    for (const packet of packets.values()) assert.ok(packet.includes(result.digest));
    assert.ok(review.requirements?.criteria[0]?.evidence.some(item => item.ref.startsWith("verification:")));
    assert.ok(!JSON.stringify(review).includes(result.authorization));
    const list = JSON.stringify(issueDispatchSnapshot("a/b", claims, [], true));
    assert.ok(!list.includes(result.digest) && !list.includes(result.authorization));
    assert.deepEqual(claim, before);
    assert.deepEqual(claims.get(466)?.checked, before.checked);
    assert.deepEqual(claims.get(466)?.target, before.target);
    packets.clear();
    assert.ok((await open().finish())?.current);
    assert.equal(packets.size, 0);
    claims.set(466, before);
    assert.ok((await open().finish())?.current);
    assert.equal(packets.size, 2);
    assert.equal(control.runs, 1);
    assert.equal(control.checkouts, 1);
  }
});

test("[AC-1] [Issue #466] 复用当前漏传和零计数证据，外部受控证明不触发隔离检查", async t => {
  const { open, claim, validation, control, tracker, now, write, head, claims } = await publishedFixture(t);
  for (const passed of [validation.passed, []]) {
    const { focusedRun, ...summary } = validation;
    claims.set(466, { ...claim, checked: { head, passingTests: [], validation: { ...summary, passed,
      ...(passed.length && focusedRun ? { focusedRun } : {}) } } });
    const row = await open().finish();
    assert.equal(row?.evidenceSummary?.criteria[0]?.passedTests, passed.length ? 1 : 0);
  }
  claims.set(466, claim);
  const row = await open(undefined, { repo: tracker.repo, configs: await write(), now: () => now }).finish();
  assert.equal(row?.status, "pass");
  assert.equal(control.runs, 0);
});

test("[AC-1] [Issue #466] 缺少精确许可、关联或认领、关闭、越界及计划撤销均不执行", async t => {
  const { open, permit, control, claim, claims, remote } = await publishedFixture(t);
  for (const value of [null, [permit], { ...permit, repo: "c/d" }, { ...permit, head: "" }, { ...permit, extra: true }]) {
    assert.throws(() => readRecheckPermit(JSON.stringify(value), permit.repo));
  }
  await open(null).finish();
  for (const diff of [{ issue: 1 }, { pull: 1 }, { base: "release" }, { issueRevision: "e".repeat(64) },
    { head: "a".repeat(40) }, { baseRevision: "b".repeat(40) }]) {
    claims.set(466, claim);
    await open(JSON.stringify({ ...permit, ...diff })).finish();
  }
  assert.ok(claim.pull);
  for (const diff of [{ assignees: [] }, { state: "CLOSED" }, { observedReviewLink: false },
    { pull: { ...claim.pull, state: "MERGED" } }, { pull: { ...claim.pull, state: "CLOSED" } }]) {
    claims.set(466, { ...claim, ...diff });
    await open().finish();
  }
  claims.set(466, claim);
  control.approved = false;
  await open().finish();
  control.approved = true;
  control.allowed = false;
  await open().finish();
  control.allowed = true;
  remote.reviewChanges = async () => ({ mergeBase: permit.head, files: [{ path: "src/outside.mts", diff: "+other" }] });
  await open().finish();
  assert.equal(control.runs, 0);
});

test("[AC-2] [Issue #466] 中断、命令失败和损坏的完成结果重启后均不重跑", async t => {
  for (const state of ["started", "failed", "corrupt"]) {
    const { open, records, control, claim, claims } = await publishedFixture(t);
    if (state === "failed") control.during = () => { throw Error("检查退出"); };
    await open().finish();
    if (state === "started") records.splice(1);
    const row = records.at(-1);
    if (state === "corrupt") {
      assert.ok(row?.state === "complete");
      row.validation.passed = [];
    } else assert.equal(row?.state, state);
    claims.set(466, claim);
    const restored = await open().finish();
    assert.deepEqual(restored?.evidenceSummary?.criteria.map(item => item.passedTests), [0, 0]);
    assert.equal(control.runs, 1);
  }
});

test("[AC-2] [Issue #466] 补验与复核期间换头、换目标、撤权或变更认领不采纳旧结论", async t => {
  for (const step of ["during", "reviewing"] as const) {
    for (const change of ["head", "baseRevision", "assignee", "permission", "plan"]) {
      const { open, control, claim, claims } = await publishedFixture(t);
      control[step] = () => {
        if (change === "permission") control.allowed = false;
        else if (change === "plan") control.approved = false;
        else if (change === "assignee") claims.set(466, { ...claim, assignees: [] });
        else if (claim.pull) claims.set(466, { ...claim, pull: { ...claim.pull, [change]: "9".repeat(40) } });
      };
      assert.equal(await open().finish(), undefined);
      assert.equal(control.runs, 1);
    }
  }
});

test("[AC-2] [Issue #466] 恢复认领后重新判断资格，外部证明与已存补验一起复核", async t => {
  const { open, control, claim, claims, records, write, now, tracker } = await publishedFixture(t);
  claims.set(466, { ...claim, assignees: [] });
  control.reviewing = () => { claims.set(466, claim); };
  const first = open();
  assert.equal(await first.finish(), undefined);
  control.reviewing = () => {};
  assert.ok((await first.finish())?.current);
  const result = records.at(-1);
  assert.ok(result?.state === "complete");
  const restored = await open(undefined, { repo: tracker.repo, configs: await write(), now: () => now }).finish();
  assert.equal(restored?.evidenceSummary?.criteria[0]?.passedTests, 1);
  assert.equal(restored?.evidenceSummary?.criteria[1]?.outcome, "pass");
  assert.equal(control.runs, 1);
});

test("[AC-1] [Issue #466] 多仓启动拒绝补验配置，后续子进程不继承许可", () => {
  const script = `import { runWorkbenchCli } from "./src/workbench/cli.mts";
    import { execFileSync } from "node:child_process";
    import assert from "node:assert/strict";
    process.argv.push("--codex");
    await assert.rejects(runWorkbenchCli(() => assert.fail(), "127.0.0.1"), /SOULFLOW_GITHUB_RECHECK/);
    execFileSync(process.execPath, ["-e", 'if ("SOULFLOW_GITHUB_RECHECK" in process.env) process.exit(1)']);`;
  execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], {
    env: { PATH: process.env.PATH, SOULFLOW_GITHUB_CLAIMS: "1", SOULFLOW_GITHUB_CONVERSATION_DELIVERY: "1",
      SOULFLOW_GITHUB_CHECK_IMAGE: "fixture", SOULFLOW_GITHUB_RECHECK: "{}",
      SOULFLOW_GITHUB_REPOSITORIES: JSON.stringify([{ repo: "a/b", workspace: process.cwd(), members: { member: "member" } }]) },
    stdio: "pipe",
  });
});

test("[AC-2] [Issue #466] 目标推进后正常轮询可复核新目标，不继承旧目标的失败", async t => {
  const { open, claim, remote } = await publishedFixture(t);
  assert.ok(claim.pull && remote.reviewChanges);
  let calls = 0;
  const changes = remote.reviewChanges;
  remote.reviewChanges = async (...args) => {
    if (++calls === 1) throw Error("目标已变化");
    return changes(...args);
  };
  const service = open(null);
  assert.equal(await service.finish(), undefined);
  assert.equal(await service.finish(), undefined);
  assert.equal(calls, 1);
  claim.pull.baseRevision = "9".repeat(40);
  assert.ok((await service.finish())?.current);
  assert.equal(calls, 2);
});

test("[AC-1] [Issue #494] 换头仅有一项外证时按当版许可补验一次，同版记录迟到后重启不重复运行", async t => {
  const { open, tracker, now, write, bundle, control, claim, claims, head, validation, integration, records, packets } = await publishedFixture(t);
  assert.ok(claim.target);
  claim.target.head = integration;
  const configs = await write({ ...bundle, results: bundle.results.slice(1) });
  const trusted = { repo: tracker.repo, configs, now: () => now };
  const first = await open(undefined, trusted).finish();
  const result = records.at(-1);
  assert.ok(first?.current && result?.state === "complete");
  assert.ok("recheckDigest" in first && first.recheckDigest === result.digest);
  assert.equal(first.evidenceSummary?.criteria[0]?.passedTests, 1);
  assert.equal(first.evidenceSummary?.criteria[1]?.outcome, "pass");
  assert.equal(packets.size, 2);
  const saved = claims.get(466);
  assert.ok(saved);
  claims.set(466, { ...saved, checked: { head, passingTests: [], validation } });
  const late = await open(undefined, trusted).finish();
  assert.ok(late?.current);
  assert.ok("recheckDigest" in late && late.recheckDigest === result.digest);
  const count = claims.get(466)?.deliveryReviews?.length;
  packets.clear();
  for (let i = 0; i < 3; i++) assert.ok((await open(undefined, trusted).finish())?.current);
  assert.equal(packets.size, 0);
  assert.equal(claims.get(466)?.deliveryReviews?.length, count);
  // 同头损坏凭据不能借用补验取得通过，也不应让相同拦截在每次轮询后失效。
  const damaged = JSON.parse(JSON.stringify({ ...claims.get(466), checked: { head, passingTests: [], deviceRunReceipt: {} } }));
  claims.set(466, damaged);
  for (const results of [bundle.results.slice(1), bundle.results, bundle.results.map(row => ({ ...row, outcome: "fail" as const }))]) {
    const proof = { ...trusted, configs: await write({ ...bundle, results }) };
    const blocked = await open(undefined, proof).finish();
    assert.ok(blocked?.current);
    assert.notEqual(blocked.status, "pass");
    packets.clear();
    for (let i = 0; i < 3; i++) assert.ok((await open(undefined, proof).finish())?.current);
    assert.equal(packets.size, 0);
  }
  assert.equal(control.runs, 1);
  assert.equal(control.checkouts, 1);
});

test("[AC-2] [Issue #494] 只含旧通过名单的补验不能提供当前通过资格", async t => {
  const { open, validation, control } = await publishedFixture(t);
  delete validation.focusedRun;
  const result = await open().finish();
  assert.ok(result?.current);
  assert.equal(result.evidenceSummary?.criteria[0]?.passedTests, 0);
  assert.notEqual(result.status, "pass");
  assert.equal(control.runs, 1);
});

test("[AC-2] [Issue #466] 仅第一项有受控证明时，第二项仍显示缺运行证据", async t => {
  const { open, tracker, now, write, bundle, control } = await publishedFixture(t);
  const configs = await write({ ...bundle, results: bundle.results.slice(0, 1) });
  const row = await open(undefined, { repo: tracker.repo, configs, now: () => now }).finish();
  assert.ok(row && "missing" in row);
  assert.deepEqual(row.missing, [{ criterion: "AC-2", items: ["缺当前提交运行证据"] }]);
  assert.equal(control.runs, 0);
});

test("[AC-2] [Issue #466] 已存复核摘要损坏时只重组证据，不重跑检查", async t => {
  const { open, claims, packets, control } = await publishedFixture(t);
  assert.ok((await open().finish())?.current);
  const current = claims.get(466);
  const receipt = current?.deliveryReviews?.at(-1)?.receipt;
  assert.ok(current && receipt);
  Object.assign(receipt, { recheckDigest: "0".repeat(64) });
  packets.clear();
  const restart = open();
  assert.equal(restart.service.currentDeliveryReview(current), undefined);
  assert.ok((await restart.finish())?.current);
  assert.equal(packets.size, 2);
  assert.equal(control.runs, 1);
});

test("[AC-1] [Issue #466] 复用现有结果时远端撤回认领，即使本地尚未轮询也不能保存", async t => {
  const { open, control, claim, validation, head, tracker } = await publishedFixture(t);
  claim.checked = { head, validation, passingTests: [] };
  const read = tracker.read;
  control.reviewing = () => { tracker.read = async number => ({ ...await read(number), assignees: [] }); };
  assert.equal(await open().finish(), undefined);
  assert.equal(control.runs, 0);
});
