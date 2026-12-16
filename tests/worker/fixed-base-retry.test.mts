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

function gitSample(t: TestContext, scenario: string, path: string) {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), "souflow-recovery-"));
  t.after(() => { process.chdir(cwd); rmSync(root, { recursive: true, force: true }); });
  process.chdir(root);
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  git("init", "-q");
  mkdirSync("src");
  const lines = Array.from({ length: 22 }, (_, index) => `// line ${index + 1}`);
  const both = scenario === "git-both";
  const repeated = "Promise.withResolvers();";
  if (both) lines.splice(1, 12, ...Array.from({ length: 4 }, (_, index) =>
    ["// open", index === 2 ? "// replace" : repeated, "// close"]).flat());
  const offset = scenario === "git-offset";
  if (offset) lines[5] = firstPromiseCall;
  const shifted = scenario === "git-separator";
  if (shifted) {
    lines[0] = "// first\u2028// continued";
    lines[3] = firstPromiseCall;
  }
  const before = lines.join("\n") + "\n";
  writeFileSync(path, before);
  git("add", path);
  const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  commit();
  const oldCall = shifted || offset;
  if (both) lines[8] = repeated;
  else lines[4] = oldCall ? "// safe edit" : firstPromiseCall;
  lines[16] = oldCall || both ? "// second edit" : secondPromiseCall;
  if (!oldCall && !both) {
    lines.splice(17, 1);
    lines.splice(5, 0, "// extra line");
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
  if (both) return { revision, before, after, patch, diagnostics: [`${path}:6:9 TS2550`] };
  const calls = oldCall ? [firstPromiseCall] : [firstPromiseCall, secondPromiseCall];
  return { revision, before, after, patch, diagnostics: calls.map((call, i) =>
    `${path}:${i ? 18 : offset ? 6 : 5}:${call.indexOf("withResolvers") + 1} TS2550`) };
}

