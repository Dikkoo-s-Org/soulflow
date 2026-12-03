import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { openActivityStore, type BusinessEvent } from "../src/audit/activity-store.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../src/execution/code-worker-pool.mts";
import { compactCodeFailure, contentDigest, readCodeReceipt, type CodeWork } from "../src/execution/code-worker-protocol.mts";
import { codeEditFileBytes, codeEditFileHardLimit } from "../src/config/runtime.mts";
import { IssueDeliveryFailed, type PrepareIssue } from "../src/delivery/execution-contracts.mts";
import { createIssueDeveloper } from "../src/execution/issue-delivery.mts";
import { applyCheckedCodeChanges, maxCodeProposalBytes, PatchRejection, prepareCodeProposal, readEditableFiles } from "../src/execution/local-code-changes.mts";
import { describePatchDiagnostics, patchFailureDiagnostic, readPatchDiagnostics, type PatchDiagnostic } from "../src/execution/patch-diagnostics.mts";
import { createIssueDispatch, type Claim } from "../src/workbench/issue-dispatch.mts";

const path = "src/example.mts";
const sources = new Map([[path, { content: "original\nrepeat\nrepeat\n", mode: 0o644 }]]);
const reply = (edit: object) => JSON.stringify({ report: "fixture", edits: [edit] });
const valid = { path, before: "original", after: "updated" };

test("#137 用实际补丁区分首次与自动修正拒因，且不携带源码或凭据", async t => {
  const target = await mkdtemp(join(tmpdir(), "souflow-diagnostics-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  for (const [output, code] of [["{ invalid", "json"],
    [reply({ ...valid, before: "missing" }), "anchor-missing"],
    [reply({ ...valid, path: "src/not-approved.mts" }), "unauthorized-file"],
    [reply({ ...valid, after: "x".repeat(70_000) }), "file-size"],
    ["x".repeat(maxCodeProposalBytes + 1), "output-too-large"]] as const) {
    const diagnostics: PatchDiagnostic[] = [];
    let attempt: 1 | 2 = 1;
    try {
      await prepareCodeProposal(target, sources, async issue => {
        attempt = issue ? 2 : 1;
        return issue ? reply({ ...valid, before: "repeat" }) : output;
      }, issue => diagnostics.push({ ...issue, attempt: 1 }));
      assert.fail("应拒绝无效补丁");
    } catch (error) { diagnostics.push(patchFailureDiagnostic(error, attempt, false)); }
    assert.equal(diagnostics[0]?.code, code);
    const scope = code === "unauthorized-file";
    assert.deepEqual(diagnostics.map(item => item.attempt), scope ? [1] : [1, 2]);
    if (!scope) assert.deepEqual(diagnostics[1], { code: "anchor-ambiguous", edit: 1, attempt: 2 });
    assert.deepEqual(readPatchDiagnostics(diagnostics), diagnostics);
    assert.doesNotMatch(JSON.stringify(diagnostics), /original|repeat|not-approved/);
  }
  const secret = "Authorization: Bearer ghp_12345678901234567890 original source";
  assert.deepEqual(patchFailureDiagnostic(Error(secret), 1, false), { code: "prepare-failed", attempt: 1 });
  assert.deepEqual(patchFailureDiagnostic(Error(secret), 1, true), { code: "apply-failed", attempt: 1 });
  const checked = await prepareCodeProposal(target, sources, async () => reply(valid));
  const workspace = join(target, "source");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, path), secret);
  try {
    await applyCheckedCodeChanges(target, workspace, sources, checked);
    assert.fail("工作区变化必须停止应用");
  } catch (error) {
    assert.deepEqual(patchFailureDiagnostic(error, 1, true), { code: "workspace-changed", attempt: 1 });
  }
  await writeFile(join(workspace, path), sources.get(path)?.content ?? "");
  await mkdir(join(target, "changes.patch"));
  await assert.rejects(applyCheckedCodeChanges(target, workspace, sources, checked), (error: unknown) => {
    assert.deepEqual(patchFailureDiagnostic(error, 1, true), { code: "apply-failed", attempt: 1 });
    return true;
  });
});

