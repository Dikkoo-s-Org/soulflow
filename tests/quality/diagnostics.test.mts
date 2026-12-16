import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { IssueDeliveryFailed, IssueVerificationUncertain, type PrepareIssue } from "../../src/delivery/execution-contracts.mts";
import { createIssueDeveloper } from "../../src/execution/issue/deliver.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { createCodexAdmission } from "../../src/execution/codex/admission.mts";
import type { startCodexReadOnlyTask } from "../../src/execution/codex/attempt.mts";
import { sha256Hex, sha256HexPattern } from "../../src/integrity/sha256.mts";
import { focusedIssueCheckFailure } from "../../src/execution/issue/isolation.mts";
import { runLocalProposal } from "../../src/execution/issue/local-proposal.mts";
import { readFocusedTests } from "../../src/execution/issue/validation-output.mts";
import { blockingTestDiagnostic, diagnoseIsolationFailure, readAssertionDiagnostics, readIsolationEvidence } from "../../src/execution/isolation-evidence.mts";

async function guardedDeveloper(t: TestContext, startTask: typeof startCodexReadOnlyTask) {
  const root = await mkdtemp(join(tmpdir(), "souflow-start-guard-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (cwd: string, args: string[]) => {
    const result = spawnSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const repository = join(root, "repository");
  await mkdir(repository);
  git(repository, ["init", "--initial-branch=main"]);
  await writeFile(join(repository, "example.mts"), "export const value = 1;\n");
  git(repository, ["add", "example.mts"]);
  git(repository, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
    "commit", "-m", "fixture"]);
  const revision = git(repository, ["rev-parse", "HEAD"]);
  const publisher: Parameters<PrepareIssue>[0]["publisher"] = {
    async checkout(workspace) {
      git(root, ["clone", "--no-hardlinks", repository, workspace]);
      return { base: "main", author: "Fixture", email: "fixture@example.test" };
    },
    async checkoutPublished() {},
    async publish() { throw Error("测试不发布"); },
    async find() { return undefined; },
  };
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), { root, image: "unused-fixture", timeoutMs: 5000, startTask });
  const input: Parameters<PrepareIssue>[0] = {
    number: 513, branch: "codex/fixture", upstream: [], publisher,
    spec: { files: ["example.mts"], instructions: "验证逐轮启动。", dependsOn: [] },
  };
  return { input, prepare, revision: () => revision };
}

test("[AC-2] [Issue #513] 普通本机入口在排队后重新占位，旧证据不能启动", async t => {
  const admission = createCodexAdmission(1);
  t.after(() => admission.close());
  let release!: (outcome: "completed") => void;
  const blocker = admission.schedule("holder", () => ({ close() {}, finished: new Promise<"completed">(done => { release = done; }) }));
  await blocker.started;
  let queued!: () => void;
  const queuedRequest = new Promise<void>(done => { queued = done; });
  let starts = 0;
  const { prepare, input } = await guardedDeveloper(t, request => {
    const scheduled = admission.schedule("issue", () => {
      request.onStarting?.();
      starts++;
      return { close() {}, finished: Promise.resolve("completed" as const), output: () => "{}" };
    });
    queued();
    return { ...scheduled, output: () => scheduled.attempt?.output() };
  });
  let current = true;
  let validated = 0;
  let reservations = 0;
  input.revalidateWorker = async () => { validated++; };
  input.startGuard = { version: sha256Hex("evidence"), reserve() {
    if (!current) throw Error("证据已更新");
    reservations++;
  }, confirm() { assert.fail("没有启动不能确认"); } };
  const result = assert.rejects(prepare(input, () => {}, new AbortController().signal), IssueDeliveryFailed);
  await queuedRequest;
  assert.equal(validated, 1);
  current = false;
  release("completed");
  await result;
  assert.equal(starts, 0);
  assert.equal(reservations, 0);
});

