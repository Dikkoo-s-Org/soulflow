import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { verifyCandidatePatch } from "../../src/execution/candidate/patch.mts";
import type { startCodexReadOnlyTask } from "../../src/execution/codex/attempt.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest, modelStartRequest, readCodeReceipt, type ModelStartReceipt } from "../../src/execution/code-worker/protocol.mts";
import { readEditableFiles } from "../../src/execution/local-code-changes.mts";
import { doWork, type ReceiptContent } from "../../src/workbench/device/execute.mts";
import { DeviceJobInterrupted, openModelStartJournal } from "../../src/workbench/code-device.mts";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, type IssueDetail, type IssuePull } from "../../src/connections/issue-tracker.mts";
import { IssueDeliveryFailed, IssueDeliverySourcesChanged } from "../../src/execution/issue/deliver.mts";
import { currentDevelopmentPlan } from "../../src/planning/conversation/flow.mts";
import { qualityPacket, reviewQuality, type QualityTicket } from "../../src/planning/tickets/quality.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { createIssueDispatch, type Claim, type IssueDeliveryOptions } from "../../src/workbench/issue/dispatch.mts";
import { deviceWaitBinding } from "../../src/delivery/device-wait.mts";
import { createPlannedIssuePublication } from "../../src/workbench/issue/publication.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { id, base, mergedHead, revision, memory } from "./fixtures.mts";

const source = "src/upstream.mts", files = [1, 2, 3, 4].map(n => `src/main${n}.mts`);

const testFiles = ["tests/main.test.mts", "tests/other.test.mts"];
const standardTestScript = 'node --experimental-strip-types --test "tests/**/*.test.mts"';
const ordinaryAssertion = 'test("普通断言", () => assert.equal(actual, 403, "fixture-private-assertion"));';
const nestedAssertion = [
  'test("父测试", async t => {',
  '  await t.test("嵌套断言", () => assert.equal(actual, 403));',
  '});',
].join("\n");

test("[AC-2] [Issue #513] 真实设备检出后首轮和补丁重试均在 startTask 前复验", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-device-start-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "repository");
  await mkdir(join(repository, "src"), { recursive: true });
  const path = "src/main.mts", text = "export const value = 1;\n";
  await writeFile(join(repository, path), text);
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  git("add", "--all");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  const env = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${pathToFileURL(repository).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/a/b.git", GIT_ALLOW_PROTOCOL: "file" };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  for (const deniedRound of [1, 2, 0]) await t.test(deniedRound ? `第 ${deniedRound} 轮证据失效` : "实时 HTTP 410 不得吞掉并继续启动", async () => {
    const device = { id: id(60), instance: id(61), name: "逐轮设备", repo: "a/b", slots: 1, ready: true, modelStart: true as const };
    const pool = createCodeWorkerPool(memory(new Map<string, WorkerAttempt>()), new Set([device.id]));
    const stop = new AbortController();
    let round = 0, starts = 0;
    const reserved: string[] = [], confirmed: string[] = [];
    const guard = { version: contentDigest("evidence"), reserve(request: string) {
      if (round === deniedRound) throw Error("证据失效");
      reserved.push(request);
    }, confirm(request: string) { confirmed.push(request); } };
    const work = { repo: "a/b", issue: 513, issueRevision: contentDigest("issue"),
      plan: { flowId: id(62), version: 1, flowDigest: contentDigest("flow"), batchDigest: contentDigest("batch") },
      revision: git("rev-parse", "HEAD"), upstream: [], files: [{ path, sha256: contentDigest(text) }],
      instructions: "改动允许文件", context: "{}" };
    const execution = pool.execute(work, stop.signal, 5000, () => {}, async () => {}, undefined, undefined, false, guard);
    const interrupted = assert.rejects(execution);
    try {
      const delivery = await pool.poll(device, stop.signal);
      assert.ok(delivery.status === 200 && delivery.offer);
      const offer = delivery.offer;
      assert.equal(pool.receipt(device, { id: offer.id, digest: offer.digest, at: 1, phase: "accepted" }), 200);
      const startTask: typeof startCodexReadOnlyTask = options => {
        starts++;
        queueMicrotask(() => options.onThread?.(`thread-${starts}`));
        return { close() {}, finished: Promise.resolve("completed" as const),
          output: () => JSON.stringify({ report: "故意触发一次补丁修复", edits: [{ path, before: "missing", after: "value" }] }),
        } as ReturnType<typeof startCodexReadOnlyTask>;
      };
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const receipt = readCodeReceipt(JSON.parse(Buffer.concat(chunks).toString()));
        assert.ok(receipt?.phase === "start-request");
        response.writeHead(await pool.modelStartReceipt(device, receipt));
        response.end();
      });
      let beforeStart: ReturnType<ReturnType<typeof openModelStartJournal>["beforeStart"]>;
      if (!deniedRound) {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(address && typeof address !== "string");
        pool.disconnect(device.id);
        beforeStart = openModelStartJournal(memory(new Map<string, ModelStartReceipt>()), device.id, device.instance,
          async (job, detail, at) => {
            const response = await fetch(`http://127.0.0.1:${address.port}/receipt`, { method: "POST",
              body: JSON.stringify({ ...job, ...detail, at }) });
            assert.equal(response.status, 410);
            throw new DeviceJobInterrupted("模型启动复验拒绝");
          }).beforeStart(offer);
      }
      try {
      await assert.rejects(doWork(offer, root, "unused-image", 5000, stop.signal, async detail => {
        assert.equal(pool.receipt(device, { id: offer.id, digest: offer.digest, at: Date.now(), ...detail }), 200);
      }, () => {}, { diagnostics: [], attempt: 1, applying: false }, () => () => {}, startTask, beforeStart ?? (async nextRound => {
        round = nextRound;
        const fields = { id: offer.id, digest: offer.digest, process: id(63), version: guard.version, round };
        const receipt = { ...fields, request: modelStartRequest(device.id, device.instance, fields), at: Date.now(), phase: "start-request" as const };
        if (await pool.modelStartReceipt(device, receipt) !== 200) throw Error("模型启动复验拒绝");
        return async thread => { assert.equal(await pool.modelStartReceipt(device, { ...receipt, phase: "start-confirmed", thread }), 200); };
      })), /模型启动复验拒绝/);
      } finally { server.close(); }
      assert.equal(starts, Math.max(0, deniedRound - 1));
      assert.equal(round, deniedRound);
      assert.equal(reserved.length, starts);
      assert.deepEqual(confirmed, reserved);
    } finally { stop.abort(); pool.close(); await interrupted; }
  });
});

