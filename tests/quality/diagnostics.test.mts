import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { blockingTestDiagnostic, diagnoseIsolationFailure, readAssertionDiagnostics, readIsolationEvidence } from "../../src/execution/isolation-evidence.mts";

test("TS 与 Biome 只保安全定位，info 不触发续修，warning 与 error 可区分且截断停止", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-diagnostics-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "report.json");
  await writeFile(path, JSON.stringify({ diagnostics: ["info", "warning", "error"].map((severity, index) => ({ severity,
    category: "lint/correctness/noUnsafeOptionalChaining", message: "private source and token must not cross",
    location: { path: "tests/example.test.mts", start: { line: index + 1, column: 39 }, sourceCode: "private source" } })) }));
  const run = () => spawnSync(process.execPath, ["src/execution/quality-diagnostics.mjs", path], { encoding: "utf8" });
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
  const reporter = fileURLToPath(new URL("../../src/execution/quality-diagnostics.mjs", import.meta.url));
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
