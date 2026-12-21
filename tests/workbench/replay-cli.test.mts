import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { spawnSync } from "node:child_process";

const replayManifest = {
  repository: "example/souflow", repoCommit: "a".repeat(40), acceptanceVersion: "v1", inputDigest: "b".repeat(64),
  model: "fixture-model", budget: 100, strategy: "baseline",
  settings: { retries: 2, stages: [{ name: "review", enabled: true }] },
};

const replayChanges = {
  repository: "example/fork", repoCommit: "c".repeat(40), acceptanceVersion: "v2", inputDigest: "d".repeat(64),
  model: "other-model", budget: 101,
};

// 在导入 CLI 前安装探针，检查模式下任何启动、监听或外连尝试都使子进程失败。
const replayProbe = `
  import { createServer } from "node:http";
  import { Server, Socket } from "node:net";
  import dns from "node:dns";
  import dgram from "node:dgram";
  import { syncBuiltinESMExports } from "node:module";
  import fs from "node:fs";
  import fsPromises from "node:fs/promises";
  const checking = process.argv.includes("--check-replay");
  const forbidden = action => () => {
    process.stderr.write("unexpected: " + action + "\\n");
    process.exit(91);
  };
  if (checking) {
    Server.prototype.listen = forbidden("listen");
    Socket.prototype.connect = forbidden("connect");
    globalThis.fetch = forbidden("fetch");
    dns.lookup = forbidden("dns.lookup");
    dns.promises.lookup = forbidden("dns.promises.lookup");
    dgram.createSocket = forbidden("dgram.createSocket");
    syncBuiltinESMExports();
  }
  const { runWorkbenchCli } = await import(process.argv[1]);
  // 源码模块加载完成后，回放检查只能消费标准输入，不能再打开或读取产物文件。
  if (checking) {
    for (const method of ["readFile", "readFileSync", "open", "openSync", "createReadStream", "readdir", "readdirSync"]) {
      fs[method] = forbidden("fs." + method);
    }
    for (const method of ["readFile", "open", "readdir"]) {
      fsPromises[method] = forbidden("fs.promises." + method);
    }
    syncBuiltinESMExports();
  }
  const start = checking ? forbidden("start") : (unused, roots, auditPath) => {
    if (roots !== undefined || auditPath !== ":memory:") throw Error("unexpected demo configuration");
    const server = createServer();
    server.once("listening", () => setImmediate(() => process.emit("SIGTERM")));
    return server;
  };
  await runWorkbenchCli(start, "127.0.0.1");
`;

async function replayRunner(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "souflow-replay-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = new URL("../../src/workbench/cli.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning",
    "--input-type=module", "--eval", replayProbe, "--", cli];
  function run(input?: string, options: string[] = []) {
    const checking = input !== undefined;
    const flags = checking ? ["--check-replay", ...options] : [];
    const child = spawnSync(process.execPath, [...args, ...flags], {
      cwd, input: input ?? "", encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
      env: { SOULFLOW_AUDIT_DB: ":memory:", SOULFLOW_DEMO_PORT: checking ? "invalid" : "0" },
    });
    t.diagnostic(JSON.stringify({ cli, flags, status: child.status, signal: child.signal,
      stdout: child.stdout, stderr: child.stderr }));
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "");
    return child.stdout;
  }
  function check(input: unknown, expected: { code: string; path: string }[] = [], options?: string[]) {
    const stdout = run(typeof input === "string" ? input : JSON.stringify(input), options);
    assert.deepEqual(JSON.parse(stdout), { comparable: expected.length === 0, reasons: expected });
  }
  return { run, check };
}

test("AC-1 回放检查读取标准输入后离线退出，默认入口仍启动本地演示并响应关闭信号", async t => {
  const { run, check } = await replayRunner(t);
  check({ a: replayManifest, b: replayManifest, candidate: "strategy" });
  check("{", [{ code: "invalid-json", path: "" }]);
  check(null, [{ code: "invalid-input", path: "" }]);
  check({ a: [], b: null, candidate: "strategy" }, [
    { code: "invalid-manifest", path: "/a" }, { code: "invalid-manifest", path: "/b" },
  ]);
  assert.match(run(), /^souflow 决策收件箱 http:\/\/127\.0\.0\.1:[1-9]\d*（本地演示）\n$/);
});

test("AC-2 回放清单相同、对象换序或仅候选值变化时可比", async t => {
  const { check } = await replayRunner(t);
  const a = replayManifest;
  const reordered = Object.fromEntries(Object.entries(a).reverse());
  reordered.settings = { stages: [{ enabled: true, name: "review" }], retries: 2 };
  for (const b of [a, reordered, { ...a, strategy: "candidate" }]) {
    check({ a, b, candidate: "strategy" });
  }
});