type FailureScope = Parameters<ReturnType<typeof createCodeWorkerPool>["failedAttempt"]>[0];
type FailureFixture = { body: string; otherBody?: string; testScript?: string; typecheck?: string; lint?: string; unapproved?: string;
  replacement?: string; otherReplacement?: string; qualityExitCode?: 1 | 2 };
type CheckRun = { step: "install" | "check"; status: number; stdout: string };

// 只替换 Docker 进程边界，质量脚本和诊断 reporter 仍由真实子进程执行。
const dockerFixture = `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "rm") process.exit(0);
const mounts = new Map();
for (let index = 0; index < args.length; index++) {
  if (args[index] !== "--mount") continue;
  const match = /^type=bind,source=(.+),target=([^,]+)(?:,readonly)?$/.exec(args[index + 1]);
  if (match) mounts.set(match[2], match[1]);
}
const image = args.indexOf("fixture-image");
const cwd = mounts.get("/workspace");
if (args[0] !== "run" || image < 0 || !cwd) process.exit(125);
const [tool, ...command] = args.slice(image + 1);
const { NODE_TEST_CONTEXT: ignored, ...env } = process.env;
env.npm_config_loglevel = "notice";
let step;
let result;
if (tool === "npm" && command.join(" ") === "ci --ignore-scripts") {
  step = "install";
  result = { status: 0, stdout: "", stderr: "" };
} else if (tool === "sh" && command[0] === "/souflow-issue-check.sh" && mounts.has(command[0])) {
  step = "check";
  result = spawnSync("sh", [mounts.get(command[0]), ...command.slice(1)], { cwd, env, encoding: "utf8" });
} else {
  process.exit(125);
}
if (result.error) throw result.error;
appendFileSync(process.env.SOUFLOW_FIXTURE_CHECK_TRACE, JSON.stringify({ step, status: result.status, stdout: result.stdout }) + "\\n");
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.status ?? 125;
`;

