import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { deviceWaitBinding } from "../../src/delivery/device-wait.mts";
import { verifyCandidatePatch } from "../../src/execution/candidate/patch.mts";
import { workerDeliveryFailure } from "../../src/execution/code-worker/attempt.mts";
import { contentDigest, readCodeReceipt } from "../../src/execution/code-worker/protocol.mts";
import { createCodeWorkerPool } from "../../src/execution/code-worker/pool.mts";
import { testWorkerRepairDecision } from "./confirmation.mts";
import { fileFor, fileText, memory, startOffer, acceptOffer, base, finishOffer, id, nextOffer, queueDevice, queueFixture, type QueuePrepare,
  queueRepo, revision, submitTestedOffer, workerTimeout } from "./fixtures.mts";

test("独立工单只凭当前失败回执在原批准提交恢复一次", async t => {
  for (const scenario of ["approved", "no-request", "wrong-attempt", "wrong-revision", "changed-owner", "revoked-scope"] as const) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([1]);
      const original = fixture.claims.get("1");
      assert.ok(original?.approval);
      const attempt = id(2);
      const failure = { stage: "device", reason: "device-failed", workerStage: "tests" } as const;
      fixture.claims.set("1", { ...original, phase: "deliveryFailed", failure, sessionId: "old-thread",
        deviceWait: { version: 1, binding: deviceWaitBinding(queueRepo, original), offered: attempt } });
      const issue = fixture.issues.get(1);
      assert.ok(issue);
      if (scenario === "changed-owner") fixture.issues.set(1, { ...issue, assignees: ["other"] });
      const sourceRefresh = { issue: 1, requestId: original.requestId, version: original.approval.version,
        issueRevision: original.approval.issueRevision, revision: scenario === "wrong-revision" ? revision : base,
        attemptId: scenario === "wrong-attempt" ? id(3) : attempt };

      const options = { delivery: {
        ...(scenario === "no-request" ? {} : { sourceRefresh }),
        recoverDeviceTestAttempts: new Set([sourceRefresh.attemptId]),
        // 此处模拟旧版显式恢复查询，未提供真实开工回执、候选补丁和隔离诊断，不能作为自动续派的验收证据。
        failedWorkerAttempt: () => ({ id: attempt, failureStage: "tests" as const }),
        reviewScopeCurrent: () => scenario !== "revoked-scope",
      }, async checkout(request: QueuePrepare) {
        assert.equal(request.spec.baseRevision, base);
        assert.deepEqual(request.spec, original.delivery);
        assert.deepEqual(request.previousFailure, failure);
        assert.equal(request.requireDevice, true);
        assert.equal(request.sourceHandoff, undefined);
        return base;
      } };
      if (scenario === "approved") {
        const beforeOffer = fixture.open(options);
        try {
          await beforeOffer.dispatch.refresh();
          await setImmediate();
          assert.equal(fixture.claims.get("1")?.pendingWorkerAttempt, attempt);
          assert.equal(fixture.claims.get("1")?.recoveredWorkerAttempts, undefined);
          assert.equal(fixture.attempts.size, 0);
        } finally { await beforeOffer.close(); }
      }
      const session = fixture.open(options);
      const polling = new AbortController();
      try {
        const device = queueDevice("a");
        const poll = session.workers.poll(device, AbortSignal.any([polling.signal, AbortSignal.timeout(workerTimeout)]));
        await session.dispatch.refresh();
        if (scenario === "approved") {
          const offer = await nextOffer(poll);
          assert.deepEqual(offer.work, fixture.work(1));
          assert.notEqual(offer.id, attempt);
          assert.equal(await acceptOffer(session.workers, device, offer), 200);
          finishOffer(session.workers, device, offer);
          await setImmediate();
          assert.deepEqual(fixture.writes, [1]);
          assert.deepEqual(fixture.claims.get("1")?.recoveredWorkerAttempts, [attempt]);
          assert.equal(fixture.claims.get("1")?.sourceRefresh, undefined);
        } else {
          await setImmediate();
          polling.abort();
          assert.deepEqual(await poll, { status: 200, offer: null });
          assert.deepEqual(session.prepares, []);
          assert.equal(fixture.claims.get("1")?.recoveredWorkerAttempts, undefined);
        }
        assert.deepEqual(fixture.claims.get("1")?.approval, original.approval);
      } finally { polling.abort(); await session.close(); }

      const restored = fixture.open(options);
      try {
        await restored.dispatch.refresh();
        assert.deepEqual(restored.prepares, []);
        assert.equal(fixture.attempts.size, scenario === "approved" ? 1 : 0);
      } finally { await restored.close(); }
    });
  }
});

const firstPromiseCall = "const first = Promise.withResolvers<boolean>();";
const secondPromiseCall = "const second = Promise.withResolvers<string>();";
const promiseScenarios: Readonly<Record<string, {
  name: string; second?: string; member?: string; shift?: number; sameLine?: boolean; unchanged?: boolean; code?: string;
  prefix?: string; syntaxError?: boolean;
} | undefined>> = {
  "promise-calls": { name: "两处新增 Promise.withResolvers 调用在原批准提交上只续派一次" },
  "git-multi": { name: "从固定提交还原有增删的两个局部片段并只续派一次" },
  "git-offset": { name: "Git 按上下文纠正偏移后不能按片段头将旧调用认成新增行" },
  "git-both": { name: "两侧坐标同时偏移且结果摘要仍吻合时核对被替换的原行" },
  "git-separator": { name: "TypeScript 额外换行使旧调用行号与新增 Git 行重叠时不续派" },
  "git-missing": { name: "当前仓库缺少固定对象时不消费续派机会" },
  "git-wrong": { name: "固定对象与原件摘要不同不续派" },
  "promise-digest": { name: "回执摘要冲突时两处调用均不能触发续派" },
  "promise-other-api": { name: "同为 TS2550 的其他 API 不触发续派", second: "const second = Object.fromEntries([]);", member: "fromEntries" },
  "promise-comment": { name: "注释内的调用文本不触发续派", second: `/* ${secondPromiseCall} */` },
  "promise-string": { name: "字符串内的调用文本不触发续派", second: `const second = "${secondPromiseCall}";` },
  "promise-wrong-column": { name: "同一新增行的错列不触发续派", shift: 1 },
  "promise-same-line": { name: "同一行的正确列不能覆盖另一处非调用诊断", second: `${secondPromiseCall} Promise.withResolvers;`, sameLine: true },
  "promise-incomplete": { name: "未闭合的调用不触发续派", second: "const second = Promise.withResolvers(" },
  "promise-next-error": { name: "未闭合调用的语法错误落在下一条语句时拒绝续派",
    second: "const second = Promise.withResolvers(42", syntaxError: true },
  "promise-hidden-new": { name: "补丁片段外的 new 无法核实时不把构造器当作调用",
    prefix: "export const value = new", second: "Promise.withResolvers();" },
  "promise-hidden-comment": { name: "片段外开启的多行注释无法核实时不续派",
    prefix: "/*", second: "Promise.withResolvers();" },
  "promise-unknown": { name: "匹配的调用和未知诊断混合时不触发续派", code: "TS9999" },
  "promise-mixed": { name: "不借用普通类型诊断的行号规则放行混合失败", code: "TS2322", second: "const x: boolean = 42;", member: "x:" },
  "promise-old-line": { name: "旧的上下文行上的调用不触发续派", unchanged: true },
  "promise-no-authorization": { name: "两处调用均匹配但缺少授权时不触发续派" },
};