test("要求候选变化时拒绝相同值和只换对象顺序，仍核对固定条件", async t => {
  const { check } = await replayRunner(t);
  const options = ["--require-candidate-change"];
  const a = { ...replayManifest, strategy: { checklist: ["first", "second"], retries: 1 } };
  const equal = { ...a, strategy: { retries: 1, checklist: ["first", "second"] } };
  const changed = { ...a, strategy: { ...a.strategy, retries: 2 } };
  const checkPair = (b: typeof a, expected: { code: string; path: string }[] = []) =>
    check({ a, b, candidate: "strategy" }, expected, options);
  checkPair(a, [{ code: "unchanged-candidate", path: "/strategy" }]);
  checkPair(equal, [{ code: "unchanged-candidate", path: "/strategy" }]);
  checkPair(changed);
  checkPair({ ...changed, budget: a.budget + 1 }, [{ code: "different", path: "/budget" }]);
  check({ a, b: changed, candidate: "budget" }, [
    { code: "invalid-candidate", path: "/candidate" }, { code: "out-of-scope", path: "/strategy/retries" },
  ], options);
});

test("AC-3 回放固定条件的实际差异不可豁免，预算保留原始类型和结构", async t => {
  const { check } = await replayRunner(t);
  const a = replayManifest;
  for (const [field, value] of Object.entries(replayChanges)) {
    const b = { ...a, [field]: value };
    const difference = { code: "different", path: `/${field}` };
    check({ a, b, candidate: "strategy" }, [difference]);
    check({ a, b, candidate: field }, [{ code: "invalid-candidate", path: "/candidate" }, difference]);
  }
  check({ a, b: { ...a, budget: "100" }, candidate: "strategy" }, [
    { code: "invalid-value", path: "/b/budget" }, { code: "different", path: "/budget" },
  ]);
  const movingBranch = { ...a, repoCommit: "main" };
  check({ a: movingBranch, b: movingBranch, candidate: "strategy" }, [
    { code: "invalid-value", path: "/a/repoCommit" }, { code: "invalid-value", path: "/b/repoCommit" },
  ]);
  const budgetA = { ...a, budget: { amount: 1, unit: "minute" } };
  check({ a: budgetA, b: { ...a, budget: { unit: "minute", amount: 1 } }, candidate: "strategy" });
  check({ a: budgetA, b: { ...a, budget: { amount: 60, unit: "second" } }, candidate: "strategy" }, [
    { code: "different", path: "/budget/amount" }, { code: "different", path: "/budget/unit" },
  ]);
});

test("AC-4 回放固定条件分别报告 A、B 和双方同时缺失", async t => {
  const { check } = await replayRunner(t);
  for (const field of Object.keys(replayChanges)) {
    const incomplete: Record<string, unknown> = { ...replayManifest };
    delete incomplete[field];
    const missingA = { code: "missing", path: `/a/${field}` };
    const missingB = { code: "missing", path: `/b/${field}` };
    check({ a: incomplete, b: replayManifest, candidate: "strategy" }, [missingA]);
    check({ a: replayManifest, b: incomplete, candidate: "strategy" }, [missingB]);
    check({ a: incomplete, b: incomplete, candidate: "strategy" }, [missingA, missingB]);
  }
  check({ a: { ...replayManifest, model: " " }, b: { ...replayManifest, model: null }, candidate: "strategy" }, [
    { code: "invalid-value", path: "/a/model" }, { code: "invalid-value", path: "/b/model" },
    { code: "different", path: "/model" },
  ]);
});

test("AC-5 回放逐项报告越界路径并拒绝多个、缺失或无效候选声明", async t => {
  const { check } = await replayRunner(t);
  const a = replayManifest;
  const changed = { ...a, settings: { ...a.settings, retries: 3 } };
  const retries = { code: "out-of-scope", path: "/settings/retries" };
  check({ a, b: changed, candidate: "strategy" }, [retries]);
  check({ a, b: { ...changed, strategy: "candidate" }, candidate: "strategy" }, [retries]);
  const extra = { ...a, extra: null };
  const outside = { code: "out-of-scope", path: "/extra" };
  check({ a, b: extra, candidate: "strategy" }, [outside]);
  check({ a: extra, b: a, candidate: "strategy" }, [outside]);
  const b = { ...changed, settings: { retries: 3, stages: [{ name: "review", enabled: false }] }, "a/b~c": 1 };
  check({ a, b, candidate: "strategy" }, [retries,
    { code: "out-of-scope", path: "/settings/stages/0/enabled" },
    { code: "out-of-scope", path: "/a~1b~0c" },
  ]);
  const invalid = { code: "invalid-candidate", path: "/candidate" };
  for (const candidate of [["strategy", "settings"], "strategy,settings", "", null, undefined, "unknown", "model"]) {
    check({ a, b: a, candidate }, [invalid]);
  }
  check({ a, b: changed, candidate: ["strategy", "settings"] }, [invalid, retries]);
});