test("#137 协议拒绝自由文本、额外字段和越界序号，兼容没有诊断的历史回执", () => {
  const fields = { id: randomUUID(), digest: contentDigest("work"), at: 1, phase: "failed", failureStage: "patch" };
  const diagnostic = { code: "anchor-missing", edit: 2, attempt: 1 };
  assert.ok(readCodeReceipt(fields));
  assert.ok(readCodeReceipt({ ...fields, patchDiagnostics: [diagnostic] }));
  for (const patchDiagnostics of [[], [diagnostic, diagnostic], [{ ...diagnostic, attempt: 3 }],
    [{ ...diagnostic, edit: -1 }], [{ ...diagnostic, edit: 1.5 }], [{ ...diagnostic, edit: maxCodeProposalBytes + 1 }],
    [{ ...diagnostic, code: "Authorization: Bearer secret" }], [{ ...diagnostic, message: "source text" }],
    [{ ...diagnostic, path: "src/example.mts" }], [diagnostic, { ...diagnostic, attempt: 2 }, { ...diagnostic, attempt: 3 }]]) {
    assert.equal(readCodeReceipt({ ...fields, patchDiagnostics }), undefined);
  }
  assert.equal(readCodeReceipt({ ...fields, failureStage: undefined, patchDiagnostics: [diagnostic] }), undefined);
  assert.equal(readCodeReceipt({ ...fields, phase: "accepted", patchDiagnostics: [diagnostic] }), undefined);
  const tested = readCodeReceipt({ ...fields, phase: "tested", output: "source output", patch: contentDigest("patch"), patchDiagnostics: [diagnostic] });
  assert.ok(tested);
  const compact = compactCodeFailure(tested);
  assert.deepEqual(compact, { id: fields.id, digest: fields.digest, phase: "failed", at: fields.at, failureReason: "receipt-too-large" });
  assert.deepEqual(readCodeReceipt(compact), compact);
  assert.equal(readCodeReceipt({ ...compact, failureStage: "patch" }), undefined);
  assert.equal(readCodeReceipt({ ...compact, patchDiagnostics: [diagnostic] }), undefined);
  assert.equal(readCodeReceipt({ ...compact, failureReason: "free-form" }), undefined);
  const rejectedPatch = readCodeReceipt({ ...fields, patchDiagnostics: [diagnostic] });
  assert.ok(rejectedPatch);
  assert.deepEqual(compactCodeFailure(rejectedPatch), rejectedPatch);
  assert.match(describePatchDiagnostics([diagnostic as PatchDiagnostic]), /首次补丁.*anchor-missing.*第 2 项替换/);
});

test("#137 设备拒因经真实 SQLite 恢复后仍可查，同一开工和失败回执只记录一次", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "audit.sqlite");
  const device = { id: randomUUID(), name: "验证 Mac", instance: randomUUID(), repo: "owner/repo", slots: 1, ready: true };
  const digest = contentDigest("work");
  const work: CodeWork = { repo: device.repo, issue: 137, revision: "a".repeat(40), issueRevision: digest, upstream: [],
    plan: { flowId: randomUUID(), version: 1, flowDigest: digest, batchDigest: digest },
    files: [{ path, sha256: contentDigest(sources.get(path)?.content ?? "") }], instructions: "验证原工单", context: "{}" };
  const diagnostics: PatchDiagnostic[] = [{ code: "anchor-missing", edit: 2, attempt: 1 },
    { code: "anchor-ambiguous", edit: 1, attempt: 2 }];
  const signal = new AbortController().signal;
  const store = openActivityStore(file);
  const pool = createCodeWorkerPool(store.checkpoint<WorkerAttempt>("workers"), new Set([device.id]));
  let starts = 0;
  const waiting = pool.poll(device, signal);
  const execution = pool.execute(work, signal, 2000, () => { starts++; }, async () => {});
  const delivery = await waiting;
  assert.ok(delivery.status === 200 && delivery.offer);
  const base = { id: delivery.offer.id, digest: delivery.offer.digest };
  assert.equal(pool.receipt(device, { ...base, phase: "accepted", at: 1 }), 200);
  const started = { ...base, phase: "started", at: 2, thread: "fixture-thread" } as const;
  assert.equal(pool.receipt(device, started), 200);
  assert.equal(pool.receipt(device, started), 200);
  assert.equal(starts, 1);
  const failed = readCodeReceipt({ ...base, phase: "failed", at: 3, failureStage: "patch", patchDiagnostics: diagnostics });
  assert.ok(failed);
  assert.equal(pool.receipt(device, failed), 200);
  assert.equal(pool.receipt(device, failed), 200);
  assert.equal((await execution).phase, "failed");
  assert.deepEqual(pool.failedAttempt(work)?.patchDiagnostics, diagnostics);
  store.checkpoint<Claim>("claims").save("137", { number: 137, title: "设备失败", state: "OPEN",
    url: "https://github.com/owner/repo/issues/137", assignees: ["member"], pulls: [], syncedAt: 1,
    requestId: randomUUID(), claimedBy: "implementer", account: "member", phase: "deliveryFailed",
    failure: { stage: "device", reason: "device-failed", workerStage: "patch", patchDiagnostics: diagnostics } });
  pool.close();
  store.close();

  const restoredStore = openActivityStore(file);
  const restored = createCodeWorkerPool(restoredStore.checkpoint<WorkerAttempt>("workers"), new Set([device.id]));
  t.after(() => { restored.close(); restoredStore.close(); });
  assert.deepEqual(restored.failedAttempt(work)?.patchDiagnostics, diagnostics);
  assert.equal(restored.receipt(device, failed), 200);
  const attempt = restored.snapshot().attempts[0];
  assert.equal(attempt?.id, base.id);
  assert.match(attempt?.patchDiagnosticSummary ?? "", /首次补丁.*第 2 项替换.*自动修正补丁.*第 1 项替换/);
  const audit = restoredStore.report(1).recent.filter(event => event.kind === "remote.code");
  assert.deepEqual(audit.map(event => (event.details as { action: string }).action).sort(), ["accepted", "failed", "offered", "started"]);
  const failure = audit.find(event => (event.details as { action: string }).action === "failed");
  assert.ok(failure);
  assert.deepEqual((failure.details as { patchDiagnostics: unknown }).patchDiagnostics, diagnostics);
  assert.doesNotMatch(JSON.stringify(audit), /original|repeat|Bearer|ghp_/);
  const dispatch = createIssueDispatch({ repo: device.repo, account: async () => "member", candidates: async () => [],
    read: async () => assert.fail("仅回读本地状态"), assign: async () => assert.fail("不重新派发") },
    restoredStore.checkpoint<Claim>("claims"), async () => assert.fail("不得自动开工"), () => true, 1);
  const item = dispatch.snapshot(true).items[0];
  assert.ok(item && "failureEvidence" in item);
  assert.match((item.failureEvidence as { summary: string }).summary, /首次补丁.*anchor-missing.*自动修正补丁.*anchor-ambiguous/);
  await dispatch.close();
});