for (const reviewFix of [false, true]) {
  test(`[AC-2] [Issue #513] ${reviewFix ? "复核续修" : "普通开发"}和格式重试每轮独立占位并确认实际线程`, async t => {
    let starts = 0;
    let checks = 0;
    let firstOnly = 0;
    const events: string[] = [];
    const ids: string[] = [];
    const { prepare, input, revision } = await guardedDeveloper(t, request => {
      request.onStarting?.();
      starts++;
      request.onThread?.(`thread-${starts}`);
      return { close() {}, finished: Promise.resolve(starts === 1 ? "completed" : "interrupted"), output: () => "invalid-json" };
    });
    if (reviewFix) {
      input.spec.baseRevision = revision();
      input.reviewTarget = { branch: input.branch, head: revision(), base: "main" };
    } else input.previousFailure = { stage: "tests", reason: "check-failed" };
    input.revalidateWorker = async () => { checks++; };
    input.beforeIntegratedModel = () => { firstOnly++; };
    input.startGuard = { version: sha256Hex("evidence"), reserve(id) {
      assert.match(id, sha256HexPattern);
      assert.ok(!ids.includes(id));
      ids.push(id);
      events.push(`reserve:${id}`);
    }, confirm(id, thread) { events.push(`confirm:${id}:${thread}`); } };
    await assert.rejects(prepare(input, thread => { events.push(`connected:${thread}`); }, new AbortController().signal), IssueVerificationUncertain);
    assert.equal(starts, 2);
    assert.equal(checks, 2);
    assert.equal(firstOnly, 1);
    assert.equal(ids.length, 2);
    assert.deepEqual(events, ids.flatMap((id, index) => [`reserve:${id}`, `confirm:${id}:thread-${index + 1}`, `connected:thread-${index + 1}`]));
  });
}

test("[AC-2] [Issue #513] 格式重试前失效拒绝第二轮，首轮未收到回执保留占位", async t => {
  let starts = 0;
  const ids: string[] = [];
  let current = true;
  const { prepare, input } = await guardedDeveloper(t, request => {
    request.onStarting?.();
    starts++;
    // 模拟完成回复但实际启动回执丢失，执行层不得自行解锁。
    return { close() {}, finished: Promise.resolve("completed"), output: () => "invalid-json" };
  });
  input.repairing = () => { current = false; };
  input.startGuard = { version: sha256Hex("evidence"), reserve(id) {
    if (!current) throw Error("新版本待复核");
    ids.push(id);
  }, confirm() { assert.fail("没有线程回执"); } };
  await assert.rejects(prepare(input, () => {}, new AbortController().signal), IssueDeliveryFailed);
  assert.equal(starts, 1);
  assert.equal(ids.length, 1);
});

test("TS 与 Biome 只保安全定位，info 不触发续修，warning 与 error 可区分且截断停止", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-diagnostics-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "report.json");
  await writeFile(path, JSON.stringify({ diagnostics: ["info", "warning", "error"].map((severity, index) => ({ severity,
    category: "lint/correctness/noUnsafeOptionalChaining", message: "private source and token must not cross",
    location: { path: "tests/example.test.mts", start: { line: index + 1, column: 39 }, sourceCode: "private source" } })) }));
  const run = () => spawnSync(process.execPath, ["src/execution/issue/quality-diagnostics.mjs", path], { encoding: "utf8" });
  const output = run();
  assert.equal(output.status, 0);
  assert.doesNotMatch(output.stdout, /info|private|token/);
  const evidence = diagnoseIsolationFailure({ code: 1, stdout: `${output.stdout}\ntests/example.test.mts(10,2): error TS1345: private text` },
    false, new AbortController().signal);
  assert.equal(evidence.diagnostics?.length, 3);
  assert.deepEqual(readIsolationEvidence(evidence), evidence);
  assert.ok(evidence.diagnostics?.every(line => blockingTestDiagnostic(line)));
  assert.equal(blockingTestDiagnostic("tests/example.test.mts:1:1 BIOME:info:lint/style/useTemplate"), undefined);
  assert.equal(blockingTestDiagnostic("src/example.mts:1:1 TS1345"), undefined);
  const repeated = blockingTestDiagnostic("tests/example.test.mts:99:4 TS1345");
  assert.equal(repeated?.key, blockingTestDiagnostic("tests/example.test.mts:1:2 TS1345")?.key);
  await writeFile(path, JSON.stringify({ diagnostics: [{ severity: "error", category: "parse", location: { path: "package.json" } }] }));
  assert.match(run().stdout, /SOUFLOW_DIAGNOSTICS_INCOMPLETE/);
  const truncated = diagnoseIsolationFailure({ code: 1, stdout: `${output.stdout}SOUFLOW_DIAGNOSTICS_INCOMPLETE\n` }, false, new AbortController().signal);
  assert.equal(truncated.diagnosticsIncomplete, true);
  const full = Array.from({ length: 16 }, (_, i) => `tests/example.test.mts(${i + 1},1): error TS1345:`).join("\n");
  const inspect = (stderr: string) => diagnoseIsolationFailure({ code: 1, stdout: full, stderr }, false, new AbortController().signal, 4096);
  assert.equal(inspect(full).diagnostics?.length, 16);
  assert.equal(inspect(full).diagnosticsIncomplete, undefined);
  assert.equal(inspect("src/main.mts(1,1): error TS1345:").diagnosticsIncomplete, true);
  assert.equal(inspect("SOUFLOW_DIAGNOSTICS_INCOMPLETE").diagnosticsIncomplete, true);
});