async function originalFailure(scenario: string, t: TestContext) {
  const promise = promiseScenarios[scenario];
  const assertion = scenario.startsWith("assertion");
  const typeMismatch = ["typescript", "not-authorized", "old-error"].includes(scenario);
  const oldError = scenario === "old-error" || scenario === "assertion-old-error";
  const path = assertion ? "tests/queue.test.mts" : fileFor(1);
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
  const sample = scenario.startsWith("git-") ? gitSample(t, scenario, path) : undefined;
  const before = sample?.before ?? [...beforeLines, ""].join("\n");
  const fixture = await queueFixture([1], sample?.revision ?? base, new Map([[1, { path, text: before }]]));
  const original = fixture.claims.get("1");
  assert.ok(original?.approval && original.delivery);
  const device = queueDevice("a");
  const pool = createCodeWorkerPool(memory(fixture.attempts), new Set([device.id]));
  const work = fixture.work(1);
  const signal = AbortSignal.timeout(workerTimeout);
  try {
    const poll = pool.poll(device, signal);
    const job = pool.execute(work, signal, workerTimeout, () => {}, async () => {}, receipt =>
      verifyCandidatePatch(new Map([[path, { content: before, mode: 0o100644 }]]),
        receipt.candidateFiles ?? [], receipt.candidatePatch ?? ""));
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
    const candidateFiles = [{ path, before: contentDigest(before), after: contentDigest(after), mode: 0o100644 }];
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
        ...(scenario === "incomplete" ? { diagnosticsIncomplete: true } : {}) },
      candidateFiles, candidateDigest: contentDigest(JSON.stringify(candidateFiles)),
      ...(scenario === "missing-patch" ? {} : { candidatePatch, candidatePatchDigest: contentDigest(candidatePatch) }) });
    assert.ok(failure?.phase === "failed");
    assert.equal(pool.receipt(device, failure), 200);
    assert.deepEqual(await job, failure);
    assert.equal(pool.receipt(device, failure), 200);
    const row = fixture.attempts.get(offer.id);
    assert.ok(row?.receipt);
    if (scenario === "bad-digest" || scenario === "promise-digest") row.receipt.digest = "b".repeat(64);
    if (scenario === "conflicting-offer") fixture.attempts.set(id(4), { ...row, id: id(4), state: "cancelled" });
    const delivery = scenario === "upstream" ? { ...original.delivery, dependsOn: [2] } : original.delivery;
    const failed = { ...original, delivery, phase: "deliveryFailed" as const, sessionId, failure: workerDeliveryFailure(failure) };
    if (scenario === "conflicting-failure") failed.failure.candidatePatchDigest = "a".repeat(64);
    fixture.claims.set("1", { ...failed, deviceWait: { version: 1, binding: deviceWaitBinding(queueRepo, failed), offered: offer.id } });
    const issue = fixture.issues.get(1);
    assert.ok(issue);
    if (scenario === "wrong-owner") fixture.issues.set(1, { ...issue, assignees: ["another"] });
    return { fixture, oldOffer: offer.id, device, work, failed };
  } finally { pool.close(); }
}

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
    "explicit-override", "wrong-owner", "upstream", "write-error", "second-failure", "revoked", ...Object.keys(promiseScenarios)]) {
    const promise = promiseScenarios[scenario];
    const acceptanceName = promise ? `[AC-1] [Issue #531] ${promise.name}` : acceptanceNames[scenario];
    await t.test(acceptanceName ?? `[AC-2] [Issue #471] 原提交上的一次设备续派 ${scenario}`, async child => {
      const { fixture, oldOffer, device, work, failed } = await originalFailure(scenario, child);
      assert.ok(failed.approval);
      const explicit = { issue: 1, requestId: failed.requestId, version: failed.approval.version,
        issueRevision: failed.approval.issueRevision, revision: base, attemptId: id(3) };
      let authorized = !["not-authorized", "assertion-not-authorized", "promise-no-authorization"].includes(scenario);
      let pool: ReturnType<typeof createCodeWorkerPool>;
      const options = { delivery: {
        reviewScopeCurrent: () => true,
        failedWorkerAttempt: () => pool.failedAttempt(work),
        automaticWorkerRepair: { authorized: () => authorized, attemptsForIssue: () => pool.attemptsForIssue(queueRepo, 1) },
        ...(scenario === "explicit-override" ? { sourceRefresh: explicit, recoverDeviceTestAttempts: new Set([explicit.attemptId]) } : {}),
      }, async checkout(request: QueuePrepare) {
        assert.deepEqual(request.spec, failed.delivery);
        assert.deepEqual(request.previousFailure, failed.failure);
        assert.equal(request.requireDevice, true);
        assert.equal(request.sourceHandoff, undefined);
        if (scenario === "revoked") authorized = false;
        return work.revision;
      } };
      const open = () => {
        const session = fixture.open(options);
        pool = session.workers;
        return session;
      };
      const expectedOffer = ["typescript", "syntax", "typo", "assertion", "second-failure", "promise-calls", "git-multi"].includes(scenario);
      const originalAttempts = structuredClone(fixture.attempts);
      let interrupted: ReturnType<typeof fixture.claims.get>;
      const persist = fixture.claims.set.bind(fixture.claims);
      fixture.claims.set = (key, claim) => {
        if (claim.recoveryDispatchAttempt && scenario === "write-error") {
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
          if (scenario === "second-failure") {
            startOffer(session.workers, device, offer);
            assert.equal(session.workers.receipt(device, { id: offer.id, digest: offer.digest,
              at: 3, phase: "failed", failureStage: "tests" }), 200);
            await setImmediate();
          } else {
            const thread = startOffer(session.workers, device, offer);
            assert.equal(fixture.attempts.get(offer.id)?.state, "started");
            assert.equal(fixture.attempts.get(offer.id)?.receipt?.thread, thread);
            assert.deepEqual(session.starts, [thread]);
            const result = submitTestedOffer(session.workers, device, offer);
            assert.deepEqual(result.edits, [{ path: failed.delivery.files[0], before: "false", after: "true" }]);
            const tested = fixture.attempts.get(offer.id);
            assert.equal(tested?.state, "tested");
            assert.equal(tested?.receipt?.thread, thread);
            assert.equal(tested?.receipt?.patch, contentDigest(JSON.stringify(result)));
            assert.deepEqual(fixture.tested, [offer.id]);
            await session.waitForDelivery(1, AbortSignal.timeout(workerTimeout));
            assert.deepEqual(fixture.writes, [1]);
            assert.deepEqual(fixture.attempts.get(oldOffer), originalAttempts.get(oldOffer));
          }
        } else {
          assert.equal(deadline.aborted, false);
          polling.abort();
          assert.deepEqual(await poll, { status: 200, offer: null });
          assert.deepEqual(session.prepares, scenario === "write-error" || scenario === "revoked" ? [1] : []);
          assert.equal(fixture.claims.get("1")?.retryCount, undefined);
          if (acceptanceName) {
            assert.deepEqual(fixture.attempts, originalAttempts);
            assert.equal(fixture.claims.get("1")?.pendingWorkerAttempt, undefined);
            assert.equal(fixture.claims.get("1")?.recoveredWorkerAttempts, undefined);
            assert.deepEqual(fixture.accepted, []);
            assert.deepEqual(session.starts, []);
            assert.deepEqual(fixture.tested, []);
            assert.deepEqual(fixture.writes, []);
          }
        }
      } finally { polling.abort(); await session.close(); }
      if (scenario === "write-error") {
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
        assert.equal(fixture.attempts.size, originalAttempts.size + Number(expectedOffer || scenario === "write-error"));
        if (acceptanceName) {
          const claim = fixture.claims.get("1");
          assert.equal(claim?.retryCount, expectedOffer ? 1 : undefined);
          assert.equal(claim?.pendingWorkerAttempt, undefined);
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