test("#137 开工业务回调短时失败后可补齐，成功通知和审计各保留一次", async t => {
  const rows = new Map<string, WorkerAttempt>();
  const audit: BusinessEvent[] = [];
  const device = { id: randomUUID(), name: "回执验证 Mac", instance: randomUUID(), repo: "owner/repo", slots: 1, ready: true };
  const digest = contentDigest("work");
  const work: CodeWork = { repo: device.repo, issue: 137, revision: "a".repeat(40), issueRevision: digest, upstream: [],
    plan: { flowId: randomUUID(), version: 1, flowDigest: digest, batchDigest: digest },
    files: [{ path, sha256: digest }], instructions: "验证重放", context: "{}" };
  const pool = createCodeWorkerPool({ load: () => [...rows.values()], save(id, row, event) {
    rows.set(id, row);
    if (event) audit.push(event);
    return true;
  } }, new Set([device.id]));
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiting = pool.poll(device, signal);
  let calls = 0;
  let starts = 0;
  const execution = pool.execute(work, signal, 2000, () => {
    if (++calls === 1) throw Error("模拟业务状态保存失败");
    starts++;
  }, async () => {});
  const delivery = await waiting;
  assert.ok(delivery.status === 200 && delivery.offer);
  const base = { id: delivery.offer.id, digest: delivery.offer.digest };
  assert.equal(pool.receipt(device, { ...base, phase: "accepted", at: 1 }), 200);
  const started = { ...base, phase: "started", at: 2, thread: "fixture-thread" } as const;
  assert.throws(() => pool.receipt(device, started), /模拟业务状态保存失败/);
  assert.equal(pool.receipt(device, started), 200);
  assert.equal(pool.receipt(device, started), 200);
  assert.equal(starts, 1);
  assert.equal(calls, 2);
  assert.equal(audit.filter(event => (event.details as { action: string }).action === "started").length, 1);
  assert.equal(pool.receipt(device, { ...base, phase: "failed", at: 3, failureStage: "patch" }), 200);
  await execution;
});

test("回执超限保留明确原因，恢复后仍没有补丁失败阶段", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-oversize-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "audit.sqlite");
  const device = { id: randomUUID(), name: "验证设备", instance: randomUUID(), repo: "owner/repo", slots: 1, ready: true };
  const digest = contentDigest("work");
  const work: CodeWork = { repo: device.repo, issue: 214, revision: "a".repeat(40), issueRevision: digest, upstream: [],
    plan: { flowId: randomUUID(), version: 1, flowDigest: digest, batchDigest: digest },
    files: [{ path, sha256: digest }], instructions: "验证结果回传", context: "{}" };
  const signal = new AbortController().signal;
  const store = openActivityStore(file);
  const pool = createCodeWorkerPool(store.checkpoint<WorkerAttempt>("workers"), new Set([device.id]));
  try {
    const poll = pool.poll(device, signal);
    const execution = pool.execute(work, signal, 2000, () => {}, async () => {});
    const assigned = await poll;
    assert.ok(assigned.status === 200 && assigned.offer);
    const base = { id: assigned.offer.id, digest: assigned.offer.digest };
    assert.equal(pool.receipt(device, { ...base, phase: "accepted", at: 1 }), 200);
    const failure = compactCodeFailure({ ...base, phase: "tested", at: 2, patch: digest, output: "通过" });
    assert.equal(pool.receipt(device, failure), 200);
    assert.deepEqual(await execution, failure);
  } finally {
    pool.close();
    store.close();
  }
  const restoredStore = openActivityStore(file);
  const restored = createCodeWorkerPool(restoredStore.checkpoint<WorkerAttempt>("workers"), new Set([device.id]));
  try {
    const attempt = restored.snapshot().attempts[0];
    assert.ok(attempt);
    assert.deepEqual(restored.failedAttempt(work), { id: attempt.id, failureReason: "receipt-too-large" });
    // 旧主机只识别同一个精简回执中的标识和终态。
    assert.equal(restored.receipt(device, { id: attempt.id, digest: attempt.digest, at: 2, phase: "failed" }), 200);
    const failure = restoredStore.report(1).recent.find(event =>
      event.kind === "remote.code" && (event.details as { action?: string })?.action === "failed");
    assert.match(JSON.stringify(failure?.details), /receipt-too-large/);
    assert.doesNotMatch(JSON.stringify(failure?.details), /failureStage/);
  } finally {
    restored.close();
    restoredStore.close();
  }
});