async function runDeviceCheck(t: TestContext, scope: FailureScope, fixture: FailureFixture) {
  const root = await mkdtemp(join(tmpdir(), "souflow-worker-test-receipt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "repository");
  const bin = join(root, "bin");
  const tracePath = join(root, "checks.jsonl");
  await mkdir(join(repository, "src"), { recursive: true });
  await mkdir(join(repository, "tests"));
  await mkdir(bin);
  await writeFile(join(bin, "docker"), dockerFixture, { mode: 0o700 });
  const [path, otherPath] = testFiles as [string, string];
  const before = "const actual = 403;";
  const sourceText = [
    'import assert from "node:assert/strict";', 'import test from "node:test";', before, "",
    'console.log("fixture-private-test-log");', fixture.body, "",
  ].join("\n");
  await writeFile(join(repository, path), sourceText);
  await writeFile(join(repository, otherPath), fixture.otherBody ?? "export {};\n");
  for (const file of files) await writeFile(join(repository, file), "export {};\n");
  if (fixture.unapproved) await writeFile(join(repository, "tests/shared.test.mts"), fixture.unapproved);
  await writeFile(join(repository, "package.json"), JSON.stringify({ scripts: {
    check: "npm run typecheck && npm run lint && npm test",
    typecheck: "node typecheck.mjs", lint: "node lint.mjs", test: fixture.testScript ?? standardTestScript,
  } }));
  await writeFile(join(repository, "typecheck.mjs"), fixture.typecheck ?? "");
  await writeFile(join(repository, "lint.mjs"), fixture.lint ?? "");
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, "-c", "core.hooksPath=/dev/null", ...args],
    { encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  git("add", "--all");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  const executionRevision = git("rev-parse", "HEAD");
  const editable = await readEditableFiles(repository, [...files, ...testFiles]);
  const device = { id: id(30), instance: id(31), name: "回执测试设备", repo: scope.repo.toLowerCase(), ready: true, slots: 1 };
  const allowed = new Set([device.id]);
  const store = memory(new Map<string, WorkerAttempt>());
  const pool = createCodeWorkerPool(store, allowed);
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(repository).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${scope.repo}.git`,
    GIT_ALLOW_PROTOCOL: "file",
    SOUFLOW_FIXTURE_CHECK_TRACE: tracePath,
  };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  try {
    const timeoutMs = 30_000;
    const signal = AbortSignal.timeout(timeoutMs);
    const thread = id(32);
    const stages: string[] = [];
    const work = {
      ...scope, revision: executionRevision, upstream: [],
      files: [...editable].map(([file, data]) => ({ path: file, sha256: contentDigest(data.content), bytes: Buffer.byteLength(data.content) })),
      instructions: "修改已批准的测试文件。",
      context: JSON.stringify({ editableFiles: [...editable].map(([file, data]) => ({ path: file, text: data.content })), readOnlySources: {} }),
    };
    const execution = pool.execute(work, signal, timeoutMs, started => assert.equal(started, thread), async () => {}, receipt =>
      !!receipt.candidateFiles && !!receipt.candidatePatch && verifyCandidatePatch(editable, receipt.candidateFiles, receipt.candidatePatch));
    const polled = await Promise.race([pool.poll(device, signal), execution.then(() => assert.fail("收到派发前工单已结束"))]);
    if (polled.status !== 200 || !polled.offer) assert.fail("设备没有收到派发");
    const { offer } = polled;
    async function post(detail: ReceiptContent, at = Date.now()) {
      const request = JSON.parse(JSON.stringify({ instance: device.instance, receipt: { id: offer.id, digest: offer.digest, at, ...detail } }));
      const decoded = readCodeReceipt(request.receipt, pool.config);
      assert.ok(decoded);
      if (decoded.phase === "accepted") assert.equal(await pool.revalidateAcceptance(device, decoded), 200);
      assert.equal(pool.receipt({ id: device.id, instance: request.instance }, decoded), 200);
      return decoded;
    }
    await post({ phase: "accepted" });
    const startTask: typeof startCodexReadOnlyTask = options => {
      queueMicrotask(() => options.onThread?.(thread));
      return {
        close() {}, finished: Promise.resolve("completed" as const),
        output: () => JSON.stringify({ report: "测试补丁", edits: [
          { path, before, after: fixture.replacement ?? "const actual = 200;" },
          ...(fixture.otherReplacement ? [{ path: otherPath, before: "export {};", after: fixture.otherReplacement }] : []),
        ] }),
      } as ReturnType<typeof startCodexReadOnlyTask>;
    };
    const result = await doWork(offer, root, "fixture-image", timeoutMs, signal,
      async (receipt, at) => { await post(receipt, at); }, stage => stages.push(stage),
      { diagnostics: [], attempt: 1, applying: false }, () => () => {}, startTask);
    assert.deepEqual(stages, ["codex", "patch", "dependencies", "patch", "tests"]);
    const receipt = await post(result);
    assert.deepEqual(await execution, receipt);
    pool.close();
    const reopened = createCodeWorkerPool(store, allowed);
    try {
      const attempt = reopened.failedAttempt(scope);
      const tested = reopened.testedPatch(scope);
      const trace = (await readFile(tracePath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as CheckRun);
      return { attempt, tested, offerId: offer.id, result, revision: executionRevision, trace, sourceText };
    } finally { reopened.close(); }
  } finally {
    pool.close();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function runDeviceTestFailure(t: TestContext, scope: FailureScope, fixture: FailureFixture) {
  const { attempt, offerId, result, revision, trace, sourceText } = await runDeviceCheck(t, scope, fixture);
  assert.equal(result.phase, "failed");
  assert.equal(result.failureStage, "tests");
  assert.ok(result.isolation && result.candidatePatch && result.candidateFiles);
  assert.equal(result.isolation.step, "quality");
  assert.equal(result.isolation.outcome, "exit");
  assert.equal(result.isolation.exitCode, fixture.qualityExitCode ?? 1);
  assert.doesNotMatch(JSON.stringify(result.isolation), /fixture-private|expected|actual/);
  assert.ok(attempt);
  assert.equal(attempt.id, offerId);
  assert.equal(attempt.failureStage, "tests");
  assert.deepEqual(attempt.isolation, result.isolation);
  assert.equal(attempt.candidatePatchDigest, result.candidatePatchDigest);
  return { attempt, revision, trace, sourceText };
}

const diagnosticScope = { repo: "a/b", issue: 2, issueRevision: contentDigest("诊断测试工单"),
  plan: { flowId: id(1), version: 1, flowDigest: contentDigest("方案"), batchDigest: contentDigest("工单批次") } } satisfies FailureScope;

function deviceTypecheck(path = testFiles[0]) {
  const require = createRequire(import.meta.url);
  const tsc = require.resolve("typescript/bin/tsc");
  const types = dirname(dirname(require.resolve("@types/node/package.json")));
  const args = [tsc, "--pretty", "false", "--noEmit", "--target", "es2022", "--module", "nodenext", "--skipLibCheck",
    "--typeRoots", types, "--types", "node", path];
  return `import { spawnSync } from "node:child_process";
const result = spawnSync(process.execPath, ${JSON.stringify(args)}, { stdio: "inherit" });
process.exitCode = result.status ?? 1;`;
}

test("[AC-1] [Issue #531] 实际编译产生的两处 TS2550 以调用列号写入失败回执", async t => {
  const calls = ["const actual = Promise.withResolvers<number>();", "const second = Promise.withResolvers<string>();"];
  const { attempt, trace, sourceText } = await runDeviceTestFailure(t, diagnosticScope, {
    body: "", replacement: calls.join("\n"), typecheck: deviceTypecheck(), qualityExitCode: 2,
  });
  const first = sourceText.split("\n").findIndex(line => line === "const actual = 403;") + 1;
  assert.ok(first > 0);
  assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 2]]);
  assert.deepEqual(attempt.isolation?.diagnostics, calls.map((call, index) =>
    `${testFiles[0]}:${first + index}:${call.indexOf("withResolvers") + 1} TS2550`));
  assert.equal(attempt.isolation?.diagnosticsIncomplete, undefined);
  assert.match(attempt.candidatePatchDigest ?? "", /^[a-f0-9]{64}$/);
});

const useConstCode = "BIOME:warning:lint/style/useConst";

function useConstLint() {
  const require = createRequire(import.meta.url);
  const manifest = require.resolve("@biomejs/biome/package.json");
  assert.equal(require(manifest).version, "2.6.8");
  const biome = join(dirname(manifest), "bin", "biome");
  const args = [biome, "lint", "--only=style/useConst", "--error-on-warnings", "--reporter=json", ...testFiles];
  const reporter = new URL("../../src/execution/issue/quality-diagnostics.mjs", import.meta.url);
  // 复用隔离检查的报告解析器，避免测试自行推算字节位置和列号。
  return `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const result = spawnSync(process.execPath, ${JSON.stringify(args)}, { encoding: "utf8" });
if (result.error) throw result.error;
assert.ok(result.status === 0 || result.status === 1, result.stderr);
if (result.status) {
  writeFileSync("biome-report.json", result.stdout);
  const parsed = spawnSync(process.execPath, [fileURLToPath(${JSON.stringify(reporter.href)}), "biome-report.json"], { stdio: "inherit" });
  assert.equal(parsed.status, 0);
}
process.exitCode = result.status;`;
}

test("[AC-1] [Issue #536] Biome 跨文件报告 let 位置并保留首次失败回执", async t => {
  const first = "/*🧪*/ let quantity = 1; let description = 'x';";
  const { attempt, trace, sourceText } = await runDeviceTestFailure(t, diagnosticScope, {
    body: "", replacement: `${first}\n  let\n    volume = 2;`, otherReplacement: "\tlet reserve = 3;", lint: useConstLint(),
  });
  const line = sourceText.split("\n").findIndex(text => text.startsWith("const actual")) + 1;
  const secondColumn = [...first.slice(0, first.lastIndexOf("let "))].length + 1;
  assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 1]]);
  assert.deepEqual(new Set(attempt.isolation?.diagnostics), new Set([
    `${testFiles[0]}:${line}:7 ${useConstCode}`, `${testFiles[0]}:${line}:${secondColumn} ${useConstCode}`,
    `${testFiles[0]}:${line + 1}:3 ${useConstCode}`, `${testFiles[1]}:1:2 ${useConstCode}`,
  ]));
  assert.equal(attempt.isolation?.diagnosticsIncomplete, undefined);
  assert.match(attempt.candidatePatchDigest ?? "", /^[a-f0-9]{64}$/);
});

test("[AC-1] [Issue #536] 修正声明后 Biome 复检通过并保存受检回执", async t => {
  const { result, attempt, tested, offerId, revision, trace } = await runDeviceCheck(t, diagnosticScope, {
    body: "", replacement: "/*🧪*/ const quantity = 1; const description = 'x';\n  const\n    volume = 2;",
    otherReplacement: "\tconst reserve = 3;", lint: useConstLint(), typecheck: deviceTypecheck(),
  });
  assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 0]]);
  assert.equal(result.phase, "tested");
  assert.deepEqual(tested, { id: offerId, revision, patch: result.patch });
  assert.equal(attempt, undefined);
});

test("[AC-1] [Issue #536] 分开声明和赋值的续修无法通过 TypeScript 复检", async t => {
  const { attempt, trace, sourceText } = await runDeviceTestFailure(t, diagnosticScope, {
    body: "", replacement: "const delayed: number;\ndelayed = 2;", typecheck: deviceTypecheck(), qualityExitCode: 2,
  });
  const line = sourceText.split("\n").findIndex(text => text.startsWith("const actual")) + 1;
  assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 2]]);
  assert.deepEqual(attempt.isolation?.diagnostics, [`${testFiles[0]}:${line}:7 TS1155`, `${testFiles[0]}:${line + 1}:1 TS2588`]);
});

test("[AC-2] [Issue #536] 回执拒绝非正整数及超出安全范围的 useConst 位置", () => {
  const receipt = { id: id(68), digest: contentDigest("派发"), phase: "failed", at: 3, failureStage: "tests" };
  const parse = (position: string) => readCodeReceipt({ ...receipt, isolation: { step: "quality", outcome: "exit", exitCode: 1,
    diagnostics: [`${testFiles[0]}:1:1 ${useConstCode}`, `${testFiles[0]}:${position} ${useConstCode}`] } });
  assert.equal(parse("1:7")?.phase, "failed");
  for (const position of ["0:7", "1:0", "-1:7", "1:1.5", "9007199254740992:7", "1:9007199254740992"]) {
    assert.equal(parse(position), undefined, position);
  }
});

test("AC-1 · 设备只从真实 Node 普通及嵌套断言中回传安全定位", async t => {
  const manifest = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const testScript: string = manifest.scripts.test;
  const { attempt, trace, sourceText } = await runDeviceTestFailure(t, diagnosticScope, {
    body: `${ordinaryAssertion}\n${nestedAssertion}`, testScript,
  });
  assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 1]]);
  assert.ok(trace[1]?.stdout.includes(`> ${testScript}\n\nTAP version 13`));
  assert.match(trace[1]?.stdout ?? "", /fixture-private-test-log/);
  const lines = sourceText.split("\n");
  const locations = [ordinaryAssertion, "嵌套断言"].map(text => lines.findIndex(line => line.includes(text)) + 1);
  assert.equal(attempt.isolation?.diagnostics?.length, locations.length);
  for (const [index, line] of locations.entries()) {
    const diagnostic: string | undefined = attempt.isolation?.diagnostics?.[index];
    const location: string[] | undefined = diagnostic?.split(" ")[0]?.split(":");
    assert.equal(location?.[0], testFiles[0]);
    assert.equal(Number(location?.[1]), line);
    assert.ok(Number(location?.[2]) > 0);
    assert.ok(diagnostic?.endsWith(" TEST:ERR_ASSERTION"));
  }
  assert.doesNotMatch(trace[1]?.stdout.split("SOUFLOW_ASSERTIONS ")[1] ?? "", /fixture-private|普通断言|嵌套断言/);
});

test("[AC-1] [Issue #415] 已获批但未改动的测试失败不能归因为候选断言", async t => {
  const otherBody = 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("未改动断言", () => assert.fail("fixture-private-unchanged"));\n';
  for (const body of ["", ordinaryAssertion]) await t.test(`[AC-1] [Issue #415] ${body ? "混合候选及未改动失败" : "只有未改动文件失败"}`, async child => {
    const { attempt, trace } = await runDeviceTestFailure(child, diagnosticScope, { body, otherBody });
    assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 1]]);
    assert.deepEqual(attempt.candidateFiles?.map(file => file.path), [testFiles[0]]);
    assert.equal(attempt.isolation?.diagnostics, undefined);
    const report = JSON.parse(trace[1]?.stdout.split("SOUFLOW_ASSERTIONS ")[1] ?? "");
    assert.ok(Array.isArray(report));
    assert.ok(report.some(row => row.path === testFiles[1]));
    assert.equal(report.length, body ? 2 : 1);
  });
});