const replayOutputManifest = { ...replayManifest, outputDigest: "e".repeat(64) };
const changedOutputDigest = "f".repeat(64);

test("[AC-1] [Issue #369] 输出摘要按开关校验且始终不能声明为候选", async t => {
  const { check } = await replayRunner(t);
  const options = ["--require-output-change"];
  const a = replayOutputManifest;
  const b = { ...a, outputDigest: changedOutputDigest };
  const outside = { code: "out-of-scope", path: "/outputDigest" };
  const invalidCandidate = { code: "invalid-candidate", path: "/candidate" };

  check({ a, b, candidate: "strategy" }, [], options);
  check({ a, b, candidate: "strategy" }, [outside]);
  check({ a, b: a, candidate: "strategy" });
  check({ a: replayManifest, b: replayManifest, candidate: "strategy" });
  check({ a, b: replayManifest, candidate: "strategy" }, [outside]);
  check({ a, b, candidate: "outputDigest" }, [invalidCandidate], options);
  check({ a, b, candidate: "outputDigest" }, [invalidCandidate, outside]);

  for (const outputDigest of ["F".repeat(64), "f".repeat(63), "f".repeat(65), "g".repeat(64), 123]) {
    const input = { a, b: { ...b, outputDigest }, candidate: "strategy" };
    check(input, [{ code: "invalid-value", path: "/b/outputDigest" }], options);
    check(input, [outside]);
  }
});

test("[AC-2] [Issue #369] 输出摘要相同时拒绝比较并分别报告双方缺失或无效", async t => {
  const { check } = await replayRunner(t);
  const options = ["--require-output-change"];
  const valid = replayOutputManifest;
  const missing = replayManifest;
  const invalid = { ...valid, outputDigest: null };
  const missingA = { code: "missing", path: "/a/outputDigest" };
  const missingB = { code: "missing", path: "/b/outputDigest" };
  const invalidA = { code: "invalid-value", path: "/a/outputDigest" };
  const invalidB = { code: "invalid-value", path: "/b/outputDigest" };
  const checkPair = (a: typeof replayManifest, b: typeof replayManifest, expected: { code: string; path: string }[]) =>
    check({ a, b, candidate: "strategy" }, expected, options);

  checkPair(valid, valid, [{ code: "unchanged-output", path: "/outputDigest" }]);
  checkPair(missing, valid, [missingA]);
  checkPair(valid, missing, [missingB]);
  checkPair(missing, missing, [missingA, missingB]);
  checkPair(invalid, valid, [invalidA]);
  checkPair(valid, invalid, [invalidB]);
  checkPair(invalid, invalid, [invalidA, invalidB]);
  checkPair(missing, invalid, [missingA, invalidB]);
  checkPair(invalid, missing, [invalidA, missingB]);
});

test("[AC-2] [Issue #369] 双开关要求真实候选变化并累计其他失败原因", async t => {
  const { check } = await replayRunner(t);
  const options = ["--require-output-change", "--require-candidate-change"];
  const a = { ...replayOutputManifest, strategy: { retries: 1, checklist: ["review", "test"] } };
  const changedOutput = { ...a, outputDigest: changedOutputDigest };
  const reordered = { checklist: ["review", "test"], retries: 1 };
  const unchangedCandidate = { code: "unchanged-candidate", path: "/strategy" };

  check({ a, b: changedOutput, candidate: "strategy" }, [unchangedCandidate], options);
  check({ a, b: { ...changedOutput, strategy: reordered }, candidate: "strategy" }, [unchangedCandidate], options);
  check({ a, b: { ...changedOutput, strategy: { ...reordered, retries: 2 } }, candidate: "strategy" }, [], options);
  const b = { ...a, strategy: reordered, budget: a.budget + 1, settings: { ...a.settings, retries: 3 } };
  check({ a, b, candidate: "strategy" }, [
    unchangedCandidate,
    { code: "different", path: "/budget" },
    { code: "unchanged-output", path: "/outputDigest" },
    { code: "out-of-scope", path: "/settings/retries" },
  ], options);
});