const fixtureRepo = "owner/repo";
const fixtureText = "中文🙂 fixture-private-text fixture-token-marker\nfirst\nsecond\n";
const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;
const proposal = (...edits: typeof valid[]) => JSON.stringify({ report: "fixture-private-text", edits });

async function diagnosticDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "souflow-capacity-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function configureFileLimit(t: TestContext) {
  const prior = process.env.SOULFLOW_CODE_EDIT_FILE_MAX_BYTES;
  t.after(() => {
    if (prior === undefined) delete process.env.SOULFLOW_CODE_EDIT_FILE_MAX_BYTES;
    else process.env.SOULFLOW_CODE_EDIT_FILE_MAX_BYTES = prior;
  });
  return (limit: number) => {
    process.env.SOULFLOW_CODE_EDIT_FILE_MAX_BYTES = String(limit);
    assert.equal(codeEditFileBytes(), limit);
  };
}

async function writeFixture(workspace: string) {
  const file = join(workspace, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, fixtureText);
  return file;
}

function capacityFixture(limit: number) {
  const exact = { path, before: "first", after: `first${"x".repeat(limit - utf8Bytes(fixtureText))}` };
  const oneMore = { path, before: "second", after: "second!" };
  const twoMore = { ...exact, after: `${exact.after}!!` };
  const atLimit = fixtureText.replace(exact.before, exact.after);
  return { exact, atLimit, oneMore, twoMore, diagnostics: [
    { code: "file-size", edit: 2, bytes: utf8Bytes(atLimit.replace(oneMore.before, oneMore.after)), limitBytes: limit, attempt: 1 },
    { code: "file-size", edit: 1, bytes: utf8Bytes(fixtureText.replace(twoMore.before, twoMore.after)), limitBytes: limit, attempt: 2 },
  ] satisfies PatchDiagnostic[] };
}

async function rejectedIssue(target: string, editable: Parameters<typeof prepareCodeProposal>[1], output: string) {
  return prepareCodeProposal(target, editable, async () => output).then(() => assert.fail("应拒绝提案"), (error: unknown) => {
    assert.ok(error instanceof PatchRejection);
    return error.issue;
  });
}

