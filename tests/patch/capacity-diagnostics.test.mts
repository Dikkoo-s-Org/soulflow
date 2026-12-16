import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest, readCodeReceipt, } from "../../src/execution/code-worker/protocol.mts";
import { codeEditFileBytes, codeEditFileHardLimit } from "../../src/config/runtime.mts";
import { IssueDeliveryFailed, type PrepareIssue } from "../../src/delivery/execution-contracts.mts";
import { createIssueDeveloper } from "../../src/execution/issue/deliver.mts";
import { maxCodeProposalBytes, PatchRejection, prepareCodeProposal, readEditableFiles } from "../../src/execution/local-code-changes.mts";
import { describePatchDiagnostics, patchFailureDiagnostic, type PatchDiagnostic } from "../../src/execution/patch-diagnostics.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { path, sources, valid } from "./fixtures.mts";
import { readCandidateSnapshot, verifyCandidateSnapshot } from "../../src/execution/candidate/snapshot.mts";
import { readApprovedReviewFix, readReviewIntegrationRetry } from "../../src/workbench/issue/repair/approval.mts";

const fixtureRepo = "owner/repo";

const fixtureText = "中文🙂 fixture-private-text fixture-token-marker\nfirst\nsecond\n";

const utf8Bytes = (text: string) => new TextEncoder().encode(text).length;

const proposal = (...edits: typeof valid[]) => JSON.stringify({ report: "fixture-private-text", edits });

async function diagnosticDirectory(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "souflow-capacity-diagnostics-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("[AC-2] [Issue #517] 续修和集成重试按文件总数校验，保留授权路径限制", () => {
  const paths = Array.from({ length: 33 }, (_, index) => `tests/change-${index}.test.mts`);
  const head = "a".repeat(40);
  const retry = (testFiles: string[]) => readReviewIntegrationRetry(JSON.stringify({
    issue: 1, repairId: contentDigest("repair"), revision: head, note: "复核测试", testFiles,
  }));
  const fix = (files: string[], testFiles?: string[]) => readApprovedReviewFix(JSON.stringify({
    issue: 1, pull: 2, head, base: "main", files, instructions: "核对回归", testFiles,
  }));
  for (const count of [16, 17, 32]) {
    const tests = paths.slice(0, count);
    assert.deepEqual(retry(tests).testFiles, tests);
    assert.deepEqual(fix(tests).files, tests);
    assert.deepEqual(fix(["src/main.mts"], tests.slice(1)).testFiles, tests.slice(1));
  }
  assert.throws(() => retry(paths));
  assert.throws(() => retry(["src/main.mts"]));
  assert.throws(() => fix(paths));
  assert.throws(() => fix(["src/main.mts"], paths.slice(0, 32)));
  assert.throws(() => fix(paths.slice(0, 1), paths.slice(0, 2)));
});

test("[AC-2] [Issue #517] 32 文件候选按原授权恢复，拒绝缺少授权和第 33 个文件", async t => {
  const root = await diagnosticDirectory(t);
  const workspace = join(root, "issue-1-capacity", "source");
  await mkdir(join(workspace, "src"), { recursive: true });
  const paths = Array.from({ length: 33 }, (_, index) => `src/change-${index}.mts`);
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd: workspace, encoding: "utf8" }).trim();
  git("init", "-q");
  await Promise.all(paths.map(file => writeFile(join(workspace, file), "export const value = 0;\n")));
  git("add", "src");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "freeze");
  const head = git("rev-parse", "HEAD");
  const approved = paths.slice(0, 32);
  const signal = new AbortController().signal;
  const change = (file: string) => writeFile(join(workspace, file), "export const value = 1;\n");
  await Promise.all(approved.map(change));
  const snapshot = await readCandidateSnapshot(workspace, head, approved, signal);
  assert.equal(snapshot.files.length, 32);
  await verifyCandidateSnapshot(root, 1, snapshot, head, approved, signal);
  await assert.rejects(verifyCandidateSnapshot(root, 1, snapshot, head, approved.slice(1), signal), /绑定无效/);
  await change("src/change-32.mts");
  await assert.rejects(readCandidateSnapshot(workspace, head, paths, signal), /清单无效/);
});