test("[AC-1] [Issue #586] 等值模式仅接受相同的合法输出摘要并逐侧报告缺失和非法值", async t => {
  const { check } = await replayRunner(t);
  const options = ["--require-same-output"];
  const valid = replayOutputManifest;
  const missing = replayManifest;
  const invalid = { ...valid, outputDigest: null };
  const missingA = { code: "missing", path: "/a/outputDigest" };
  const missingB = { code: "missing", path: "/b/outputDigest" };
  const invalidA = { code: "invalid-value", path: "/a/outputDigest" };
  const invalidB = { code: "invalid-value", path: "/b/outputDigest" };
  const checkPair = (a: typeof replayManifest, b: typeof replayManifest, expected: { code: string; path: string }[] = []) =>
    check({ a, b, candidate: "strategy" }, expected, options);

  checkPair(valid, valid);
  const changed = { ...valid, outputDigest: changedOutputDigest };
  checkPair(valid, changed, [{ code: "different", path: "/outputDigest" }]);
  checkPair(missing, valid, [missingA]);
  checkPair(valid, missing, [missingB]);
  checkPair(missing, missing, [missingA, missingB]);
  checkPair(invalid, valid, [invalidA]);
  checkPair(valid, invalid, [invalidB]);
  checkPair(invalid, invalid, [invalidA, invalidB]);
  checkPair(missing, invalid, [missingA, invalidB]);
  checkPair(invalid, missing, [invalidA, missingB]);
  for (const outputDigest of ["E".repeat(64), "e".repeat(63), "e".repeat(65), "g".repeat(64), 123]) {
    const malformed = { ...valid, outputDigest };
    checkPair(valid, malformed, [invalidB]);
  }
  check({ a: valid, b: changed, candidate: "outputDigest" }, [
    { code: "invalid-candidate", path: "/candidate" },
    { code: "different", path: "/outputDigest" },
  ], options);
});

test("[AC-1] [Issue #586] 等值模式累计候选、预算和越界错误且摘要差异只报告一次", async t => {
  const { check } = await replayRunner(t);
  const a = replayOutputManifest;
  const b = { ...a, budget: a.budget + 1, outputDigest: changedOutputDigest,
    settings: { ...a.settings, retries: 3 } };
  check({ a, b, candidate: "strategy" }, [
    { code: "unchanged-candidate", path: "/strategy" },
    { code: "different", path: "/budget" },
    { code: "different", path: "/outputDigest" },
    { code: "out-of-scope", path: "/settings/retries" },
  ], ["--require-same-output", "--require-candidate-change"]);
});

test("[AC-2] [Issue #586] 两种输出开关顺序均在解析非法 JSON 前返回唯一冲突原因", async t => {
  const { check } = await replayRunner(t);
  const same = "--require-same-output";
  const changed = "--require-output-change";
  for (const options of [[same, changed], [changed, same]]) {
    check("{", [{ code: "conflicting-output-options", path: "" }], options);
  }
});

test("[AC-2] [Issue #586] 等值模式独立要求候选真实变化并忽略对象键顺序", async t => {
  const { check } = await replayRunner(t);
  const options = ["--require-same-output", "--require-candidate-change"];
  const a = { ...replayOutputManifest, strategy: { retries: 1, checklist: ["review", "test"] } };
  const reordered = { checklist: ["review", "test"], retries: 1 };
  const unchanged = [{ code: "unchanged-candidate", path: "/strategy" }];
  check({ a, b: { ...a, strategy: { ...reordered, retries: 2 } }, candidate: "strategy" }, [], options);
  check({ a, b: a, candidate: "strategy" }, unchanged, options);
  check({ a, b: { ...a, strategy: reordered }, candidate: "strategy" }, unchanged, options);
});

test("[AC-2] [Issue #586] 空目录离线检查保持默认模式和输出变化模式的原有回执", async t => {
  const { check } = await replayRunner(t);
  const a = replayOutputManifest;
  const b = { ...a, outputDigest: changedOutputDigest };
  const changed = ["--require-output-change"];
  check({ a: replayManifest, b: replayManifest, candidate: "strategy" });
  check({ a, b: a, candidate: "strategy" });
  check({ a, b, candidate: "strategy" }, [{ code: "out-of-scope", path: "/outputDigest" }]);
  check({ a, b, candidate: "strategy" }, [], changed);
  check({ a, b: a, candidate: "strategy" }, [{ code: "unchanged-output", path: "/outputDigest" }], changed);
  check({ a, b: replayManifest, candidate: "strategy" }, [{ code: "missing", path: "/b/outputDigest" }], changed);
});