const useConstCode = "BIOME:warning:lint/style/useConst";
const useConstScenarios: Readonly<Record<string, readonly [number, string] | undefined>> = {
  "const-calls": [1, "同一行及跨文件的 let 按实际列号匹配并只续派一次"],
  "const-javascript": [1, "合法 JavaScript 声明按实际列号续派一次"],
  "const-html": [2, "拒绝 HTML 中形似声明的纯文本"],
  "const-css": [2, "拒绝 CSS 中形似声明的纯文本"],
  "const-js-type": [2, "拒绝 JS 文件中的类型注解"],
  "const-mjs-type": [2, "拒绝 MJS 文件中的类型注解"],
  "const-mjs-if": [2, "拒绝 MJS 中无语句块的条件声明"],
  "const-mts-if": [2, "拒绝 MTS 中无语句块的条件声明"],
  "const-duplicate": [2, "拒绝同一作用域中的重复声明"],
  "const-restart": [1, "续派记录写入前重启可在原提交续派一次"],
  "const-write-error": [1, "设备池写入后认领交接失败时重启不重复派发"],
  "const-second-failure": [1, "声明和赋值分开的续修复检失败时停止发布"],
  "const-git-multi": [1, "从固定提交还原多个片段并验证 let 位置"],
  "const-git-offset": [2, "拒绝新增位置与片段坐标不符"],
  "const-git-both": [2, "拒绝两侧偏移且原始上下文不符"],
  "const-git-missing": [2, "固定 Git 对象缺失时拒绝按工作树核对"],
  "const-git-wrong": [2, "固定 Git 对象与原文件摘要不同时拒绝续派"],
  "const-old": [2, "拒绝旧上下文行的 let"],
  "const-file": [2, "拒绝其他获批文件中的错误位置"],
  "const-line": [2, "拒绝整组诊断中的一处错行"],
  "const-column": [2, "拒绝非 ASCII 前缀后的 UTF-16 错列"],
  "const-adjacent": [2, "拒绝指向相邻 const 声明的位置"],
  "const-comment": [2, "拒绝注释内的 let"],
  "const-string": [2, "拒绝字符串内的 let"],
  "const-syntax": [2, "候选存在语法错误时拒绝整组诊断"],
  "const-other-rule": [2, "拒绝其他 Biome 规则"],
  "const-mixed": [2, "拒绝混合 TypeScript 和 useConst 诊断"],
  "const-incomplete": [2, "拒绝不完整的诊断"],
  "const-patch-count": [2, "拒绝计数与候选不一致的补丁片段"],
  "const-before-digest": [2, "拒绝候选的错误原文件摘要"],
  "const-after-digest": [2, "拒绝候选全文无法达到的结果摘要"],
  "const-patch-digest": [2, "拒绝错误的候选补丁摘要"],
  "const-receipt-digest": [2, "拒绝摘要不一致的失败回执"],
  "const-no-grant": [2, "缺少自动修复授权时拒绝续派"],
  "const-revoked": [2, "检出后授权失效时拒绝续派"],
  "const-owner": [2, "负责人变化时拒绝续派"],
  "const-issue": [2, "工单版本变化时拒绝续派"],
  "const-plan": [2, "计划版本变化时拒绝续派"],
  "const-base": [2, "固定基线变化时拒绝续派"],
};

const nonNullCode = "BIOME:warning:lint/style/noNonNullAssertion";
const pairedScenarios: Readonly<Record<string, readonly [1 | 2, string] | undefined>> = {
  "pair-git-multi": [1, "新增测试的两种诊断逐项匹配，跨片段续修一次并完成检查和模拟发布"],
  "pair-restart": [2, "等待设备时重启仍只消费一次原失败回执"],
  "pair-write-error": [2, "派发写入后认领交接失败，重启不重复派发"],
  "pair-second-failure": [2, "续修再次检查失败后停止派发和发布"],
  "pair-no-grant": [2, "未授权原范围自动修复时保留失败"],
  "pair-expired": [2, "批准范围已失效时拒绝续派"],
  "pair-revoked": [2, "检出后授权失效时停止派发"],
  "pair-owner": [2, "负责人变化时拒绝续派"],
  "pair-issue": [2, "工单正文变化时等待核对"],
  "pair-plan": [2, "计划版本变化时拒绝续派"],
  "pair-base": [2, "批准基线变化时拒绝续派"],
  "pair-history": [2, "已有其他派发记录时拒绝续派"],
  "pair-foreign": [2, "候选文件不属于当前批准路径时拒绝续派"],
  "pair-source": [2, "拒绝 src 下同名测试文件"],
  "pair-helper": [2, "拒绝 tests 下非测试模块"],
  "pair-incomplete": [2, "诊断不完整时拒绝续派"],
  "pair-other": [2, "混入普通类型错误时不能回退到按行判断"],
  "pair-other-biome": [2, "混入其他 Biome 规则时拒绝续派"],
  "pair-biome-only": [2, "单独的非空断言警告不能续派"],
  "pair-ts-only": [2, "单独的 TS18048 仍沿用原新增行规则"],
  "pair-old": [2, "同组只有一处标识符来自旧上下文时拒绝续派"],
  "pair-wrong-line": [2, "标识符行号错误时拒绝整组诊断"],
  "pair-ts-column": [2, "拒绝非 BMP 前缀后按码点计算的 TypeScript 列号"],
  "pair-biome-column": [2, "拒绝非 BMP 前缀后按 UTF-16 计算的 Biome 列号"],
  "pair-cross-line": [2, "跨行非空表达式不能按末行位置认领"],
  "pair-not-identifier": [2, "非空表达式起点不能替代标识符起点"],
  "pair-not-assertion": [2, "普通标识符起点不能替代非空表达式起点"],
  "pair-comment": [2, "注释内的标识符不能补齐诊断"],
  "pair-string": [2, "字符串内的非空断言不能补齐诊断"],
  "pair-syntax": [2, "候选全文存在语法错误时拒绝续派"],
  "pair-git-offset": [2, "片段新增坐标偏移时拒绝续派"],
  "pair-git-both": [2, "两侧坐标偏移且原上下文不符时拒绝续派"],
  "pair-git-missing": [2, "缺少固定提交时不能使用当前工作树"],
  "pair-git-wrong": [2, "固定提交原件摘要冲突时拒绝续派"],
  "pair-patch-count": [2, "片段行数与候选不一致时拒绝续派"],
  "pair-before-digest": [2, "候选原文件摘要与授权记录不一致时拒绝续派"],
  "pair-after-digest": [2, "候选结果摘要不一致时拒绝续派"],
  "pair-patch-digest": [2, "候选补丁摘要冲突时拒绝续派"],
  "pair-receipt-digest": [2, "原失败回执摘要冲突时拒绝续派"],
};