test("[AC-1] [Issue #415] 未改动的获批文件仍保留类型及 Biome 诊断", async t => {
  const cases = [
    { name: "TypeScript", otherBody: "const reserve: number = 'fixture-private-type';\n",
      typecheck: deviceTypecheck(testFiles[1]), qualityExitCode: 2 as const,
      diagnostic: `${testFiles[1]}:1:7 TS2322` },
    { name: "Biome", otherBody: "let reserve = 3;\n", lint: useConstLint(), qualityExitCode: 1 as const,
      diagnostic: `${testFiles[1]}:1:1 ${useConstCode}` },
  ];
  for (const { name, diagnostic, ...fixture } of cases) await t.test(`[AC-1] [Issue #415] 未改动文件 ${name}`, async child => {
    const { attempt } = await runDeviceTestFailure(child, diagnosticScope, { body: "", ...fixture });
    assert.deepEqual(attempt.candidateFiles?.map(file => file.path), [testFiles[0]]);
    assert.deepEqual(attempt.isolation?.diagnostics, [diagnostic]);
    assert.equal(attempt.isolation?.diagnosticsIncomplete, undefined);
  });
});

test("AC-1 · 普通及嵌套混合失败和未授权测试不生成断言定位", async t => {
  const error = 'test("普通运行错误", () => { throw Error("fixture-private-runtime"); });';
  const nestedError = [
    'test("混合父测试", async t => {',
    '  await t.test("嵌套断言", () => assert.equal(actual, 403));',
    '  await t.test("嵌套运行错误", () => { throw Error("fixture-private-runtime"); });',
    '});',
  ].join("\n");
  const unapproved = 'import assert from "node:assert/strict";\nimport test from "node:test";\ntest("共享断言", () => assert.fail());\n';
  const scenarios = [
    { name: "仅原始检查出现运行错误，补跑会误判为断言",
      body: `${ordinaryAssertion}\nif (process.env.npm_lifecycle_event === "test") ${error}`, reporter: null },
    { name: "普通断言与运行错误", body: `${ordinaryAssertion}\n${error}`, reporter: null },
    { name: "同一父测试包含断言和运行错误", body: nestedError, reporter: null },
    { name: "已授权断言与未授权共享测试同时失败", body: ordinaryAssertion, unapproved, reporter: "tests/shared.test.mts" },
  ];
  for (const { name, reporter, ...fixture } of scenarios) await t.test(name, async child => {
    const { attempt, trace } = await runDeviceTestFailure(child, diagnosticScope, fixture);
    assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 1]]);
    assert.equal(attempt.isolation?.diagnostics, undefined);
    const output = JSON.parse(trace[1]?.stdout.split("SOUFLOW_ASSERTIONS ")[1] ?? "");
    if (reporter === null) assert.equal(output, null);
    else {
      assert.ok(Array.isArray(output));
      assert.ok(output.some(row => row.path === reporter));
      assert.ok(output.some(row => row.path === testFiles[0]));
    }
  });
});