test("[AC-2] [Issue #517] 32 文件归档在新检出中恢复续修并拒绝过期版本和审批不符", { timeout: 30_000 }, async t => {
  const { captureIssueCandidate, readIssueCandidate, resumeIssueFiles } =
    await import("../../src/execution/candidate/issue.mts");
  const { applyCheckedCodeChanges } = await import("../../src/execution/local-code-changes.mts");
  const root = await diagnosticDirectory(t);
  const workspace = join(root, "checkout");
  const archive = join(root, "issue-517-capacity");
  const restored = join(root, "restored");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(archive);
  const paths = Array.from({ length: 32 }, (_, index) => `src/restore-${index}.mts`);
  const original = "export const value = 0;\n";
  await Promise.all(paths.map(path => writeFile(join(workspace, path), original)));
  const git = (directory: string, ...args: string[]) => execFileSync("git",
    ["-C", directory, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  git(workspace, "init", "-q");
  git(workspace, "add", "src");
  git(workspace, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--no-gpg-sign", "-qm", "freeze");
  const head = git(workspace, "rev-parse", "HEAD");
  git(root, "clone", "-q", "--no-hardlinks", workspace, restored);
  const digest = contentDigest("approved issue");
  const scope = {
    issue: 517,
    proof: { repo: fixtureRepo, issue: 517, issueRevision: digest,
      plan: { flowId: randomUUID(), version: 1, flowDigest: digest, batchDigest: digest } },
    spec: { instructions: "修改批准的 32 个文件", files: paths, dependsOn: [], baseRevision: head },
    head, round: 1, authorization: contentDigest("original approval"),
  };
  const signal = new AbortController().signal;
  const baseline = await readEditableFiles(workspace, paths);
  const checked = await prepareCodeProposal(archive, baseline, async () => JSON.stringify({
    report: "first candidate", edits: paths.map(path => ({ path, before: "value = 0", after: "value = 1" })),
  }));
  const applied = await applyCheckedCodeChanges(archive, workspace, baseline, checked);
  const candidate = await captureIssueCandidate(root, archive, workspace, scope, applied, signal);
  assert.equal(candidate.files.length, 32);
  // 恢复依赖归档和固定提交，不依赖原候选的源码目录。
  await rm(workspace, { recursive: true });
  const freshBaseline = await readEditableFiles(restored, paths);
  const contents = await readIssueCandidate(root, restored, scope, candidate, signal);
  assert.deepEqual(contents, new Map(paths.map(path => [path, "export const value = 1;\n"])));
  const resumed = await resumeIssueFiles(root, restored, scope, candidate, freshBaseline, signal);
  assert.equal(resumed.size, 32);
  assert.ok([...resumed.values()].every(file => file.content === "export const value = 1;\n"));
  const first = paths[0];
  assert.ok(first);
  const repairArchive = join(root, "issue-517-repair");
  await mkdir(repairArchive);
  const repaired = await prepareCodeProposal(repairArchive, resumed, async () => JSON.stringify({
    report: "resume", edits: [{ path: first, before: "value = 1", after: "value = 2" }],
  }), undefined, undefined, freshBaseline);
  assert.equal(repaired.files.length, 32);
  await applyCheckedCodeChanges(repairArchive, restored, freshBaseline, repaired);
  for (const path of paths) {
    assert.equal(await readFile(join(restored, path), "utf8"),
      `export const value = ${path === first ? 2 : 1};\n`);
  }
  const invalidScopes = [
    { ...scope, round: 2 },
    { ...scope, head: "f".repeat(40) },
    { ...scope, authorization: contentDigest("different approval") },
    { ...scope, authorization: undefined },
    { ...scope, proof: { ...scope.proof, issueRevision: contentDigest("changed issue") } },
    { ...scope, proof: { ...scope.proof, plan: { ...scope.proof.plan, version: 2 } } },
    { ...scope, spec: { ...scope.spec, files: paths.slice(1) } },
  ];
  for (const invalidScope of invalidScopes) {
    await assert.rejects(readIssueCandidate(root, restored, invalidScope, candidate, signal), /批准范围/);
    await assert.rejects(resumeIssueFiles(root, restored, invalidScope, candidate, freshBaseline, signal), /批准范围/);
  }
  await assert.rejects(resumeIssueFiles(root, restored, scope, { ...candidate, version: 2 } as unknown as typeof candidate,
    freshBaseline, signal), /批准范围/);
  const changedBaseline = new Map(freshBaseline);
  changedBaseline.set(first, { content: "export const value = 99;\n", mode: 0o644 });
  await assert.rejects(resumeIssueFiles(root, restored, scope, candidate, changedBaseline, signal), /批准范围/);
  await writeFile(join(archive, "changes.patch"), "changed archived bytes\n");
  await assert.rejects(readIssueCandidate(root, restored, scope, candidate, signal), /补丁版本已变化/);
  await assert.rejects(resumeIssueFiles(root, restored, scope, candidate, freshBaseline, signal), /补丁版本已变化/);
  assert.equal(await readFile(join(restored, first), "utf8"), "export const value = 2;\n");
});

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