function fixtureTracker(onCheckout?: (workspace: string) => void) {
  const issue = (number: number) => ({ number, title: `容量校验 ${number}`, state: "OPEN" as const,
    url: `https://github.com/${fixtureRepo}/issues/${number}`, assignees: ["member"], pulls: [], body: "验证编辑容量" });
  const publisher = {
    async checkout(workspace: string) {
      const author = "Fixture";
      const email = "fixture@example.invalid";
      await writeFixture(workspace);
      const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
      git("init", "-q");
      git("add", "--", path);
      git("-c", `user.name=${author}`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
      onCheckout?.(workspace);
      return { base: "main", author, email };
    },
    publish: async () => assert.fail("补丁被拒绝时不得发布"),
    find: async () => undefined,
  };
  return { repo: fixtureRepo, account: async () => "member", candidates: async () => [], read: async (number: number) => issue(number),
    assign: async () => assert.fail("测试从已认领工单开始"), ...publisher, delivery: publisher };
}

function fixtureDeveloper(root: string, generate: () => string, workers?: ReturnType<typeof createCodeWorkerPool>) {
  const monitor = { begin: () => ({ finish() {} }) } as unknown as Parameters<typeof createIssueDeveloper>[0];
  type StartTask = NonNullable<Parameters<typeof createIssueDeveloper>[1]["startTask"]>;
  const startTask: StartTask = options => {
    options.onStarting?.();
    const output = generate();
    return { finished: Promise.resolve("completed"), output: () => output, close() {} } as unknown as ReturnType<StartTask>;
  };
  return createIssueDeveloper(monitor, { root, image: "fixture", timeoutMs: 5000, startTask, ...(workers ? { workers } : {}) });
}

const fixtureSpec = { instructions: "验证编辑容量", files: [path], dependsOn: [] };
function fixtureClaim(number: number, phase: Claim["phase"]): Claim {
  return { number, title: `容量校验 ${number}`, state: "OPEN", url: `https://github.com/${fixtureRepo}/issues/${number}`,
    assignees: ["member"], pulls: [], syncedAt: 1, requestId: randomUUID(), claimedBy: "implementer", account: "member", phase };
}

type ActivityStore = ReturnType<typeof openActivityStore>;
async function dispatchFixtureIssue(store: ActivityStore, number: number, prepare: PrepareIssue) {
  const checkpoint = store.checkpoint<Claim>("claims");
  assert.ok(checkpoint.save(String(number), { ...fixtureClaim(number, "waiting"), delivery: fixtureSpec }));
  let finish: (claim: Claim) => void = () => {};
  const terminal = new Promise<Claim>(resolve => { finish = resolve; });
  const dispatch = createIssueDispatch(fixtureTracker(), {
    load: validate => checkpoint.load(validate),
    save(id, claim, event) {
      const saved = checkpoint.save(id, claim, event);
      if (saved && claim.number === number && (claim.phase === "deliveryFailed" || claim.phase === "uncertain")) finish(claim);
      return saved;
    },
  }, async () => assert.fail("应从交付入口执行"), () => true, 1, new Map(), {
    specs: new Map([[number, fixtureSpec]]), pollMs: 60_000, prepare,
  });
  try {
    await dispatch.refresh();
    return await terminal;
  } finally { await dispatch.close(); }
}

async function readFixtureSummaries(store: ActivityStore) {
  const dispatch = createIssueDispatch(fixtureTracker(), store.checkpoint<Claim>("claims"),
    async () => assert.fail("仅回读工单"), () => true, 1);
  try {
    return new Map(dispatch.snapshot(true).items.map(item => {
      const evidence = "failureEvidence" in item ? item.failureEvidence : undefined;
      const summary = evidence && typeof evidence === "object" && "summary" in evidence && typeof evidence.summary === "string"
        ? evidence.summary : undefined;
      return [item.number, summary];
    }));
  } finally { await dispatch.close(); }
}

test("AC-1 顺序替换按完整 UTF-8 文件校验，恰好到限通过，切换配置后多一字节仍准确拒绝", async t => {
  const target = await diagnosticDirectory(t);
  const workspace = join(target, "source");
  const file = await writeFixture(workspace);
  const editable = await readEditableFiles(workspace, [path]);
  const setLimit = configureFileLimit(t);
  for (const limit of [64 * 1024, 96 * 1024]) {
    setLimit(limit);
    const { exact, atLimit, oneMore, diagnostics } = capacityFixture(limit);
    assert.equal(utf8Bytes(atLimit), limit);
    const checked = await prepareCodeProposal(target, editable, async () => proposal(exact));
    assert.equal(checked.proposed.get(path), atLimit);
    const issue = await rejectedIssue(target, editable, proposal(exact, oneMore));
    assert.deepEqual(issue, { code: "file-size", edit: 2, bytes: limit + 1, limitBytes: limit });
    assert.equal(describePatchDiagnostics([{ ...issue, attempt: 1 }]),
      `首次补丁 · file-size · 第 2 项替换 · 文件超过容量 · 实际 ${diagnostics[0]?.bytes} 字节 · 上限 ${limit} 字节`);
    assert.equal(await readFile(file, "utf8"), fixtureText);
  }
});

test("AC-2 零字节和多字节纯空白均记录文件为空，包括纯空白超过配置上限", async t => {
  const target = await diagnosticDirectory(t);
  const workspace = join(target, "source");
  await writeFixture(workspace);
  const limit = 64 * 1024;
  configureFileLimit(t)(limit);
  const editable = await readEditableFiles(workspace, [path]);
  const extendedWhitespace = "\u3000".repeat(Math.floor(limit / 3) + 1);
  assert.ok(utf8Bytes(extendedWhitespace) > limit);
  for (const after of ["", "\u3000\n", extendedWhitespace]) {
    const first = { path, before: "second", after: "second!" };
    const issue = await rejectedIssue(target, editable, proposal(first,
      { path, before: fixtureText.replace(first.before, first.after), after }));
    assert.deepEqual(issue, { code: "file-size", edit: 2, fileState: "empty" });
    assert.equal(describePatchDiagnostics([{ ...issue, attempt: 1 }]), "首次补丁 · 文件为空 · file-size · 第 2 项替换");
  }
});

test("AC-3 主机先拒绝第二项超限，再拒绝第一项为空，只生成两次且保留原工作区", async t => {
  const directory = await diagnosticDirectory(t);
  const limit = 64 * 1024;
  configureFileLimit(t)(limit);
  const { exact, oneMore, diagnostics } = capacityFixture(limit);
  const outputs = [proposal(exact, oneMore), proposal({ path, before: fixtureText, after: "" })];
  let workspace: string | undefined;
  const publisher = fixtureTracker(file => { workspace = file; });
  let generated = 0;
  const prepare = fixtureDeveloper(directory, () => outputs[generated++] ?? assert.fail("超出自动修正次数"));
  const repairs: unknown[] = [];
  const result = await prepare({ number: 301, spec: fixtureSpec, branch: "fixture", upstream: [], publisher,
    repairing: issue => repairs.push(issue) }, () => {}, new AbortController().signal).then(() => assert.fail("应拒绝空文件"), (error: unknown) => {
    assert.ok(error instanceof IssueDeliveryFailed);
    return error.failure;
  });
  const empty = { code: "file-size", edit: 1, fileState: "empty" } as const;
  assert.equal(generated, 2);
  assert.equal(result.reason, "size");
  assert.deepEqual(result.patchIssue, empty);
  assert.deepEqual(repairs, [{ code: "file-size", edit: 2, bytes: limit + 1, limitBytes: limit }]);
  assert.deepEqual(result.patchDiagnostics, [diagnostics[0], { ...empty, attempt: 2 }]);
  assert.match(describePatchDiagnostics(result.patchDiagnostics ?? []),
    new RegExp(`首次补丁.*第 2 项替换.*实际 ${limit + 1} 字节 · 上限 ${limit} 字节；自动修正补丁 · 文件为空 · file-size · 第 1 项替换`));
  assert.ok(workspace);
  assert.equal(await readFile(join(workspace, path), "utf8"), fixtureText);
});

test("AC-4 设备回执校验容量对、空标记、字段和轮次，提案保持原传输上限", async t => {
  const fields = { id: randomUUID(), digest: contentDigest("work"), at: 1, phase: "failed", failureStage: "patch" };
  const limitBytes = 8 * 1024 * 1024;
  assert.equal(codeEditFileHardLimit, limitBytes);
  const pair = { code: "file-size", attempt: 1, edit: 2, bytes: limitBytes + 1, limitBytes };
  const empty = { code: "file-size", attempt: 1, edit: 2, fileState: "empty" };
  for (const patchDiagnostics of [[pair], [{ ...pair, bytes: limitBytes + maxCodeProposalBytes }], [empty],
    [pair, { ...empty, attempt: 2 }], [{ code: "edit-count", attempt: 1, count: 0, bytes: maxCodeProposalBytes, edit: maxCodeProposalBytes }]]) {
    const receipt = readCodeReceipt({ ...fields, patchDiagnostics });
    assert.ok(receipt?.phase === "failed");
    assert.deepEqual(receipt.patchDiagnostics, patchDiagnostics);
  }
  for (const patchDiagnostics of [[{ ...pair, bytes: limitBytes + maxCodeProposalBytes + 1 }], [{ ...pair, bytes: limitBytes }],
    [{ ...pair, bytes: undefined }], [{ ...pair, limitBytes: 0 }], [{ ...pair, limitBytes: limitBytes + 1, bytes: limitBytes + 2 }],
    ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].flatMap(number => [[{ ...pair, bytes: number }], [{ ...pair, limitBytes: number }]]),
    [{ ...pair, code: "patch-size" }], [{ ...empty, code: "anchor-missing" }], [{ ...empty, fileState: "fixture-private-text" }],
    [{ ...empty, bytes: 0 }], [{ ...empty, limitBytes }], [{ ...pair, fileState: "empty" }],
    [{ ...pair, code: "fixture-token-marker" }], [{ ...pair, message: fixtureText }], [{ ...pair, path }],
    [{ ...pair, edit: maxCodeProposalBytes + 1 }], [{ ...pair, edit: 0 }], [{ ...pair, count: -1 }],
    [{ ...pair, count: maxCodeProposalBytes + 1 }], [{ ...pair, attempt: 2 }], [pair, pair], [pair, { ...empty, attempt: 2 }, empty]]) {
    assert.equal(readCodeReceipt({ ...fields, patchDiagnostics }), undefined);
  }
  const target = await diagnosticDirectory(t);
  const base = JSON.stringify({ report: "", edits: [valid] });
  const padded = (extra: number) => JSON.stringify({ report: "x".repeat(maxCodeProposalBytes - utf8Bytes(base) + extra), edits: [valid] });
  const output = padded(0);
  assert.equal(utf8Bytes(output), maxCodeProposalBytes);
  assert.ok(await prepareCodeProposal(target, sources, async () => output));
  assert.deepEqual(await rejectedIssue(target, sources, padded(1)), { code: "output-too-large" });
  const tested = { id: fields.id, digest: fields.digest, at: fields.at, phase: "tested", patch: contentDigest("patch") };
  assert.ok(readCodeReceipt({ ...tested, output }));
  assert.equal(readCodeReceipt({ ...tested, output: padded(1) }), undefined);
});