test("前置 lint 打印历史 TAP 和断言报告时不采纳旧位置", async t => {
  const historical = [`> ${standardTestScript}`, "", "TAP version 13", "1..1", "# tests 1", "# suites 0",
    "# pass 0", "# fail 1", "# cancelled 0", "# skipped 0", "# todo 0", "# duration_ms 1",
    `SOUFLOW_ASSERTIONS ${JSON.stringify([{ path: testFiles[0], line: 5, column: 1 }])}`].join("\n");
  const { attempt, trace } = await runDeviceTestFailure(t, diagnosticScope, {
    body: ordinaryAssertion, lint: `console.log(${JSON.stringify(historical)}); process.exitCode = 1;`,
  });
  assert.ok(trace[1]?.stdout.includes(historical));
  assert.ok(trace[1]?.stdout.trimEnd().endsWith("SOUFLOW_ASSERTIONS null"));
  assert.equal(attempt.isolation?.diagnostics, undefined);
});

test("AC-1 · 诊断不完整时保留可定位的类型错误，lint 失败及非标准脚本零诊断启动", async t => {
  const testScript = standardTestScript.replace("--test ", "--test --test-reporter=tap ");
  const scenarios = [
    { name: "同时存在可定位和全局类型错误", fixture: { body: ordinaryAssertion,
      typecheck: `console.log(${JSON.stringify(`${testFiles[0]}(5,1): error TS2322: fixture-private-type\nerror TS2688: fixture-private-global`)}); process.exitCode = 1;` },
      banner: "> node typecheck.mjs", reachesTests: false, incomplete: true },
    { name: "lint 在原测试前失败", fixture: { body: ordinaryAssertion,
      lint: 'console.log("fixture-private-lint"); process.exitCode = 1;' },
      banner: "> node lint.mjs", reachesTests: false, incomplete: undefined },
    { name: "非标准原脚本真实运行并失败", fixture: { body: ordinaryAssertion, testScript },
      banner: `> ${testScript}`, reachesTests: true, incomplete: undefined },
  ];
  for (const { name, fixture, banner, reachesTests, incomplete } of scenarios) await t.test(name, async child => {
    const { attempt, trace } = await runDeviceTestFailure(child, diagnosticScope, fixture);
    assert.deepEqual(trace.map(({ step, status }) => [step, status]), [["install", 0], ["check", 1]]);
    const original = trace[1]?.stdout ?? "";
    assert.ok(original.includes(banner));
    assert.equal(original.includes("TAP version 13"), reachesTests);
    assert.equal(original.includes("fixture-private-test-log"), reachesTests);
    assert.equal(attempt.isolation?.diagnosticsIncomplete, incomplete);
    assert.deepEqual(attempt.isolation?.diagnostics, incomplete ? [`${testFiles[0]}:5:1 TS2322`] : undefined);
  });
});