function pairedDiagnostics(scenario: string, path: string, line: number, calls: string, extra: string) {
  const tsColumn = calls.indexOf("left") + 1;
  const biomeColumn = (token: string) => [...calls.slice(0, calls.indexOf(token))].length + 1;
  const ts = (row: number, column: number) => `${path}:${row}:${column} TS18048`;
  const biome = (row: number, column: number) => `${path}:${row}:${column} ${nonNullCode}`;
  if (line === 6) return [ts(line, tsColumn), biome(line, biomeColumn("right!"))];
  if (scenario === "ts-only") return [ts(line, tsColumn - 1)];
  if (scenario === "biome-only") return [biome(line, biomeColumn("left!"))];
  const diagnostics = [
    ts(line, tsColumn - Number(scenario === "ts-column")),
    ts(scenario === "wrong-line" ? 6 : line, calls.indexOf("right") + 1),
    biome(line, biomeColumn("left!") + Number(scenario === "biome-column")),
    biome(line, biomeColumn("right!")),
    scenario === "cross-line" ? biome(19, 5) : biome(18, 3),
  ];
  if (scenario === "old") diagnostics.push(ts(2, 3));
  if (scenario === "not-identifier") diagnostics.push(ts(18, 3));
  if (scenario === "not-assertion") diagnostics.push(biome(line, biomeColumn("left")));
  if (scenario === "comment") diagnostics.push(ts(6, extra.indexOf("left") + 1));
  if (scenario === "string") diagnostics.push(biome(6, extra.indexOf("right!") + 1));
  if (scenario === "other") diagnostics.push(`${path}:5:${tsColumn} TS2322`);
  if (scenario === "other-biome") diagnostics.push(`${path}:5:1 ${useConstCode}`);
  return diagnostics;
}

function useConstSample(scenario: string, path: string) {
  const context = "/*🧪*/ let prior = 0;";
  const conditional = scenario === "const-mjs-if" || scenario === "const-mts-if";
  const first = `${conditional ? "if (true) " : "/*🧪*/ "}let quantity = 1; const adjacent = 2; let description = 'x';`;
  const comment = "/* let hidden = 2; */";
  const quoted = "const message = 'let hidden = 2;';";
  const additions = [first, scenario === "const-second-failure" ? "\tlet volume: number;" : "\tlet",
    scenario === "const-second-failure" ? "volume = 2;" : "  volume = 2;", comment, quoted];
  if (scenario === "const-syntax") additions.push("let broken = ;");
  if (scenario === "const-js-type" || scenario === "const-mjs-type") additions[2] = "  volume: number = 2;";
  if (scenario === "const-duplicate") additions[2] = "  quantity = 2;";
  const before = `${context}\n${fileText}`;
  const after = `${context}\n${additions.join("\n")}\n`;
  const extra = { path: "src/queue-extra.mts", before: "export {};\n", after: "  let reserve = 3;\n// second line\n" };
  const header = (file: string) => [`diff --git a/before/${file} b/after/${file}`, `--- a/before/${file}`, `+++ b/after/${file}`];
  const patch = [...header(path), `@@ -1,2 +1,${1 + additions.length} @@`, ` ${context}`, `-${fileText.trimEnd()}`,
    ...additions.map(line => `+${line}`), ...header(extra.path), "@@ -1 +1,2 @@", "-export {};", "+  let reserve = 3;", "+// second line", ""].join("\n");
  const secondColumn = [...first.slice(0, first.lastIndexOf("let "))].length + 1;
  const changedLocation: Readonly<Record<string, string>> = {
    "const-old": `${path}:1:7`, "const-file": `${extra.path}:2:7`, "const-line": `${path}:3:7`, "const-column": `${path}:2:8`,
    "const-adjacent": `${path}:2:${[...first.slice(0, first.indexOf("const"))].length + 1}`,
    "const-comment": `${path}:5:${comment.indexOf("let") + 1}`, "const-string": `${path}:6:${quoted.indexOf("let") + 1}`,
  };
  const diagnostics = [
    `${changedLocation[scenario] ?? `${path}:2:${conditional ? 11 : 7}`} ${scenario === "const-other-rule" ? "BIOME:warning:lint/style/useNamingConvention" : useConstCode}`,
    `${path}:2:${secondColumn} ${scenario === "const-mixed" ? "TS2322" : useConstCode}`,
    `${path}:3:2 ${useConstCode}`,
    `${extra.path}:1:3 ${useConstCode}`,
  ];
  return { revision: base, before, after, patch, diagnostics, extra };
}