test("AC-5 旧回执保持原约束，旧主机工单回读原序号，新旧并存时优先显示新诊断", async t => {
  const fields = { id: randomUUID(), digest: contentDigest("work"), at: 1, phase: "failed", failureStage: "patch" };
  const old = { code: "file-size", attempt: 1, edit: 2 };
  assert.deepEqual(readCodeReceipt(fields), fields);
  for (const diagnostic of [old, { code: "anchor-missing", attempt: 1, edit: 1 }, { ...old, bytes: maxCodeProposalBytes }]) {
    assert.deepEqual(readCodeReceipt({ ...fields, patchDiagnostics: [diagnostic] }), { ...fields, patchDiagnostics: [diagnostic] });
  }
  assert.equal(readCodeReceipt({ ...fields, patchDiagnostics: [{ ...old, bytes: maxCodeProposalBytes + 1 }] }), undefined);
  const directory = await diagnosticDirectory(t);
  const file = join(directory, "audit.sqlite");
  const store = openActivityStore(file);
  const failure = { stage: "patch", reason: "size", patchIssue: { code: "file-size", edit: 7 } } as const;
  const patchDiagnostics: PatchDiagnostic[] = [{ code: "file-size", attempt: 1, edit: 2, bytes: 66, limitBytes: 65 },
    { code: "file-size", attempt: 2, edit: 1, fileState: "empty" }];
  try {
    const checkpoint = store.checkpoint<Claim>("claims");
    assert.ok(checkpoint.save("302", { ...fixtureClaim(302, "deliveryFailed"), failure }));
    assert.ok(checkpoint.save("303", { ...fixtureClaim(303, "deliveryFailed"), failure: { ...failure, patchDiagnostics } }));
    assert.ok(checkpoint.save("304", { ...fixtureClaim(304, "deliveryFailed"), failure: { ...failure, patchDiagnostics: [{ ...old, code: "file-size", attempt: 1 }] } }));
  } finally { store.close(); }
  const restored = openActivityStore(file);
  try {
    const summaries = await readFixtureSummaries(restored);
    assert.equal(summaries.get(302), "文件为空或超过容量 · file-size · 第 7 项替换");
    assert.equal(summaries.get(303), describePatchDiagnostics(patchDiagnostics));
    assert.equal(summaries.get(304), "首次补丁 · 文件为空或超过容量 · file-size · 第 2 项替换");
  } finally { restored.close(); }
});