test("已修订工单的每个明确失败回执仅续派一次，保留原 4+2 文件授权", async t => {
  for (const deviceMode of [false, true]) for (const scenario of ["success", "fails-again", "no-request", "old-request", "wrong-revision", "wrong-version", "wrong-issue",
    "wrong-owner", "wrong-parent", "wrong-amendment", "scope-revoked", "review-blocked", "review-transient", "offer-save-failed",
    "consumed-receipt", "unknown-lineage", "wrong-offer", "local-mode", "tests-no-request"] as const) {
    if (!deviceMode && scenario === "wrong-offer") continue;
    const failedTests = scenario === "tests-no-request";
    const label = failedTests ? "AC-1 · tests 失败回执缺少新恢复请求时零续派 · " : "";
    await t.test(`${label}${deviceMode ? "设备等待标记" : "旧记录"}/${scenario}`, async subtest => {
    const flow = await readyQualityFlow();
    flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
    const plan = currentDevelopmentPlan(flow);
    assert.ok(plan);
    const drafts: QualityTicket[] = [
      { id: "T1", title: "上游", instructions: "上游", paths: [source], criteria: ["AC-1"], dependsOn: [], validation },
      { id: "T2", title: "下游", instructions: "下游", paths: files, sources: [source], criteria: ["AC-1"], dependsOn: ["T1"], validation },
    ];
    const quality = await reviewQuality(qualityPacket(flow, base, id(1), drafts),
      { id: id(1), base, items: drafts, sourceHandoff: true }, passingQualityReview, new AbortController().signal);
    const binding = { policy: quality.policy, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest };
    const merged: IssuePull = { number: 10, url: "https://github.com/a/b/pull/10", state: "MERGED", head: mergedHead,
      mergeCommit: mergedHead, baseName: "main", ci: "SUCCESS" };
    const parent: IssueDetail = { number: 1, title: "上游", body: "上游", url: "https://github.com/a/b/issues/1", state: "CLOSED", assignees: ["member"], pulls: [merged] };
    const child: IssueDetail = { ...parent, number: 2, title: "下游", body: "下游", state: "OPEN", pulls: [] };
    const approval = (issue: IssueDetail) => ({ flowId: flow.id, planId: plan.id, version: plan.version, quality: binding, issueRevision: issueRevision(issue) });
    const shared = { requestId: id(1), claimedBy: "member", account: "member", syncedAt: 0 };
    const deviceFailure = failedTests ? await runDeviceTestFailure(subtest, {
      repo: "a/b", issue: child.number, issueRevision: issueRevision(child),
      plan: { flowId: flow.id, version: plan.version, flowDigest: binding.flowDigest, batchDigest: binding.batchDigest },
    }, { body: ordinaryAssertion }) : undefined;
    const failedAttemptId = deviceFailure?.attempt.id ?? id(4);
    const refreshedRevision = deviceFailure?.revision ?? revision;
    const amendment = { id: id(3), flowId: flow.id, actor: "member", requestId: id(1), issue: 2, version: plan.version,
      issueRevision: issueRevision(child), attemptId: id(2), blockedRevision: "d".repeat(40), revision: refreshedRevision, testFiles, validation, approvedAt: 1 };
    const records = new Map<string, Claim>([
      ["1", { ...parent, ...shared, phase: "submitted", approval: approval(parent), target: { branch: "feat/parent", head: mergedHead },
        pull: merged, delivery: { baseRevision: base, files: [source], dependsOn: [], instructions: "上游" } }],
      ["2", { ...child, ...shared, phase: "deliveryFailed", approval: approval(child), retryCount: 1,
        retriedWorkerAttempt: id(2), recoveryDispatchAttempt: scenario === "unknown-lineage" ? id(99) : failedAttemptId,
        failure: { stage: "device", reason: "device-failed", workerStage: deviceFailure?.attempt.failureStage ?? "patch",
          ...(deviceFailure?.attempt.isolation ? { isolation: deviceFailure.attempt.isolation } : {}) },
        sourceRefresh: { revision: refreshedRevision, state: "passed", amendmentId: scenario === "wrong-amendment" ? id(99) : amendment.id, woken: true },
        ...(scenario === "review-blocked" ? { handoffReleaseNotRequired: true } : {}),
        prePrAmendments: [amendment], ...(scenario === "consumed-receipt" ? { recoveredWorkerAttempts: [id(4)] } : {}),
        delivery: { baseRevision: base, files, dependsOn: [1], instructions: "下游", sourcePaths: [source], sourceFrom: [{ issue: 1, path: source }] } }],
    ]);
    if (deviceMode) {
      const claim = records.get("2");
      assert.ok(claim);
      claim.deviceWait = { version: 1, binding: deviceWaitBinding("a/b", claim), offered: scenario === "wrong-offer" ? id(99) : failedAttemptId };
    }
    const original = structuredClone(records.get("2"));
    const proposals = new Map<string, IssueProposal>([[id(1), { id: id(1), flowId: flow.id, actor: "member", planId: plan.id, version: plan.version,
      base, items: [], drafts, published: [1, 2], sourceHandoff: true, quality, status: "submitted", approvedAt: 1, createdAt: 0 }]]);
    let latestAttempt = failedAttemptId, starts = 0, publications = 0, reviews = 0, reviewTransient = scenario === "review-transient";
    let refuseOfferSave = scenario === "offer-save-failed";
    const events: string[] = [];
    const childPull: IssuePull = { number: 11, url: "https://github.com/a/b/pull/11", state: "OPEN", head: "e".repeat(40), baseName: "main" };
    const tracker: DeliveryTracker = { repo: "a/b", account: async () => "member", assign: async () => assert.fail("不重新认领"), candidates: async () => [],
      read: async n => n === 1 ? parent : { ...child, ...(scenario === "wrong-issue" ? { body: "未批准需求" } : {}),
        ...(scenario === "wrong-owner" ? { assignees: ["other"] } : {}), pulls: publications ? [childPull] : [] },
      delivery: { checkout: async () => assert.fail("调度夹具"),
        find: async branch => branch === "feat/parent" ? { ...merged, ...(scenario === "wrong-parent" ? { head: base } : {}) } : publications ? childPull : undefined,
        publish: async () => { publications++; return childPull; } } };
    const requested = { issue: 2, requestId: id(1), version: scenario === "wrong-version" ? 99 : plan.version,
      issueRevision: issueRevision(child), revision: scenario === "wrong-revision" ? "f".repeat(40) : refreshedRevision,
      attemptId: scenario === "old-request" ? id(2) : failedAttemptId, requireAmendment: true as const };
    const recoveryRequests = new Set(scenario === "no-request" || failedTests ? [] : [requested.attemptId]);
    for (let restart = 0; restart < 3; restart++) {
      let conversation: ReturnType<typeof createConversationDelivery>;
      const options: IssueDeliveryOptions = { specs: new Map(), pollMs: 60_000, conversation: true, requireQuality: true,
        ...(scenario === "local-mode" ? { executionMode: "local" as const, hasAnyWorkerAttempt: () => true }
          : deviceMode ? { executionMode: "device" as const, hasAnyWorkerAttempt: () => true } : {}),
        sourceRefresh: requested, recoverDeviceTestAttempts: recoveryRequests, hasWorkerAttempt: () => true,
        failedWorkerAttempt: () => deviceFailure?.attempt ?? { id: latestAttempt, failureStage: "patch" },
        reviewScopeCurrent: c => scenario !== "scope-revoked" && !!conversation?.reviewScope(c, flow),
        reviewSourceHandoff: (c, proof, sources, signal) => conversation.reviewHandoff(c, flow, proof, sources, signal),
        async prepare({ spec, sourceHandoff, revalidateWorker, workerOffered, branch, previousFailure, requireDevice }, connected, signal) {
          assert.notEqual(scenario, "local-mode", "已有设备回执不能改由本机重跑");
          assert.equal(requireDevice, true);
          assert.ok(sourceHandoff);
          assert.equal(sourceHandoff.refreshRevision, revision);
          assert.equal(sourceHandoff.reuseApprovedRevision, true);
          assert.deepEqual(spec.files, [...files, ...testFiles]);
          assert.equal(previousFailure?.workerStage, "patch");
          const producers = await sourceHandoff.current("main", signal);
          await sourceHandoff.review({ original: base, execution: revision, producers, changedPaths: [source], blobs: [], refreshed: true },
            Object.fromEntries([...files, ...testFiles, source].map(path => [path, "已批准源码"])), signal);
          await revalidateWorker?.(signal);
          sourceHandoff.ready();
          assert.equal(records.get("2")?.phase, deviceMode ? "waitingDevice" : "developing");
          await revalidateWorker?.(signal);
          const offered = id(5 + starts);
          workerOffered?.(offered);
          if (deviceMode) {
            assert.equal(records.get("2")?.phase, "deviceOffered");
            assert.equal(records.get("2")?.deviceWait?.offered, offered);
            assert.equal(records.get("2")?.pendingWorkerAttempt, undefined);
            connected(`thread-${offered}`);
            assert.equal(records.get("2")?.phase, "developing");
          }
          latestAttempt = offered;
          starts++;
          if (scenario === "fails-again") throw new IssueDeliveryFailed({ stage: "device", reason: "device-failed", workerStage: "patch" });
          return { workspace: "fixture", branch, base: "main", head: childPull.head as string, executionRevision: revision };
        } };
      const dispatch = createIssueDispatch(tracker, { load: memory(records).load, save(key, value, event) {
        const action = (event?.details as { action?: string } | undefined)?.action;
        if (action === "worker-redispatched" && refuseOfferSave) { refuseOfferSave = false; return false; }
        if (action) events.push(action);
        return memory(records).save(key, value);
      } }, async () => assert.fail("不改走只读核验"), () => true, 2, new Map(), options, false,
        () => assert.fail("显式失败恢复沿用自己的派发入口"));
      conversation = createConversationDelivery(dispatch, memory(proposals), async () => [], passingQualityReview, async () => ({}), {
        draft: async () => assert.fail("不改原草稿"), publish: createPlannedIssuePublication(memory()), connection: () => tracker,
        sourceReview: { concurrency: 1, reviewer: async packet => {
          reviews++;
          if (reviewTransient) { reviewTransient = false; throw new IssueDeliverySourcesChanged(); }
          assert.equal(packet.revision, revision);
          assert.deepEqual(packet.ticket.paths, [...files, ...testFiles]);
          return JSON.stringify({ status: scenario === "review-blocked" ? "block" : "pass", summary: "复核固定授权",
            evidence: [source, ...testFiles].map(path => ({ ref: `repo:${path}`, quote: "已批准源码" })) });
        } },
      });
      try {
        for (let n = 0; n < 3; n++) { await dispatch.refresh(); await setImmediate(); }
        const shown = dispatch.snapshot(false).items.find(item => item.number === 2);
        assert.ok(shown);
        assert.equal(Object.hasOwn(shown, "recoveredWorkerAttempts"), false, "内部消费清单不进入公开快照");
        if (scenario === "review-blocked") {
          assert.equal(records.get("2")?.handoffReleaseNotRequired, undefined);
          const ownerView = dispatch.snapshot(false, "member").items.find(item => item.number === 2);
          assert.ok(ownerView && "handoffReleasePending" in ownerView && ownerView.handoffReleasePending);
        }
        if (starts) assert.equal("retryCount" in shown ? shown.retryCount : undefined, 1 + starts, "界面仍能读取准确的累计次数");
      }
      finally { await conversation.close(); await dispatch.close(); }
      if (scenario === "fails-again" && restart === 1) {
        assert.equal(starts, 1, "再次失败不会凭旧恢复配置自动重跑");
        requested.attemptId = latestAttempt;
        recoveryRequests.add(latestAttempt);
      }
    }
    const expected = ["success", "review-transient", "offer-save-failed"].includes(scenario) ? 1 : scenario === "fails-again" ? 2 : 0;
    assert.equal(starts, expected);
    assert.equal(publications, scenario === "fails-again" ? 0 : expected);
    assert.equal(events.filter(action => action === "worker-redispatched").length, expected);
    assert.deepEqual(records.get("2")?.approval, original?.approval);
    assert.deepEqual(records.get("2")?.delivery, original?.delivery);
    assert.deepEqual(records.get("2")?.prePrAmendments, [amendment]);
    if (deviceFailure) {
      const claim = records.get("2");
      assert.equal(deviceFailure.attempt.failureStage, "tests");
      assert.equal(deviceFailure.attempt.isolation?.diagnostics?.length, 1);
      assert.ok(deviceFailure.attempt.isolation?.diagnostics?.[0]?.startsWith(`${testFiles[0]}:`));
      assert.equal(claim?.phase, "deliveryFailed");
      assert.equal(claim?.retryCount, original?.retryCount);
      assert.equal(claim?.recoveryDispatchAttempt, failedAttemptId);
      assert.deepEqual(claim?.failure?.isolation, deviceFailure.attempt.isolation);
      assert.equal(reviews, 0);
      assert.equal(events.filter(action => action === "worker-retry-queued" || action === "worker-retry-resumed").length, 0);
    }
    if (scenario === "local-mode") {
      assert.equal(records.get("2")?.phase, "uncertain");
      assert.equal(records.get("2")?.retryCount, 1);
      assert.equal(records.get("2")?.recoveryDispatchAttempt, original?.recoveryDispatchAttempt);
      assert.equal(records.get("2")?.pendingWorkerAttempt, original?.pendingWorkerAttempt);
      assert.equal(events.filter(action => action === "worker-recovery-device-required").length, 1);
      assert.equal(events.filter(action => action === "worker-retry-queued" || action === "worker-retry-resumed").length, 0);
      assert.equal(reviews, 0);
    }
    if (expected) {
      assert.ok(reviews >= expected);
      assert.equal(records.get("2")?.retryCount, 1 + expected);
      assert.deepEqual(records.get("2")?.recoveredWorkerAttempts, expected === 2 ? [id(2), id(4), id(5)] : [id(2), id(4)]);
      assert.equal(records.get("2")?.pendingWorkerAttempt, undefined);
    }
    });
  }
});