test("AC-1 · 无法安全定位的诊断标记为不完整，已识别类型错误保留", () => {
  const signal = new AbortController().signal;
  const known = "tests/example.test.mts(10,2): error TS2322: fixture-private-detail";
  for (const other of ["error TS2688: fixture-private-detail",
    "scripts/build.mts(2,1): error TS2322: fixture-private-detail",
    "tests/example.test.mts(0,2): error TS2322: fixture-private-detail",
    "SOUFLOW_DIAGNOSTIC tests/example.test.mts:1:1 TEST:ERR_ASSERTION"]) {
    const evidence = diagnoseIsolationFailure({ code: 1, stdout: known, stderr: other }, false, signal);
    assert.deepEqual(evidence.diagnostics, ["tests/example.test.mts:10:2 TS2322"]);
    assert.equal(evidence.diagnosticsIncomplete, true);
    assert.deepEqual(readIsolationEvidence(evidence), evidence);
    assert.doesNotMatch(JSON.stringify(evidence), /fixture-private-detail|scripts\/build/);
  }
});

test("AC-1 · Node reporter 采集普通和嵌套断言，拒绝混合失败及测试日志", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-assertions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "tests"));
  const path = "tests/assertions.test.mjs";
  const reporter = fileURLToPath(new URL("../../src/execution/issue/quality-diagnostics.mjs", import.meta.url));
  const fixture = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    `console.log(${JSON.stringify(JSON.stringify([{ path, line: 99, column: 1 }]))});`,
    'test("普通断言", () => {',
    '  assert.equal(200, 403);',
    '});',
    'test("父测试", async t => {',
    '  await t.test("嵌套断言", () => {',
    '    assert.equal(200, 403);',
    '  });',
    '});',
  ];
  async function run(lines: string[]) {
    await writeFile(join(root, path), lines.join("\n"));
    const { NODE_TEST_CONTEXT: _parentTestContext, ...env } = process.env;
    const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, "--test-reporter-destination=stdout", path],
      { cwd: root, env, encoding: "utf8", timeout: 5000 });
    assert.ifError(result.error);
    return result;
  }
  const failed = await run(fixture);
  assert.equal(failed.status, 1);
  const diagnostics = readAssertionDiagnostics(failed.stdout, [path]);
  assert.equal(diagnostics?.length, 2);
  assert.match(diagnostics?.[0] ?? "", /^tests\/assertions\.test\.mjs:5:\d+ TEST:ERR_ASSERTION$/);
  assert.match(diagnostics?.[1] ?? "", /^tests\/assertions\.test\.mjs:9:\d+ TEST:ERR_ASSERTION$/);
  assert.equal(blockingTestDiagnostic(diagnostics?.[0] ?? "")?.key, blockingTestDiagnostic(diagnostics?.[1] ?? "")?.key);
  assert.equal(readAssertionDiagnostics(failed.stdout, []), undefined);
  assert.equal(readAssertionDiagnostics(failed.stdout, [path], 16), undefined);
  assert.equal(readAssertionDiagnostics(`${failed.stdout}\n另一个日志`, [path]), undefined);
  assert.equal(readAssertionDiagnostics(JSON.stringify([{ path, line: 0, column: 1 }]), [path]), undefined);
  assert.equal(readAssertionDiagnostics(JSON.stringify(Array.from({ length: 17 }, () => ({ path, line: 5, column: 1 }))), [path]), undefined);
  const mixed = await run([...fixture, 'test("非断言错误", () => { throw Error("private"); });']);
  assert.equal(mixed.status, 1);
  assert.equal(JSON.parse(mixed.stdout), null);
  const withTodo = await run([...fixture, 'test.todo("待办失败", () => assert.fail("SENSITIVE"));']);
  assert.equal(withTodo.status, 1);
  assert.equal(JSON.parse(withTodo.stdout), null);
  const nestedMixed = await run(fixture.map(line => line === '    assert.equal(200, 403);'
    ? '    throw Error("private nested failure");' : line));
  assert.equal(nestedMixed.status, 1);
  assert.equal(JSON.parse(nestedMixed.stdout), null);
  const logsOnly = await run([...fixture.slice(0, 3), 'test("正常通过", () => {});']);
  assert.equal(logsOnly.status, 0);
  assert.equal(JSON.parse(logsOnly.stdout), null);
  assert.equal(diagnoseIsolationFailure({ code: 1, stdout: `SOUFLOW_DIAGNOSTIC ${diagnostics?.[0]}` },
    false, new AbortController().signal).diagnostics, undefined);
});