test("AC-6 主机与设备协议模拟各保存真实两轮超限，重开 SQLite 后按原工单、尝试及审计核对", { timeout: 20_000 }, async t => {
  const directory = await diagnosticDirectory(t);
  const file = join(directory, "audit.sqlite");
  const setLimit = configureFileLimit(t);
  const hostLimit = 64 * 1024;
  const deviceLimit = 96 * 1024;
  const host = capacityFixture(hostLimit);
  const deviceFixture = capacityFixture(deviceLimit);
  const hostIssue = 305;
  const deviceIssue = 306;
  const device = { id: randomUUID(), name: "协议模拟设备", instance: randomUUID(), repo: fixtureRepo, slots: 1, ready: true };
  const digest = contentDigest("work");
  const proof = { repo: fixtureRepo, issue: deviceIssue, issueRevision: digest,
    plan: { flowId: randomUUID(), version: 1, flowDigest: digest, batchDigest: digest } };
  const store = openActivityStore(file);
  const pool = createCodeWorkerPool(store.checkpoint<WorkerAttempt>("workers"), new Set([device.id]));
  let remoteRun: Promise<Claim> | undefined;
  let attemptId: string | undefined;
  const controller = new AbortController();
  try {
    setLimit(hostLimit);
    const outputs = [proposal(host.exact, host.oneMore), proposal(host.twoMore)];
    let generated = 0;
    const local = fixtureDeveloper(join(directory, "host"), () => outputs[generated++] ?? assert.fail("主机生成次数超出两轮"));
    const hostClaim = await dispatchFixtureIssue(store, hostIssue, local);
    assert.equal(generated, 2);
    assert.equal(hostClaim.phase, "deliveryFailed");
    assert.deepEqual(hostClaim.failure?.patchDiagnostics, host.diagnostics);

    const polling = pool.poll(device, controller.signal);
    const remote = fixtureDeveloper(join(directory, "coordinator"), () => assert.fail("设备拒因不得触发主机生成"), pool);
    remoteRun = dispatchFixtureIssue(store, deviceIssue, (input, ...callbacks) => remote({ ...input, workerProof: proof,
      revalidateWorker: async () => {} }, ...callbacks));
    const delivery = await Promise.race([polling, remoteRun.then(() => assert.fail("工单在派发前终止"))]);
    assert.ok(delivery.status === 200 && delivery.offer);
    const offer = delivery.offer;
    attemptId = offer.id;
    const base = { id: offer.id, digest: offer.digest };
    assert.equal(offer.work.issue, deviceIssue);
    assert.equal(pool.receipt(device, { ...base, phase: "accepted", at: 1 }), 200);
    assert.equal(pool.receipt(device, { ...base, phase: "started", at: 2, thread: "capacity-test" }), 200);

    setLimit(deviceLimit);
    const workspace = join(directory, "device", "source");
    const source = await writeFixture(workspace);
    const editable = await readEditableFiles(workspace, offer.work.files.map(file => file.path));
    assert.equal(offer.work.files[0]?.sha256, contentDigest(await readFile(source, "utf8")));
    const patchDiagnostics: PatchDiagnostic[] = [];
    let deviceGenerated = 0;
    await assert.rejects(prepareCodeProposal(dirname(workspace), editable, async prior => {
      deviceGenerated++;
      return prior ? proposal(deviceFixture.twoMore) : proposal(deviceFixture.exact, deviceFixture.oneMore);
    }, issue => patchDiagnostics.push({ ...issue, attempt: 1 })), (error: unknown) => {
      assert.ok(error instanceof PatchRejection);
      patchDiagnostics.push(patchFailureDiagnostic(error, 2, false));
      return true;
    });
    assert.equal(deviceGenerated, 2);
    assert.equal(await readFile(source, "utf8"), fixtureText);
    assert.deepEqual(patchDiagnostics, deviceFixture.diagnostics);
    const receipt = readCodeReceipt({ ...base, phase: "failed", at: 3, failureStage: "patch", patchDiagnostics });
    assert.ok(receipt?.phase === "failed");
    assert.equal(pool.receipt(device, receipt), 200);
    const remoteClaim = await remoteRun;
    assert.equal(remoteClaim.phase, "deliveryFailed");
    assert.deepEqual(remoteClaim.failure?.patchDiagnostics, deviceFixture.diagnostics);
  } finally {
    controller.abort();
    pool.close();
    await remoteRun?.catch(() => undefined);
    store.close();
  }

  setLimit(128 * 1024);
  const restored = openActivityStore(file);
  const restoredPool = createCodeWorkerPool(restored.checkpoint<WorkerAttempt>("workers"), new Set([device.id]));
  try {
    assert.ok(attemptId);
    const summaries = await readFixtureSummaries(restored);
    const expectedSummary = (limit: number) =>
      `首次补丁 · file-size · 第 2 项替换 · 文件超过容量 · 实际 ${limit + 1} 字节 · 上限 ${limit} 字节；`
      + `自动修正补丁 · file-size · 第 1 项替换 · 文件超过容量 · 实际 ${limit + 2} 字节 · 上限 ${limit} 字节`;
    assert.equal(summaries.get(hostIssue), expectedSummary(hostLimit));
    assert.equal(summaries.get(deviceIssue), expectedSummary(deviceLimit));
    const attempt = restoredPool.snapshot().attempts.find(item => item.id === attemptId);
    assert.equal(attempt?.receipt?.patchDiagnostics?.length, 2);
    assert.deepEqual(attempt?.receipt?.patchDiagnostics, deviceFixture.diagnostics);
    assert.equal(attempt?.patchDiagnosticSummary, expectedSummary(deviceLimit));
    assert.deepEqual(restoredPool.failedAttempt(proof)?.patchDiagnostics, deviceFixture.diagnostics);
    const audit = restored.report(1).recent;
    for (const [number, expected] of [[hostIssue, host.diagnostics], [deviceIssue, deviceFixture.diagnostics]] as const) {
      const failure = audit.find(event => event.kind === "github.issue" && event.subject === `${fixtureRepo}#${number}`
        && (event.details as { action?: string })?.action === "failed");
      assert.deepEqual((failure?.details as { failure?: { patchDiagnostics?: unknown } })?.failure?.patchDiagnostics, expected);
    }
    const deviceAudit = audit.find(event => event.kind === "remote.code" && event.subject === attemptId
      && (event.details as { action?: string })?.action === "failed");
    assert.deepEqual((deviceAudit?.details as { patchDiagnostics?: unknown })?.patchDiagnostics, deviceFixture.diagnostics);
    assert.doesNotMatch(JSON.stringify([attempt?.receipt?.patchDiagnostics, [...summaries], audit.map(event => event.details)]),
      /fixture-private-text|fixture-token-marker|src\/example\.mts|中文/);
  } finally {
    restoredPool.close();
    restored.close();
  }
});