function gitSample(t: TestContext, scenario: string, path: string, useConst = false, paired = false) {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "souflow-recovery-"));
  t.after(() => { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  process.chdir(root);
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  git("init", "-q");
  mkdirSync(path.startsWith("tests/") ? "tests" : "src");
  const lines = Array.from({ length: 22 }, (_, index) => `// line ${index + 1}`);
  if (paired) {
    // 新增调用若被执行会立即抛错。恢复只允许解析，不能运行候选模块。
    lines[0] = "const left = undefined as string | undefined, right = undefined as string | undefined;";
    if (scenario === "old") lines[1] = "  left.trim();";
  }
  const extra = scenario === "comment" ? "  /* left.trim(); */" : scenario === "string" ? "  'right!.trim();';"
    : scenario === "syntax" ? "  const broken = ;" : "// extra line";
  const both = scenario === "git-both";
  const repeated = paired ? "  left.trim(); right!.trim();" : useConst ? "let repeated = 1;" : "Promise.withResolvers();";
  const first = paired ? "  /*🧪*/ left.trim(); right.trim(); left!.trim(); right!.trim();"
    : useConst ? "let local = 1;" : firstPromiseCall;
  const second = paired ? "  [left, right]" : useConst ? "  let distant = 2;" : secondPromiseCall;
  if (both) lines.splice(1, 12, ...Array.from({ length: 4 }, (_, index) =>
    ["// open", index === 2 ? "// replace" : repeated, "// close"]).flat());
  const offset = scenario === "git-offset";
  if (offset) lines[5] = first;
  const shifted = scenario === "git-separator";
  if (shifted) {
    lines[0] = "// first\u2028// continued";
    lines[3] = first;
  }
  const before = lines.join("\n") + "\n";
  writeFileSync(path, before);
  git("add", path);
  const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  commit();
  const oldCall = shifted || offset;
  if (both) lines[8] = repeated;
  else lines[4] = oldCall ? "// safe edit" : first;
  lines[16] = oldCall || both ? "// second edit" : second;
  if (!oldCall && !both) {
    if (paired) lines[17] = "    [0]!.trim();";
    else lines.splice(17, 1);
    lines.splice(5, 0, extra);
  }
  const after = lines.join("\n") + "\n";
  writeFileSync(path, after);
  const diff = git("diff", "--src-prefix=a/before/", "--dst-prefix=b/after/", "--unified=3", "--", path);
  const patch = both ? diff.replace("@@ -6,7 +6,7 @@", "@@ -3,7 +3,7 @@")
    : offset ? diff.replace("@@ -2,7 +2,7 @@", "@@ -2,7 +3,7 @@") : diff;
  if (offset || both) assert.notEqual(patch, diff);
  assert.equal(patch.match(/^@@ /gm)?.length, 2);
  // 检出目录故意与基线和候选均不同，恢复只能根据固定 Git 对象还原。
  writeFileSync(path, "// unrelated\n");
  if (scenario === "git-wrong") { git("add", path); commit(); }
  const revision = git("rev-parse", "HEAD").trim();
  if (scenario === "git-missing") process.chdir(cwd);
  if (paired) return { revision, before, after, patch,
    diagnostics: pairedDiagnostics(scenario, path, both || offset ? 6 : 5, both ? repeated : first, extra) };
  const code = useConst ? useConstCode : "TS2550";
  const marker = useConst ? "let" : "withResolvers";
  if (both) return { revision, before, after, patch, diagnostics: [`${path}:6:${repeated.indexOf(marker) + 1} ${code}`] };
  const locations = oldCall ? [first] : [first, second];
  return { revision, before, after, patch, diagnostics: locations.map((text, i) =>
    `${path}:${i ? 18 : offset ? 6 : 5}:${text.indexOf(marker) + 1} ${code}`) };
}

async function originalFailure(scenario: string, t: TestContext) {
  const promise = promiseScenarios[scenario];
  const paired = pairedScenarios[scenario];
  const variant = scenario.replace(/^(?:pair|const)-/, "");
  const assertion = scenario.startsWith("assertion");
  const typeMismatch = ["typescript", "not-authorized", "old-error"].includes(scenario);
  const oldError = scenario === "old-error" || scenario === "assertion-old-error";
  const extensions: Record<string, string> = { "const-html": "html", "const-css": "css", "const-js-type": "js",
    "const-mjs-type": "mjs", "const-javascript": "js", "const-mjs-if": "mjs", "const-duplicate": "mjs" };
  const extension = extensions[scenario];
  const path = scenario === "pair-source" ? "src/queue.test.mts" : scenario === "pair-helper" ? "tests/queue.mts"
    : assertion || paired ? "tests/queue.test.mts" : extension ? `src/queue-1.${extension}` : fileFor(1);
  const above = assertion ? [
    'import assert from "node:assert/strict"; import test from "node:test";',
    `test("previous", () => assert.equal(1, ${oldError ? 2 : 1}));`,
  ] : [];
  const sourceLine = assertion ? 'test("ready", () => assert.equal(typeof false, "boolean"));'
    : typeMismatch ? "export const ready: boolean = false;" : fileText.trimEnd();
  const below = promise?.unchanged ? [secondPromiseCall]
    : !assertion && oldError ? ["export const previous: number = true;"] : [];
  const prefix = promise?.prefix ? [promise.prefix, "// one", "// two", "// three"] : [];
  const beforeLines = [...prefix, ...above, sourceLine, ...below];
  const useConst = useConstScenarios[scenario];
  const constSample = useConst && !scenario.startsWith("const-git-") ? useConstSample(scenario, path) : undefined;
  const sample = paired ? gitSample(t, variant, path, false, true)
    : constSample ?? (scenario.startsWith("const-git-") ? gitSample(t, scenario.slice("const-".length), path, true)
    : scenario.startsWith("git-") ? gitSample(t, scenario, path) : undefined);
  const before = sample?.before ?? [...beforeLines, ""].join("\n");
  const extra = constSample?.extra;
  const fixture = await queueFixture([1], sample?.revision ?? base, new Map([[1, { path, text: before,
    ...(extra ? { additional: [{ path: extra.path, text: extra.before }] } : {}) }]]));
  const original = fixture.claims.get("1");
  assert.ok(original?.approval && original.delivery);
  const device = queueDevice("a");
  const pool = createCodeWorkerPool(memory(fixture.attempts), new Set([device.id]));
  const work = fixture.work(1);
  const signal = AbortSignal.timeout(workerTimeout);
  try {
    const poll = pool.poll(device, signal);
    const editable = new Map([[path, { content: before, mode: 0o100644 }]]);
    if (extra) editable.set(extra.path, { content: extra.before, mode: 0o100644 });
    const job = pool.execute(work, signal, workerTimeout, () => {}, async () => {}, receipt =>
      verifyCandidatePatch(editable, receipt.candidateFiles ?? [], receipt.candidatePatch ?? ""));
    const offer = await nextOffer(poll);
    assert.equal(await acceptOffer(pool, device, offer), 200);
    const sessionId = scenario === "not-started" ? "old-thread" : startOffer(pool, device, offer);
    const replacement = scenario === "syntax" ? "" : scenario === "typo" ? "({workable:true}).workabl"
      : (assertion || typeMismatch) && !oldError ? '"true"' : "true";
    const changedLine = sourceLine.replace("false", replacement);
    const second = promise?.second ?? secondPromiseCall;
    const additions = promise?.prefix ? [second] : promise
      ? [firstPromiseCall, ...(promise.unchanged ? [] : [second]), ...(promise.syntaxError ? ["", "const y = 2;"] : [])]
      : [changedLine];
    const after = sample?.after ?? [...prefix, ...above, ...additions, ...below, ""].join("\n");
    const changed = [{ path, before, after }, ...(extra ? [extra] : [])];
    const candidateFiles = changed.map(file => ({ path: file.path, before: contentDigest(file.before),
      after: contentDigest(file.after), mode: 0o100644 as const }));
    const candidatePatch = sample?.patch ?? [`diff --git a/before/${path} b/after/${path}`, `--- a/before/${path}`, `+++ b/after/${path}`,
      ...(prefix.length ? ["@@ -2,4 +2,4 @@", ...prefix.slice(1).map(line => ` ${line}`)]
        : [`@@ -1,${beforeLines.length} +1,${above.length + additions.length + below.length} @@`]),
      ...above.map(line => ` ${line}`), `-${sourceLine}`, ...additions.map(line => `+${line}`),
      ...below.map(line => ` ${line}`), ""].join("\n");
    const code = assertion ? "TEST:ERR_ASSERTION" : scenario === "environment" ? "TS2307"
      : scenario === "syntax" ? "TS1109" : scenario === "typo" ? "TS2551" : "TS2322";
    const diagnosticLine = oldError ? 2 : above.length + 1;
    const column = assertion ? (beforeLines[diagnosticLine - 1]?.indexOf("assert.equal") ?? -1) + 1 : 14;
    assert.ok(column > 0);
    const diagnostics = sample ? sample.diagnostics : prefix.length ? [`${path}:5:9 TS2550`] : promise ? [
      `${path}:1:${firstPromiseCall.indexOf("withResolvers") + 1} TS2550`,
      ...(promise.sameLine ? [`${path}:2:${second.indexOf("withResolvers") + 1} TS2550`] : []),
      `${path}:2:${second.lastIndexOf(promise.member ?? "withResolvers") + 1 + (promise.shift ?? 0)} ${promise.code ?? "TS2550"}`,
      ...(promise.syntaxError ? [`${path}:4:1 TS1005`] : []),
    ] : [`${path}:${diagnosticLine}:${column} ${code}`];
    const failure = readCodeReceipt({ id: offer.id, digest: offer.digest, phase: "failed", at: 3, failureStage: "tests",
      isolation: { step: "quality", outcome: "exit", exitCode: promise ? 2 : 1, diagnostics,
        ...(variant === "incomplete" ? { diagnosticsIncomplete: true } : {}) },
      candidateFiles, candidateDigest: contentDigest(JSON.stringify(candidateFiles)),
      ...(scenario === "missing-patch" ? {} : { candidatePatch, candidatePatchDigest: contentDigest(candidatePatch) }) });
    assert.ok(failure?.phase === "failed");
    assert.equal(pool.receipt(device, failure), 200);
    assert.deepEqual(await job, failure);
    assert.equal(pool.receipt(device, failure), 200);
    const row = fixture.attempts.get(offer.id);
    assert.ok(row?.receipt);
    let savedFailure = failure;
    if (["patch-count", "before-digest", "after-digest", "patch-digest"].includes(variant)) {
      // 先保存已经设备池验证的回执，再模拟重启读取时发现持久化内容变化。
      const files = candidateFiles.map(file => file.path !== path ? file : { ...file,
        ...(variant === "before-digest" ? { before: "a".repeat(64) } : {}),
        ...(variant === "after-digest" ? { after: "b".repeat(64) } : {}) });
      const patch = variant !== "patch-count" ? candidatePatch : paired
        ? candidatePatch.replace("@@ -2,7 +2,8 @@", "@@ -2,7 +2,9 @@")
        : candidatePatch.replace("@@ -1,2 +1,6 @@", "@@ -1,2 +1,7 @@");
      if (variant === "patch-count") assert.notEqual(patch, candidatePatch);
      const altered = { ...failure, candidateFiles: files, candidateDigest: contentDigest(JSON.stringify(files)),
        candidatePatch: patch, candidatePatchDigest: variant === "patch-digest" ? "b".repeat(64) : contentDigest(patch) };
      Object.assign(row.receipt, { candidateFiles: altered.candidateFiles, candidateDigest: altered.candidateDigest,
        candidatePatch: altered.candidatePatch, candidatePatchDigest: altered.candidatePatchDigest,
        digest: contentDigest(JSON.stringify(altered)) });
      savedFailure = altered;
    }
    if (["bad-digest", "promise-digest", "receipt-digest"].includes(variant)) row.receipt.digest = "b".repeat(64);
    if (scenario === "conflicting-offer" || scenario === "pair-history") {
      fixture.attempts.set(id(4), { ...row, id: id(4), state: "cancelled" });
    }
    const delivery = { ...original.delivery, ...(scenario === "upstream" ? { dependsOn: [2] } : {}),
      ...(variant === "base" ? { baseRevision: revision } : {}),
      ...(scenario === "pair-foreign" ? { files: ["tests/other.test.mts"] } : {}) };
    const approval = variant === "plan" ? { ...original.approval, version: original.approval.version + 1 } : original.approval;
    const failed = { ...original, approval, delivery, phase: "deliveryFailed" as const, sessionId, failure: workerDeliveryFailure(savedFailure) };
    if (scenario === "conflicting-failure") failed.failure.candidatePatchDigest = "a".repeat(64);
    fixture.claims.set("1", { ...failed, deviceWait: { version: 1, binding: deviceWaitBinding(queueRepo, failed), offered: offer.id } });
    const issue = fixture.issues.get(1);
    assert.ok(issue);
    if (["wrong-owner", "owner"].includes(variant)) fixture.issues.set(1, { ...issue, assignees: ["another"] });
    if (variant === "issue") fixture.issues.set(1, { ...issue, body: "新版本工单" });
    const retryEdits = paired ? changed.map(file => ({ ...file,
      after: file.after.replace(/(left|right|\[0\])!?\.trim\(\)/g, "$1?.trim()"),
    })) : useConst ? changed.map(file => ({ ...file,
      after: file.after.replace(/\blet(?=\s+(?:quantity|description|volume|reserve|local|distant)\b)/g, "const"),
    })) : undefined;
    return { fixture, oldOffer: offer.id, device, work, failed, retryEdits, editable };
  } finally { pool.close(); }
}
testWorkerRepairDecision(originalFailure);
test("原卡授权的设备工单自动续派", async t => {
  const acceptanceNames: Readonly<Record<string, string | undefined>> = {
    typescript: "[AC-1] [Issue #478] TS2322 在原批准提交续派一次并完成模拟发布",
    assertion: "[AC-1] [Issue #478] TEST:ERR_ASSERTION 在原批准提交续派一次并完成模拟发布",
    "not-authorized": "[AC-2] [Issue #478] TS2322 命中新增行但无自动修复授权时不续派",
    "assertion-not-authorized": "[AC-2] [Issue #478] TEST:ERR_ASSERTION 命中新增行但无自动修复授权时不续派",
    "old-error": "[AC-2] [Issue #478] TS2322 指向未修改的第二行时不续派",
    "assertion-old-error": "[AC-2] [Issue #478] TEST:ERR_ASSERTION 指向未修改的第二行时不续派",
  };
  for (const scenario of ["typescript", "syntax", "typo", "old-error", "assertion", "not-authorized", "assertion-not-authorized",
    "assertion-old-error", "not-started", "missing-patch", "incomplete", "bad-digest", "conflicting-failure", "environment", "conflicting-offer",
    "explicit-override", "wrong-owner", "upstream", "write-error", "second-failure", "revoked", ...Object.keys(promiseScenarios),
    ...Object.keys(useConstScenarios), ...Object.keys(pairedScenarios)]) {
    const promise = promiseScenarios[scenario];
    const useConst = useConstScenarios[scenario];
    const paired = pairedScenarios[scenario];
    const variant = scenario.replace(/^(?:pair|const)-/, "");
    const acceptanceName = paired ? `[AC-${paired[0]}] [Issue #570] ${paired[1]}`
      : useConst ? `[AC-${useConst[0]}] [Issue #536] ${useConst[1]}`
      : promise ? `[AC-1] [Issue #531] ${promise.name}` : acceptanceNames[scenario];
    await t.test(acceptanceName ?? `[AC-2] [Issue #471] 原提交上的一次设备续派 ${scenario}`, async child => {
      const { fixture, oldOffer, device, work, failed, retryEdits, editable } = await originalFailure(scenario, child);
      assert.ok(failed.approval);
      const explicit = { issue: 1, requestId: failed.requestId, version: failed.approval.version,
        issueRevision: failed.approval.issueRevision, revision: base, attemptId: id(3) };
      let authorized = !["not-authorized", "assertion-not-authorized", "promise-no-authorization", "no-grant"].includes(variant);
      const writeError = variant === "write-error";
      const revoked = variant === "revoked";
      const secondFailure = variant === "second-failure";
      let pool: ReturnType<typeof createCodeWorkerPool>;
      const options = { delivery: {
        reviewScopeCurrent: () => scenario !== "pair-expired",
        failedWorkerAttempt: (scope: Parameters<typeof pool.failedAttempt>[0]) => pool.failedAttempt(scope),
        automaticWorkerRepair: { authorized: () => authorized, attemptsForIssue: () => pool.attemptsForIssue(queueRepo, 1) },
        ...(scenario === "explicit-override" ? { sourceRefresh: explicit, recoverDeviceTestAttempts: new Set([explicit.attemptId]) } : {}),
      }, async checkout(request: QueuePrepare) {
        assert.deepEqual(request.spec, failed.delivery);
        assert.deepEqual(request.previousFailure, failed.failure);
        assert.equal(request.requireDevice, true);
        assert.equal(request.sourceHandoff, undefined);
        if (useConst || paired) {
          const stored = fixture.attempts.get(oldOffer)?.receipt;
          assert.ok(stored?.candidatePatch && stored.isolation?.diagnostics?.length);
          assert.equal(request.previousFailure?.candidatePatch, stored.candidatePatch);
          assert.equal(request.previousFailure?.candidatePatchDigest, contentDigest(stored.candidatePatch));
          assert.deepEqual(request.previousFailure?.isolation?.diagnostics, stored.isolation.diagnostics);
          assert.equal(stored.thread, failed.sessionId);
        }
        if (revoked) authorized = false;
        return work.revision;
      } };
      const open = () => {
        const session = fixture.open(options);
        pool = session.workers;
        if (paired && secondFailure) {
          // 队列夹具默认不接收失败补丁，续修也要通过与首次相同的候选校验。
          const execute = pool.execute.bind(pool);
          pool.execute = (...args) => {
            assert.equal(args[5], undefined);
            args[5] = receipt => verifyCandidatePatch(editable, receipt.candidateFiles ?? [], receipt.candidatePatch ?? "");
            return execute(...args);
          };
        }
        return session;
      };
      const expectedOffer = ["typescript", "syntax", "typo", "assertion", "second-failure", "promise-calls", "git-multi",
        "const-calls", "const-javascript", "const-restart", "const-second-failure", "const-git-multi",
        "pair-git-multi", "pair-restart", "pair-second-failure", "pair-ts-only"].includes(scenario);
      const originalAttempts = structuredClone(fixture.attempts);
      if (paired) {
        const original = originalAttempts.get(oldOffer);
        assert.equal(original?.state, "failed");
        assert.equal(original?.revision, work.revision);
        assert.equal(original?.receipt?.failureFrom, "started");
        assert.equal(original?.receipt?.thread, failed.sessionId);
        assert.deepEqual(original?.receipt?.isolation?.diagnostics, failed.failure.isolation?.diagnostics);
        if (scenario === "pair-git-multi") {
          const evidence = original?.receipt?.isolation;
          assert.equal(evidence?.diagnosticsIncomplete, undefined);
          assert.equal(evidence?.diagnostics?.length, 5);
          assert.deepEqual(new Set(evidence?.diagnostics?.map(item => item.split(" ").at(-1))), new Set(["TS18048", nonNullCode]));
          assert.equal(original?.receipt?.candidatePatch?.match(/^@@ /gm)?.length, 2);
        }
      }
      if (variant === "restart") {
        const waiting = open();
        let checkpoint: ReturnType<typeof fixture.claims.get>;
        try {
          await waiting.dispatch.refresh();
          await setImmediate();
          checkpoint = structuredClone(fixture.claims.get("1"));
          assert.equal(checkpoint?.pendingWorkerAttempt, oldOffer);
          assert.equal(checkpoint?.recoveredWorkerAttempts, undefined);
          assert.deepEqual(checkpoint.failure, failed.failure);
          assert.deepEqual(fixture.attempts, originalAttempts);
        } finally { await waiting.close(); }
        // 模拟进程骤停，重启读取派发前的快照，不带入夹具正常关闭时产生的取消结果。
        fixture.claims.set("1", checkpoint);
      }
      let interrupted: ReturnType<typeof fixture.claims.get>;
      const persist = fixture.claims.set.bind(fixture.claims);
      fixture.claims.set = (key, claim) => {
        if (claim.recoveryDispatchAttempt && writeError) {
          interrupted = fixture.claims.get(key);
          throw Error("模拟派发已保存、认领交接写入失败");
        }
        return persist(key, claim);
      };
      const session = open();
      const polling = new AbortController();
      try {
        const deadline = AbortSignal.timeout(workerTimeout);
        const poll = session.workers.poll(device, AbortSignal.any([polling.signal, deadline]));
        await Promise.all([session.dispatch.refresh(), session.dispatch.refresh()]);
        await setImmediate();
        if (expectedOffer) {
          const offer = await nextOffer(poll);
          assert.notEqual(offer.id, oldOffer);
          assert.deepEqual(offer.work, work);
          assert.equal(offer.work.revision, failed.delivery.baseRevision);
          assert.equal(offer.digest, contentDigest(JSON.stringify(offer.work)));
          assert.deepEqual([...fixture.attempts.keys()], [...originalAttempts.keys(), offer.id]);
          assert.equal(fixture.attempts.get(offer.id)?.state, "offered");
          const resumed = fixture.claims.get("1");
          assert.equal(resumed?.recoveryDispatchAttempt, offer.id);
          assert.deepEqual(resumed?.recoveredWorkerAttempts, [oldOffer]);
          assert.equal(resumed?.pendingWorkerAttempt, undefined);
          assert.equal(resumed?.retryCount, 1);
          assert.deepEqual(resumed?.approval, failed.approval);
          assert.deepEqual(resumed?.delivery, failed.delivery);
          assert.equal(await acceptOffer(session.workers, device, offer), 200);
          assert.equal(fixture.attempts.get(offer.id)?.state, "accepted");
          assert.deepEqual(fixture.accepted, [offer.id]);
          if (secondFailure) {
            startOffer(session.workers, device, offer);
            const isolation = paired ? failed.failure.isolation : useConst ? { step: "quality", outcome: "exit", exitCode: 2,
              diagnostics: [`${failed.delivery.files[0]}:3:8 TS1155`, `${failed.delivery.files[0]}:4:1 TS2588`] } as const : undefined;
            const prior = originalAttempts.get(oldOffer)?.receipt;
            const candidate = paired ? { candidatePatch: prior?.candidatePatch, candidateFiles: prior?.candidateFiles,
              candidateDigest: prior?.candidateDigest, candidatePatchDigest: prior?.candidatePatchDigest } : {};
            const next = readCodeReceipt({ id: offer.id, digest: offer.digest, ...candidate,
              at: 3, phase: "failed", failureStage: "tests", ...(isolation ? { isolation } : {}) });
            assert.ok(next?.phase === "failed");
            assert.equal(session.workers.receipt(device, next), 200);
            await setImmediate();
            if (paired) {
              assert.ok(prior?.candidatePatchDigest && prior.candidateDigest);
              const receipt = fixture.attempts.get(offer.id)?.receipt;
              assert.equal(receipt?.candidatePatchDigest, prior.candidatePatchDigest);
              assert.equal(receipt?.candidateDigest, prior.candidateDigest);
              await session.dispatch.refresh();
              assert.equal(fixture.attempts.size, 2);
              assert.deepEqual(session.prepares, [1]);
            }
            if (useConst || paired) {
              assert.equal(fixture.claims.get("1")?.phase, "deliveryFailed");
              assert.deepEqual(fixture.claims.get("1")?.failure?.isolation, isolation);
              assert.equal(fixture.attempts.get(offer.id)?.state, "failed");
              assert.deepEqual(fixture.tested, []);
              assert.deepEqual(fixture.writes, []);
            }
          } else {
            const thread = startOffer(session.workers, device, offer);
            assert.equal(fixture.attempts.get(offer.id)?.state, "started");
            assert.equal(fixture.attempts.get(offer.id)?.receipt?.thread, thread);
            assert.deepEqual(session.starts, [thread]);
            if (useConst || paired) assert.notEqual(thread, failed.sessionId);
            const result = submitTestedOffer(session.workers, device, offer, retryEdits);
            assert.deepEqual(result.edits, retryEdits ?? [{ path: failed.delivery.files[0], before: "false", after: "true" }]);
            const tested = fixture.attempts.get(offer.id);
            assert.equal(tested?.state, "tested");
            assert.equal(tested?.receipt?.thread, thread);
            assert.equal(tested?.receipt?.patch, contentDigest(JSON.stringify(result)));
            if (paired) {
              assert.equal(tested?.revision, work.revision);
              assert.equal(result.edits.length, 1);
              assert.ok(result.edits[0]?.after.includes("left?.trim()"));
              assert.ok(result.edits[0]?.after.includes("[0]?.trim()"));
              assert.ok(!result.edits[0]?.after.includes("!.trim()"));
            }
            assert.deepEqual(fixture.tested, [offer.id]);
            await session.waitForDelivery(1, AbortSignal.timeout(workerTimeout));
            assert.deepEqual(fixture.writes, [1]);
            assert.deepEqual(fixture.attempts.get(oldOffer), originalAttempts.get(oldOffer));
          }
        } else {
          assert.equal(deadline.aborted, false);
          polling.abort();
          assert.deepEqual(await poll, { status: 200, offer: null });
          assert.deepEqual(session.prepares, writeError || revoked ? [1] : []);
          assert.equal(fixture.claims.get("1")?.retryCount, undefined);
          if (useConst || paired) {
            assert.deepEqual(fixture.attempts.get(oldOffer), originalAttempts.get(oldOffer));
            assert.deepEqual(fixture.accepted, []);
            assert.deepEqual(session.starts, []);
            assert.deepEqual(fixture.tested, []);
            assert.deepEqual(fixture.writes, []);
          }
          if (acceptanceName && !writeError && !revoked) {
            assert.deepEqual(fixture.attempts, originalAttempts);
            // 远端正文变化在派发前的在线核对中发现，保留原尝试等待人工核对。
            if (variant === "issue") {
              const paused = fixture.claims.get("1");
              assert.equal(paused?.phase, "uncertain");
              assert.deepEqual(paused?.failure, { stage: "preflight", reason: "unavailable" });
              assert.equal(paused?.pendingWorkerAttempt, oldOffer);
            } else assert.equal(fixture.claims.get("1")?.pendingWorkerAttempt, undefined);
            assert.equal(fixture.claims.get("1")?.recoveredWorkerAttempts, undefined);
            assert.deepEqual(fixture.accepted, []);
            assert.deepEqual(session.starts, []);
            assert.deepEqual(fixture.tested, []);
            assert.deepEqual(fixture.writes, []);
          }
        }
      } finally { polling.abort(); await session.close(); }
      if (writeError) {
        assert.ok(interrupted);
        persist("1", interrupted);
        assert.equal([...fixture.attempts.values()].at(-1)?.state, "cancelled");
      }
      const beforeRestart = {
        attempts: structuredClone(fixture.attempts),
        accepted: [...fixture.accepted], tested: [...fixture.tested], writes: [...fixture.writes],
      };
      const restored = open();
      const restartPolling = new AbortController();
      try {
        const restartPoll = acceptanceName ? restored.workers.poll(device, restartPolling.signal) : undefined;
        await restored.dispatch.refresh();
        await setImmediate();
        if (restartPoll) {
          restartPolling.abort();
          assert.deepEqual(await restartPoll, { status: 200, offer: null });
        }
        assert.deepEqual(restored.prepares, []);
        assert.equal(fixture.attempts.size, originalAttempts.size + Number(expectedOffer || writeError));
        if (useConst || paired) {
          assert.deepEqual(fixture.attempts.get(oldOffer), originalAttempts.get(oldOffer));
          assert.deepEqual(fixture.attempts, beforeRestart.attempts);
          assert.deepEqual(fixture.writes, expectedOffer && !secondFailure ? [1] : []);
        }
        if (acceptanceName && !writeError && !revoked) {
          const claim = fixture.claims.get("1");
          assert.equal(claim?.retryCount, expectedOffer ? 1 : undefined);
          assert.equal(claim?.pendingWorkerAttempt, variant === "issue" ? oldOffer : undefined);
          assert.deepEqual(claim?.recoveredWorkerAttempts, expectedOffer ? [oldOffer] : undefined);
          assert.deepEqual(fixture.attempts, beforeRestart.attempts);
          assert.deepEqual(fixture.accepted, beforeRestart.accepted);
          assert.deepEqual(restored.starts, []);
          assert.deepEqual(fixture.tested, beforeRestart.tested);
          assert.deepEqual(fixture.writes, beforeRestart.writes);
        }
      } finally { restartPolling.abort(); await restored.close(); }
    });
  }
});

async function failedPool(started: boolean, oversized = false) {
  const { attempts, work } = await queueFixture([1]);
  const task = work(1, revision);
  const device = queueDevice("a");
  const reopen = () => createCodeWorkerPool(memory(attempts), new Set([device.id]));
  const pool = reopen();
  try {
    const signal = AbortSignal.timeout(workerTimeout);
    const poll = pool.poll(device, signal);
    const job = pool.execute(task, signal, workerTimeout, () => {}, async () => {});
    const offer = await nextOffer(poll);
    assert.equal(await acceptOffer(pool, device, offer), 200);
    if (started) startOffer(pool, device, offer);
    // 使用协议解析后的字段顺序，确保普通失败与精简失败确实命中同一回执摘要。
    const fields = { id: offer.id, digest: offer.digest, phase: "failed", at: 3 };
    const plain = readCodeReceipt(fields);
    const large = readCodeReceipt({ ...fields, failureReason: "receipt-too-large" });
    assert.ok(plain?.phase === "failed" && large?.phase === "failed");
    const receipt = oversized ? large : plain;
    assert.equal(pool.receipt(device, receipt), 200);
    assert.deepEqual(await job, receipt);
    return { attempts, task, device, reopen, receipt, conflict: oversized ? plain : large, first: pool.failedAttempt(task) };
  } finally { pool.close(); }
}

test("[AC-1] [Issue #412] 主机只按失败前的已确认状态记录开工依据，重启后保留原执行提交", async () => {
  for (const started of [false, true]) {
    const { attempts, task, reopen, first, receipt } = await failedPool(started);
    const failureFrom = started ? "started" : "accepted";
    const stored = attempts.get(receipt.id);
    assert.ok(stored?.receipt);
    assert.equal(stored.receipt.failureFrom, failureFrom);
    assert.deepEqual(first, { id: receipt.id, revision: task.revision, failureFrom });
    const pool = reopen();
    try {
      assert.deepEqual(pool.failedAttempt(task), first);
      const { plan } = task;
      for (const change of [{ repo: "other/repo" }, { issue: 2 }, { issueRevision: "d".repeat(64) },
        { plan: { ...plan, flowId: id(8) } }, { plan: { ...plan, version: plan.version + 1 } },
        { plan: { ...plan, flowDigest: "e".repeat(64) } }, { plan: { ...plan, batchDigest: "f".repeat(64) } }]) {
        assert.equal(pool.failedAttempt({ ...task, ...change }), undefined);
      }
      assert.equal(attempts.size, 1);
    } finally { pool.close(); }
    const newer = id(9);
    attempts.set(newer, { ...stored, id: newer, state: "cancelled" });
    const cancelled = reopen();
    try { assert.deepEqual(cancelled.failedAttempt(task), first); }
    finally { cancelled.close(); }
    attempts.set(newer, { ...stored, id: newer, state: "interrupted" });
    const superseded = reopen();
    try { assert.equal(superseded.failedAttempt(task), undefined); }
    finally { superseded.close(); }
  }
});

test("[AC-1] [Issue #412] 旧记录即使有线程也不推断已开工，重放不补写", async () => {
  const { attempts, task, device, reopen, receipt } = await failedPool(true);
  const row = attempts.get(receipt.id);
  assert.ok(row?.receipt?.thread);
  delete row.receipt.failureFrom;
  const prior = structuredClone(attempts);
  const pool = reopen();
  try {
    assert.deepEqual(pool.failedAttempt(task), { id: row.id, revision: task.revision });
    assert.equal(pool.receipt(device, receipt), 200);
    assert.deepEqual(attempts, prior);
  } finally { pool.close(); }
});

test("[AC-1] [Issue #412] 普通失败与超限失败双向冲突均拒收，原样重放不改首次记录", async () => {
  for (const oversized of [false, true]) {
    const { attempts, task, device, reopen, receipt, conflict, first } = await failedPool(true, oversized);
    const prior = structuredClone(attempts);
    const pool = reopen();
    try {
      assert.equal(pool.receipt(device, conflict), 409);
      assert.equal(pool.receipt(device, receipt), 200);
      assert.equal(pool.receipt(device, conflict), 409);
      assert.deepEqual(pool.failedAttempt(task), first);
      assert.equal(attempts.size, 1);
      assert.deepEqual(attempts, prior);
    } finally { pool.close(); }
  }
});