const fixturePrelude = [
  'import assert from "node:assert/strict";',
  'import { describe, test } from "node:test";',
  'import { appendFileSync } from "node:fs";',
  'appendFileSync("runs.txt", "run\\n");',
];
const ordinaryAssertion = [
  'test("AC-1 · 普通 SENSITIVE_NAME", () => {',
  '  assert.equal("SENSITIVE_ACTUAL", "SENSITIVE_EXPECTED");',
  '});',
];
const nestedAssertion = [
  'test("父测试", async t => {',
  '  await t.test("AC-1 · 嵌套断言", () => {',
  '    assert.equal("SENSITIVE_ACTUAL", "SENSITIVE_EXPECTED");',
  '  });',
  '});',
];

async function acceptanceFixture(t: TestContext, body: string[], containerRoot = false) {
  const root = await mkdtemp(join(tmpdir(), "souflow-focused-diagnostics-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "tests"));
  const path = "tests/selected.test.mjs";
  await writeFile(join(root, path), [...fixturePrelude, ...body].join("\n"));
  const reporter = fileURLToPath(new URL("../../src/execution/issue/acceptance-reporter.mjs", import.meta.url));
  const diagnostics = fileURLToPath(new URL("../../src/execution/issue/quality-diagnostics.mjs", import.meta.url));
  const nativeReporter = join(root, "native-summary.mjs");
  const nativeOutput = join(root, "native-summary.json");
  await writeFile(nativeReporter, `
    export default async function* summary(events) {
      let todoFailures = 0;
      for await (const { type, data } of events) {
        if (type === "test:fail" && data.todo) todoFailures++;
        if (type === "test:summary" && data.file === undefined) yield JSON.stringify({ ...data, todoFailures });
      }
    }
  `);
  const loader = join(root, "root-loader.mjs");
  if (containerRoot) {
    // 用真实的根目录 URL 解析相对引用，加载内容仍来自获批的生产文件。
    await writeFile(loader, `
      import { appendFileSync, readFileSync } from "node:fs";
      const sources = ${JSON.stringify({ "file:///souflow-acceptance-reporter.mjs": reporter,
        "file:///quality-diagnostics.mjs": diagnostics })};
      export async function resolve(specifier, context, next) {
        const url = new URL(specifier, context.parentURL ?? "file:///").href;
        return Object.hasOwn(sources, url) ? { url, shortCircuit: true } : next(specifier, context);
      }
      export async function load(url, context, next) {
        if (!Object.hasOwn(sources, url)) return next(url, context);
        appendFileSync(${JSON.stringify(join(root, "loaded.txt"))}, url + "\\n");
        return { format: "module", source: readFileSync(sources[url], "utf8"), shortCircuit: true };
      }
    `);
  }
  const { NODE_TEST_CONTEXT: _parentTestContext, ...env } = process.env;
  const result = spawnSync(process.execPath, [
    ...(containerRoot ? [`--experimental-loader=${loader}`] : []),
    "--test", `--test-reporter=${containerRoot ? "/souflow-acceptance-reporter.mjs" : reporter}`,
    "--test-reporter-destination=stdout", `--test-reporter=${nativeReporter}`,
    `--test-reporter-destination=${nativeOutput}`, "--", path,
  ], { cwd: root, env, encoding: "utf8", timeout: 15000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(await readFile(join(root, "runs.txt"), "utf8"), "run\n");
  if (containerRoot) {
    const loaded = new Set((await readFile(join(root, "loaded.txt"), "utf8")).trim().split("\n"));
    assert.deepEqual(loaded, new Set(["file:///souflow-acceptance-reporter.mjs", "file:///quality-diagnostics.mjs"]));
  }
  const native = JSON.parse(await readFile(nativeOutput, "utf8")) as {
    success: boolean;
    todoFailures: number;
    counts: Record<"tests" | "passed" | "failed" | "skipped" | "todo" | "cancelled", number>;
  };
  return { path, status: result.status, output: result.stdout, native };
}

test("AC-2 · 断言消息中的仿造行号和普通异常的同名错误码不能充当断言定位", async t => {
  const result = await acceptanceFixture(t, [
    'test("消息", () => {',
    '  assert.fail("SENSITIVE\\n    at " + import.meta.url + ":987:234");',
    '});',
    'test("空消息", () => {',
    '  assert.fail("");',
    '});',
  ]);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.output), [6, 9].map(line => ({ path: result.path, line, column: 10 })));
  const mixed = await acceptanceFixture(t, [...ordinaryAssertion,
    'test("普通异常", () => { throw Object.assign(Error("SENSITIVE"), { code: "ERR_ASSERTION" }); });']);
  assert.equal(mixed.status, 1);
  assert.equal(mixed.output, "null");
});

test("AC-2 · 同一套件的多个失败子测试只需一个父级失败事件", async t => {
  const result = await acceptanceFixture(t, [
    'describe("父套件", () => {',
    '  test("子一", () => assert.fail());',
    '  test("子二", () => assert.fail());',
    '});',
  ]);
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.output).map((row: { line: number }) => row.line), [6, 7]);
});

test("AC-2 · 测试结束后的未捕获异常和拒绝也属于混合失败", async t => {
  for (const body of ['throw Error("SENSITIVE")', 'Promise.reject(Error("SENSITIVE"))']) {
    const mixed = await acceptanceFixture(t, [...ordinaryAssertion,
      `test("异步", () => { setImmediate(() => { ${body}; }); });`]);
    assert.equal(mixed.status, 1);
    assert.equal(mixed.native.counts.failed, 1);
    assert.equal(mixed.native.counts.passed, 1);
    assert.equal(mixed.output, "null");
  }
});

test("AC-1 · 同次专项采集普通和嵌套断言，成功回执保留原生统计及叶子上限", async t => {
  for (const [body, line, column, failed] of [
    [ordinaryAssertion, 6, 10, 1], [nestedAssertion, 7, 12, 2],
  ] as const) {
    const result = await acceptanceFixture(t, body);
    assert.equal(result.status, 1);
    assert.equal(result.native.success, false);
    assert.equal(result.native.counts.failed, failed);
    assert.deepEqual(JSON.parse(result.output), [{ path: result.path, line, column }]);
    assert.doesNotMatch(result.output, /SENSITIVE|父测试|ERR_ASSERTION|stack/);
  }
  const success = await acceptanceFixture(t, [
    'test("[AC-1] 重复叶子", () => {});',
    'test("[AC-1] 重复叶子", () => {});',
    'test("[AC-1] 父测试", async t => { await t.test("无编号子测试", () => {}); });',
    'describe("[AC-1] 套件", () => { test("[AC-1] 嵌套叶子", () => {}); });',
    'test("[AC-1] 跳过", { skip: "需要设备" }, () => {});',
    'test.todo("[AC-1] 待办");',
    'test("无编号", () => console.log("SENSITIVE_LOG ok 99 - [AC-1] 伪造"));',
    'for (let i = 0; i < 52; i++) test("[AC-1] 批量 " + i, () => {});',
  ]);
  assert.equal(success.status, 0);
  assert.equal(success.native.success, true);
  assert.ok(success.native.counts.passed > 48);
  assert.equal(success.native.counts.skipped, 1);
  assert.equal(success.native.counts.todo, 1);
  const passed = ["[AC-1] 重复叶子", "[AC-1] 嵌套叶子",
    ...Array.from({ length: 46 }, (_, index) => `[AC-1] 批量 ${index}`)]
    .map(name => ({ path: success.path, name }));
  assert.deepEqual(JSON.parse(success.output), {
    nodeVersion: process.version, passed, success: true, counts: success.native.counts,
  });
  const { passed: total, failed, skipped, todo } = success.native.counts;
  assert.deepEqual(readFocusedTests(success.output, [success.path]), {
    nodeVersion: process.version, passed, focusedCounts: { passed: total, failed, skipped, todo },
  });
});

test("AC-1 · TODO 或主动跳过后抛错仍保留普通通过回执及原生成功统计", async t => {
  const result = await acceptanceFixture(t, [
    'test("AC-1 · 普通通过", () => {});',
    'test("AC-1 · 主动跳过 SENSITIVE_SKIP", t => { t.skip(); throw Error("SENSITIVE"); });',
    'test("AC-1 · 待办 SENSITIVE_NAME", { todo: "尚待实现" }, () => {',
    '  assert.equal("SENSITIVE_ACTUAL", "SENSITIVE_EXPECTED");',
    '});',
  ]);
  assert.equal(result.status, 0);
  assert.equal(result.native.success, true);
  assert.equal(result.native.todoFailures, 1);
  assert.equal(result.native.counts.tests, 3);
  assert.equal(result.native.counts.cancelled, 0);
  const passed = [{ path: result.path, name: "AC-1 · 普通通过" }];
  assert.deepEqual(JSON.parse(result.output), {
    nodeVersion: process.version, passed, success: true, counts: result.native.counts,
  });
  assert.deepEqual(readFocusedTests(result.output, [result.path]), {
    nodeVersion: process.version, passed, focusedCounts: { passed: 1, failed: 0, skipped: 1, todo: 1 },
  });
  assert.doesNotMatch(result.output, /SENSITIVE|ERR_ASSERTION|stack/);
});

async function assertRetryDiagnostics(previousFailure: IssueDeliveryFailed["failure"], diagnostics: string[]) {
  // 截获真实任务入口的重试输入，不创建 Codex 会话。
  const stopped = new Error("已截获重试输入");
  let retryContext: string | undefined;
  await assert.rejects(runLocalProposal({
    startTask(request) {
      retryContext = request.untrustedContext;
      throw stopped;
    },
    accountOptions: {},
    number: 1,
    flowId: undefined,
    workspace: process.cwd(),
    model: undefined,
    timeoutMs: 5000,
    signal: new AbortController().signal,
    session: undefined,
    connected() {},
    instructions: "修正专项断言。",
    createFiles: [],
    acceptanceTestInstruction: "验证专项行为。",
    retryInstruction: {
      "check-failed": "根据诊断修正测试。",
      format: "", match: "", size: "", empty: "", scope: "", redacted: "", apply: "", unavailable: "",
      "device-failed": "", "device-interrupted": "", "receipt-too-large": "",
    },
    diagnostic: undefined,
    untrustedContext: {},
    previousCandidate: undefined,
    previousFailure,
    reviewFix: false,
    hasFailedReviewDraft: false,
    ensureCurrent: undefined,
    onStarting() {},
    setStage() {},
  }), (error: unknown) => error === stopped);
  assert.ok(retryContext);
  assert.deepEqual(JSON.parse(retryContext), { previousFailureDiagnostics: diagnostics });
}

test("[AC-1] [Issue #523] 获批 TS2322 通过回执回读后以脱敏定位进入重试上下文", async () => {
  const path = "tests/selected.test.mts";
  const isolation = diagnoseIsolationFailure({ code: 2,
    stdout: `${path}(2,14): error TS2322: SENSITIVE_ACTUAL is not assignable to SENSITIVE_EXPECTED` },
  false, new AbortController().signal, 512, [path]);
  const diagnostics = [`${path}:2:14 TS2322`];
  const stored = JSON.stringify(isolation);
  assert.doesNotMatch(stored, /SENSITIVE|is not assignable/);
  const restored = readIsolationEvidence(JSON.parse(stored));
  assert.deepEqual(restored, { step: "quality", outcome: "exit", exitCode: 2, diagnostics });
  await assertRetryDiagnostics({ stage: "tests", reason: "check-failed", isolation: restored }, diagnostics);
});

test("[AC-3] [Issue #451] 重试输入保留获批的重复代码范围，舍弃另一端的路径和原始检查输出", async () => {
  const stdout = 'private source\nSOUFLOW_JSCPD [["src/b.mts:2-8","src/private.mts:10-16"]]';
  const isolation = diagnoseIsolationFailure({ code: 1, stdout }, false, new AbortController().signal, 512, ["src/b.mts"]);
  await assertRetryDiagnostics({ stage: "tests", reason: "check-failed", isolation }, ["src/b.mts:2-8 JSCPD:NEW ?"]);
});

test("AC-2 · 专项失败入口只安全补充完整报告，保留原失败分类及重试诊断形式", async t => {
  const result = await acceptanceFixture(t, ordinaryAssertion);
  const signal = new AbortController().signal;
  const error = { code: 1, killed: false, signal: null, stdout: result.output };
  const valid = focusedIssueCheckFailure(error, signal, [result.path]);
  assert.ok(valid instanceof IssueDeliveryFailed);
  assert.equal(valid.failure.stage, "tests");
  assert.equal(valid.failure.reason, "check-failed");
  const diagnostics = [`${result.path}:6:10 TEST:ERR_ASSERTION`];
  assert.deepEqual(valid.failure.isolation, {
    step: "quality", outcome: "exit", exitCode: 1, diagnostics,
  });
  assert.deepEqual(readIsolationEvidence(valid.failure.isolation), valid.failure.isolation);
  await assertRetryDiagnostics(valid.failure, diagnostics);
  assert.doesNotMatch(JSON.stringify(valid.failure),
    /SENSITIVE|普通|stack|actual|expected|console/);
  const row = { path: result.path, line: 6, column: 10 };
  const duplicate = focusedIssueCheckFailure({ ...error, stdout: JSON.stringify([row, row]) }, signal, [result.path]);
  assert.deepEqual(duplicate.failure.isolation?.diagnostics, diagnostics);
  const rejected = (input: unknown, deadline = signal, files = [result.path]) => {
    const failure = focusedIssueCheckFailure(input, deadline, files);
    const original = diagnoseIsolationFailure(input, false, deadline);
    assert.ok(failure instanceof IssueDeliveryFailed);
    assert.equal(failure.failure.stage, "tests");
    assert.equal(failure.failure.reason, original.outcome === "exit" ? "check-failed" : "unavailable");
    assert.deepEqual(failure.failure.isolation, original);
    assert.doesNotMatch(JSON.stringify(failure.failure), /SENSITIVE/);
  };
  rejected(error, signal, []);
  for (const stdout of [
    "null", "{", result.output.slice(0, -1), `SENSITIVE_LOG\n${result.output}`,
    `${result.output}\nSENSITIVE_LOG`, JSON.stringify({ passed: [row] }),
    JSON.stringify([{ ...row, path: "tests/foreign.test.mjs" }]),
    JSON.stringify(Array.from({ length: 17 }, () => row)),
    " ".repeat(readCodeWorkerConfig().diagnosticMaxBytes + 1) + result.output,
  ]) rejected({ ...error, stdout });
  for (const key of ["line", "column"]) {
    for (const value of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "6", null]) {
      rejected({ ...error, stdout: JSON.stringify([{ ...row, [key]: value }]) });
    }
  }
  for (const other of [
    { code: 2 }, { code: 125 }, { killed: true }, { signal: "SIGTERM" },
    { stderr: "tests/selected.test.mjs(1,1): error TS2322: SENSITIVE" },
    { stderr: "SOUFLOW_DIAGNOSTICS_INCOMPLETE" },
  ]) rejected({ ...error, ...other });
  const timeout = new AbortController();
  timeout.abort(new DOMException("SENSITIVE", "TimeoutError"));
  rejected(error, timeout.signal);
  const cancelled = new AbortController();
  cancelled.abort(new Error("SENSITIVE"));
  rejected(error, cancelled.signal);
  const mixed = await acceptanceFixture(t, [...ordinaryAssertion,
    'test("非断言 SENSITIVE", () => { throw Error("SENSITIVE_ERROR"); });']);
  assert.equal(mixed.status, 1);
  assert.equal(mixed.output, "null");
  rejected({ ...error, stdout: mixed.output });
});

test("AC-2 · 共享收集器拒绝缺失重复矛盾汇总、取消、混合失败及超限定位", async () => {
  const qualityUrl = new URL("../../src/execution/issue/quality-diagnostics.mjs", import.meta.url).href;
  const acceptanceUrl = new URL("../../src/execution/issue/acceptance-reporter.mjs", import.meta.url).href;
  const file = join(process.cwd(), "tests/collector.test.mjs");
  const location = { path: "tests/collector.test.mjs", line: 7, column: 5 };
  const error = { failureType: "testCodeFailure", cause: {
    name: "AssertionError", code: "ERR_ASSERTION", message: "SENSITIVE_ASSERTION",
    stack: `AssertionError [ERR_ASSERTION]: SENSITIVE_ASSERTION\n    at TestContext.<anonymous> (${file}:7:5)` } };
  const failure = { type: "test:fail", data: { file, nesting: 0, details: { type: "test", error } } };
  const child = { ...failure, data: { ...failure.data, nesting: 1 } };
  const parent = { type: "test:fail", data: { file, nesting: 0,
    details: { type: "test", error: { failureType: "subtestsFailed" } } } };
  const suite = { ...parent, data: { ...parent.data, details: { ...parent.data.details, type: "suite" } } };
  const counts = { tests: 1, passed: 0, failed: 1, skipped: 0, todo: 0, cancelled: 0, suites: 0, topLevel: 1 };
  const summary = { type: "test:summary", data: { success: false, counts } };
  const stdout = { type: "test:stdout", data: { message: JSON.stringify([location]) } };
  const passed = { type: "test:pass", data: { file, nesting: 0, details: { type: "test" } } };
  const skipped = { ...passed, data: { ...passed.data, skip: true } };
  const todo = { ...failure, data: { ...failure.data, todo: true } };
  for (const url of [qualityUrl, acceptanceUrl]) {
    const reporter = (await import(url)).default;
    const read = async (events: { type: string; data: object }[]) => {
      async function* stream() { yield* events; }
      let output = "";
      for await (const chunk of reporter(stream())) output += chunk;
      assert.doesNotMatch(output, /SENSITIVE|stack|message/);
      return JSON.parse(output);
    };
    assert.deepEqual(await read([stdout, failure, summary]), [location]);
    assert.deepEqual(await read([child, parent, { ...summary,
      data: { success: false, counts: { ...counts, tests: 2, failed: 2 } } }]), [location]);
    assert.deepEqual(await read([child, suite, { ...summary,
      data: { success: false, counts: { ...counts, suites: 1 } } }]), [location]);
    assert.deepEqual(await read([failure, passed, { ...summary,
      data: { success: false, counts: { ...counts, tests: 2, topLevel: 2, passed: 1 } } }]), [location]);
    const mixed = { ...counts, tests: 4, topLevel: 4, passed: 1, skipped: 1, todo: 1 };
    assert.deepEqual(await read([failure, passed, skipped, { ...todo, type: "test:pass" },
      { ...summary, data: { success: false, counts: mixed } }]), [location]);
    const invalid = [
      [failure, parent, { ...summary,
        data: { success: false, counts: { ...counts, tests: 2, failed: 2, topLevel: 2 } } }],
      [child, { ...summary, data: { success: false, counts: { ...counts, topLevel: 0 } } }],
      [child, { ...parent, data: { ...parent.data, file: join(process.cwd(), "tests/foreign.test.mjs") } },
        { ...summary, data: { success: false, counts: { ...counts, tests: 2, failed: 2 } } }],
      [failure, passed, skipped, todo, { ...summary, data: { success: false, counts: mixed } }],
      [child, suite, summary], [child, summary],
      [child, suite, { ...summary, data: { success: false, counts: { ...counts, suites: undefined } } }],
      [failure, { ...summary, data: { success: false, counts: { ...counts, topLevel: undefined } } }],
      [failure], [stdout, summary], [parent, summary], [failure, summary, summary],
      [failure, summary, failure], [failure, summary, passed], [failure, passed, summary],
      [failure, { ...summary, data: { success: false, counts: { ...counts, tests: 2, passed: 1 } } }],
      [failure, { ...summary, data: { success: false, counts: { ...counts, tests: 2, skipped: 1 } } }],
      [failure, { ...summary, data: { success: false, counts: { ...counts, tests: 2, todo: 1 } } }],
      [failure, { ...summary, data: { file, success: false, counts } }],
      [failure, { ...summary, data: { success: true, counts } }],
      [failure, { ...summary, data: { success: false, counts: { ...counts, tests: 2, failed: 2 } } }],
      [failure, { ...summary, data: { success: false, counts: { ...counts, tests: 2 } } }],
      [failure, { ...summary, data: { success: false, counts: { ...counts, tests: 2, cancelled: 1 } } }],
      [failure, { ...summary, data: { success: false, counts: { ...counts, failed: 0.5 } } }],
      [{ ...failure, data: { ...failure.data, todo: true } }, summary],
      [{ ...failure, data: { ...failure.data, file: join(process.cwd(), "src/private.mjs") } }, summary],
      [{ ...failure, data: { ...failure.data, details: { type: "test", error: { ...error,
        cause: { ...error.cause, stack: "SENSITIVE unlocatable" } } } } }, summary],
      [{ ...failure, data: { ...failure.data, details: { type: "test", error: { ...error,
        cause: { ...error.cause, code: "SENSITIVE_OTHER" } } } } }, summary],
      [...Array.from({ length: 17 }, () => failure), { ...summary,
        data: { success: false, counts: { ...counts, tests: 17, topLevel: 17, failed: 17 } } }],
    ];
    for (const events of invalid) assert.equal(await read(events), null);
    assert.deepEqual(await read([...Array.from({ length: 16 }, () => failure), { ...summary,
      data: { success: false, counts: { ...counts, tests: 16, topLevel: 16, failed: 16 } } }]),
    Array.from({ length: 16 }, () => location));
  }
});

test("AC-3 · 仓库与模拟容器根目录均加载共享模块并保留专项正反行为", async t => {
  for (const containerRoot of [false, true]) {
    const success = await acceptanceFixture(t, ['test("AC-3 · 加载成功", () => {});'], containerRoot);
    assert.equal(success.status, 0);
    assert.equal(success.native.success, true);
    assert.deepEqual(readFocusedTests(success.output, [success.path]).passed,
      [{ path: success.path, name: "AC-3 · 加载成功" }]);
    const failed = await acceptanceFixture(t, nestedAssertion, containerRoot);
    assert.equal(failed.status, 1);
    const signal = new AbortController().signal;
    const failure = focusedIssueCheckFailure({ code: 1, stdout: failed.output }, signal, [failed.path]);
    assert.equal(failure.failure.reason, "check-failed");
    assert.deepEqual(failure.failure.isolation?.diagnostics, [`${failed.path}:7:12 TEST:ERR_ASSERTION`]);
    const mixed = await acceptanceFixture(t, [...nestedAssertion,
      'test("混合失败", () => { throw Error("SENSITIVE"); });'], containerRoot);
    assert.equal(mixed.status, 1);
    assert.equal(mixed.output, "null");
    assert.equal(focusedIssueCheckFailure({ code: 1, stdout: mixed.output }, signal, [mixed.path])
      .failure.isolation?.diagnostics, undefined);
  }
});
