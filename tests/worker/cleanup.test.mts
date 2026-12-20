import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { IssueDeviceUnavailable } from "../../src/delivery/execution-contracts.mts";
import { readCandidateSnapshot } from "../../src/execution/candidate/snapshot.mts";
import { readCodeOffer, readWorkerCapacity, withOfferLimits, workerProtocolVersion } from "../../src/execution/code-worker/protocol.mts";
import { captureIssueCandidate } from "../../src/execution/candidate/issue.mts";
import { stageCreationTree } from "../../src/execution/issue/creation.mts";
import { createIssueDeveloper, IssueDeliverySourcesChanged } from "../../src/execution/issue/deliver.mts";
import { applyCheckedCodeChanges, prepareCodeProposal, readEditableFiles } from "../../src/execution/local-code-changes.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { IssueVerificationUncertain } from "../../src/execution/issue/verify.mts";
import { queueRepo, workerTimeout, fileFor, fileText, type QueuePrepare, queueDevice, nextOffer, acceptOffer, queueFixture } from "./fixtures.mts";

test("AC-3 关闭期间照常报告清理失败，审计写入失败时写入运行日志", async t => {
  const fixture = await queueFixture([1]);
  let started = false;
  const warning = t.mock.method(console, "warn", () => {});
  const session = fixture.open({ rejectCleanupAudit: true, delivery: {
    async prepare(request, _connected, signal) {
      assert.equal(request.deferIfNoDevice, true);
      started = true;
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      throw new IssueDeviceUnavailable(Buffer.byteLength(fileText), "issue-1-retained");
    },
  } });
  const { workers, dispatch, cleanupFailures } = session;
  const poll = workers.poll(queueDevice("a"), AbortSignal.timeout(workerTimeout));
  try {
    await dispatch.refresh();
    await setImmediate();
    assert.equal(started, true);
    await dispatch.close();
    assert.deepEqual(cleanupFailures, [{ subject: `${queueRepo}#1`, artifact: "issue-1-retained" }]);
    assert.deepEqual(warning.mock.calls.map(call => call.arguments),
      [["device-wait-cleanup-failed", `${queueRepo}#1`, "issue-1-retained"]]);
    assert.equal(fixture.claims.get("1")?.phase, "waitingDevice");
    assert.equal(fixture.attempts.size, 0);
  } finally {
    await session.close();
    assert.deepEqual(await poll, { status: 200, offer: null });
  }
});

async function openQueueWorkspace(files = [fileFor(1)], sourcePaths: string[] = []) {
  const fixture = await queueFixture([1]);
  const root = await mkdtemp(join(tmpdir(), "souflow-queue-prepare-"));
  const session = fixture.open();
  const stop = new AbortController();
  async function close() {
    stop.abort();
    try {
      await session.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  try {
    const seed = join(root, "seed");
    const artifactRoot = join(root, "artifacts");
    for (const path of new Set([...files, ...sourcePaths])) {
      const filename = join(seed, path);
      await mkdir(dirname(filename), { recursive: true });
      await writeFile(filename, fileText);
    }
    const git = (...args: string[]) => execFileSync("git", ["-C", seed, "-c", "core.hooksPath=/dev/null",
      "-c", "user.name=Queue Fixture", "-c", "user.email=queue@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-b", "main");
    git("add", ".");
    git("commit", "-m", "approved base");
    const { repo, issueRevision: approvedIssueRevision, plan } = fixture.work(1);
    let modelStarts = 0;
    const developerOptions = {
      root: artifactRoot, image: "node:22", timeoutMs: workerTimeout, workers: session.workers,
      startTask: () => {
        modelStarts++;
        return assert.fail("设备工单不得启动本机模型");
      },
    };
    const monitor = createDispatchMonitor("fixture");
    const request: QueuePrepare = {
      number: 1, spec: { baseRevision: git("rev-parse", "HEAD"), files, dependsOn: [], instructions: "开发 1",
        ...(sourcePaths.length ? { sourcePaths } : {}) },
      branch: "feat/1-fixture", upstream: [], requireDevice: true, deferIfNoDevice: true,
      workerProof: { repo, issueRevision: approvedIssueRevision, plan }, revalidateWorker: async () => {},
      publisher: {
        async checkout(target) { git("clone", "--local", seed, target); return { base: "main", author: "fixture", email: "queue@example.invalid" }; },
        async find() { return undefined; },
        async publish() { return assert.fail("未完成检查不得发布"); },
      },
    };
    return { fixture, session, stop, seed, git, artifactRoot, monitor, developerOptions, request, modelStarts: () => modelStarts, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test("[AC-2] [AC-3] [Issue #580] 本机与设备共用先例，超出预算时只发送原任务一次", async t => {
  let fullBytes = 0;
  for (const mode of ["local", "device", "context", "message", "small-context", "small-message", "legacy", "retry"]) await t.test(mode, async () => {
    const { fixture, session, stop, seed, git, monitor, developerOptions, request, close } = await openQueueWorkspace();
    try {
      const path = fileFor(1);
      const origin = "https://github.com/a/b.git";
      git("remote", "add", "origin", origin);
      git("checkout", "-qb", "prior");
      await writeFile(join(seed, path), "export const ready = true;\n");
      git("commit", "-am", "update");
      const head = git("rev-parse", "HEAD");
      git("checkout", "-q", "main");
      git("merge", "--no-ff", "-qm", "merge", "prior");
      const merge = git("rev-parse", "HEAD");
      request.spec.baseRevision = merge;
      request.candidateCheckpoint = { round: mode === "retry" ? 2 : 1, save: () => assert.fail() };
      const original = request.publisher.checkout;
      request.publisher.checkout = async (dir, signal) => {
        const result = await original(dir, signal);
        git("-C", dir, "remote", "set-url", "origin", origin);
        return result;
      };
      let reads = 0;
      const precedents = { workspace: seed, checkoutRepo: queueRepo, read() {
        reads++;
        return [{ head, merge, files: [path, "src/hidden.mts"], instructions: "private" }];
      } };
      const check = (context: string) => {
        const value = JSON.parse(context);
        assert.deepEqual(value.editableFiles.map((f: { path: string }) => f.path), [path]);
        assert.doesNotMatch(context, /private|hidden/);
        if (mode === "device" || mode === "local") assert.deepEqual(value.regressionCheck.previouslyChangedFiles, [path]);
        else assert.equal(value.regressionCheck, undefined);
      };
      if (mode === "local") {
        delete request.requireDevice;
        const { root, image, timeoutMs } = developerOptions;
        let context = "";
        const prepare = createIssueDeveloper(monitor, { root, image, timeoutMs, precedents, startTask(input) {
          context = input.untrustedContext ?? "";
          throw new IssueVerificationUncertain("interrupted");
        } });
        await assert.rejects(prepare(request, () => {}, stop.signal), IssueVerificationUncertain);
        check(context);
        return;
      }
      const developerLimits = { ...session.workers.config };
      if (mode === "context") session.workers.config.maxContextBytes = 160;
      if (mode === "message") {
        assert.ok(fullBytes > 0);
        session.workers.config.messageBytes = fullBytes - 1;
      }
      const limits = { ...session.workers.config,
        maxContextBytes: mode === "small-context" ? 160 : developerLimits.maxContextBytes,
        messageBytes: mode === "small-message" ? fullBytes - 1 : developerLimits.messageBytes };
      const report = { ...queueDevice("a"), instance: crypto.randomUUID(), version: workerProtocolVersion };
      const capacity = readWorkerCapacity(mode === "legacy" ? report : withOfferLimits(report, limits), 1);
      assert.ok(capacity);
      const long = { ...report, repo: "a/".padEnd(102, "b") };
      assert.equal(withOfferLimits(long, limits), long);
      const device = queueDevice("a", capacity);
      const poll = session.workers.poll(device, stop.signal);
      const prepare = createIssueDeveloper(monitor, { ...developerOptions, precedents });
      const prepared = assert.rejects(prepare(request, () => {}, stop.signal), IssueVerificationUncertain);
      const offer = await Promise.race([nextOffer(poll), prepared.then(() => assert.fail("未派发"))]);
      if (mode === "device") fullBytes = Buffer.byteLength(JSON.stringify({ offer }));
      check(offer.work.context);
      assert.ok(readCodeOffer(offer, limits));
      assert.ok(Buffer.byteLength(JSON.stringify({ offer })) <= limits.messageBytes);
      assert.equal(reads, mode === "retry" ? 0 : 2);
      assert.equal(fixture.attempts.size, 1);
      assert.equal(await acceptOffer(session.workers, device, offer), 200);
      stop.abort();
      await prepared;
    } finally { await close(); }
  });
});

test("[AC-1] [Issue #435] 设备派单要求叶子用例标明当前工单和验收编号，保留原指令与授权文件", async () => {
  const { fixture, session, stop, monitor, developerOptions, request, modelStarts, close } = await openQueueWorkspace();
  try {
    const instructions = "参考 Issue #987，保留队列原有行为。\nAC-1 验证设备领取工单后的状态。";
    const device = queueDevice("a");
    const poll = session.workers.poll(device, stop.signal);
    const prepare = createIssueDeveloper(monitor, developerOptions);
    const prepared = assert.rejects(prepare({ ...request, spec: { ...request.spec, instructions } },
      () => {}, stop.signal), IssueVerificationUncertain);
    const offer = await nextOffer(poll);
    assert.equal(await acceptOffer(session.workers, device, offer), 200);
    stop.abort();
    await prepared;

    assert.ok(offer.work.instructions.startsWith(`${instructions}\n`));
    const guidance = offer.work.instructions.slice(instructions.length + 1);
    assert.match(guidance, /在获授权的测试文件里验证实际行为/);
    assert.match(guidance, /测试名标注其真正验证的 AC 编号，沿用工单里的编号格式/);
    assert.match(guidance, /Node 嵌套子测试必须在真正验证对应行为的最末层用例名称中按原格式标注 AC 编号/);
    assert.match(guidance, /禁止只标父级/);
    assert.match(guidance, /不要给无关测试加编号/);
    assert.ok(guidance.includes(`[AC-编号] [Issue #${request.number}]`));
    assert.doesNotMatch(guidance, /#987/);
    assert.deepEqual(offer.work.files.map(file => file.path), request.spec.files);
    assert.deepEqual(offer.work.files, fixture.work(1).files);
    assert.equal(modelStarts(), 0);
  } finally {
    await close();
  }
});

test("[AC-2] [Issue #435] 本机提示按每次请求的工单号生成叶子测试名称前缀", async () => {
  const { monitor, developerOptions, request, stop, close } = await openQueueWorkspace();
  try {
    const prompts: string[] = [];
    const { root, image, timeoutMs } = developerOptions;
    const prepare = createIssueDeveloper(monitor, { root, image, timeoutMs, startTask: options => {
      prompts.push(options.prompt);
      throw new IssueVerificationUncertain("interrupted");
    } });
    for (const number of [23, 456]) {
      await assert.rejects(prepare({ number, branch: `feat/${number}-fixture`, publisher: request.publisher,
        upstream: [], spec: { ...request.spec, instructions: "参考 Issue #987 的旧测试。" } },
      () => {}, stop.signal), IssueVerificationUncertain);
      const prompt = prompts.at(-1) ?? "";
      assert.ok(prompt.includes(`[AC-编号] [Issue #${number}]`));
      assert.match(prompt, /最末层用例名称.*禁止只标父级.*不要给无关测试加编号/);
    }
    assert.equal(prompts.length, 2);
  } finally {
    await close();
  }
});

const firstScopeTest = "tests/worker/queue-scope.test.mts";
const secondScopeTest = "tests/delivery-scope.test.js";
const nonFocusedTest = "tests/worker/queue-scope.helper.mts";
const sourceOnlyTest = "tests/worker/reference-only.test.mts";
const newScopeTest = "tests/worker/new-scope.test.mts";
const mixedScopeFiles = [fileFor(1), firstScopeTest, nonFocusedTest, secondScopeTest];
const scopeInstructions = "参考 Issue #987 的 tests/worker/body-only.test.mts。\nAC-1 验证实际交付行为。";

function assertScopeGuidance(text: string, paths: readonly string[]) {
  const prefix = "本轮允许修改的 Node 专项测试路径：";
  const lines = text.split("\n").filter(line => line.startsWith(prefix));
  assert.deepEqual(lines, paths.length ? [
    `${prefix}${JSON.stringify(paths)}。交付前用正例验证真实行为变化，并用实现退回旧行为时会失败的反例捕捉回退。`,
  ] : []);
}

function assertScopeContext(context: string | undefined, files: readonly string[], sources = [sourceOnlyTest]) {
  assert.ok(context);
  const { editableFiles, readOnlySources } = JSON.parse(context) as {
    editableFiles: { path: string; text: string }[];
    readOnlySources: Record<string, string>;
  };
  assert.deepEqual(editableFiles.map(file => file.path), files);
  assert.deepEqual(readOnlySources, Object.fromEntries(sources.map(path => [path, fileText])));
}

async function captureLocalPrompt(fixture: Awaited<ReturnType<typeof openQueueWorkspace>>, request: QueuePrepare,
  createFilesAllowed: readonly string[] = []) {
  const { root, image, timeoutMs } = fixture.developerOptions;
  const requests: { prompt: string; context: string | undefined }[] = [];
  const prepare = createIssueDeveloper(fixture.monitor, { root, image, timeoutMs, createFilesAllowed, startTask: options => {
    requests.push({ prompt: options.prompt, context: options.untrustedContext });
    throw new IssueVerificationUncertain("interrupted");
  } });
  const { requireDevice: _device, deferIfNoDevice: _defer, ...local } = request;
  await assert.rejects(prepare(local, () => {}, fixture.stop.signal), IssueVerificationUncertain);
  assert.equal(requests.length, 1);
  const captured = requests[0];
  assert.ok(captured);
  return captured;
}

test("[AC-1] [Issue #469] 本机请求与实际设备派单只列可编辑的 Node 专项", async () => {
  for (const { files, expected } of [
    { files: mixedScopeFiles, expected: [firstScopeTest, secondScopeTest] },
    { files: [fileFor(1), nonFocusedTest], expected: [] },
  ]) {
    const workspace = await openQueueWorkspace(files, [sourceOnlyTest]);
    const { session, stop, monitor, developerOptions, modelStarts, close } = workspace;
    const request = { ...workspace.request, spec: { ...workspace.request.spec, instructions: scopeInstructions } };
    try {
      const local = await captureLocalPrompt(workspace, request);
      assertScopeGuidance(local.prompt, expected);
      assertScopeContext(local.context, files);
      assert.ok(local.prompt.endsWith(scopeInstructions));
      assert.ok(local.prompt.includes(`[AC-编号] [Issue #${request.number}]`));
      assert.match(local.prompt, /最末层用例名称.*禁止只标父级.*不要给无关测试加编号/);

      const device = queueDevice("a");
      const poll = session.workers.poll(device, stop.signal);
      const prepare = createIssueDeveloper(monitor, developerOptions);
      const prepared = assert.rejects(prepare(request, () => {}, stop.signal), IssueVerificationUncertain);
      const offer = await Promise.race([nextOffer(poll), prepared.then(() => assert.fail("设备派单前不应结束"))]);
      assert.equal(await acceptOffer(session.workers, device, offer), 200);
      stop.abort();
      await prepared;

      assert.ok(offer.work.instructions.startsWith(`${scopeInstructions}\n`));
      const guidance = offer.work.instructions.slice(scopeInstructions.length + 1);
      assertScopeGuidance(guidance, expected);
      assert.ok(guidance.includes(`[AC-编号] [Issue #${request.number}]`));
      assert.match(guidance, /最末层用例名称.*禁止只标父级.*不要给无关测试加编号/);
      assert.doesNotMatch(guidance, /#987/);
      assertScopeContext(offer.work.context, files);
      assert.deepEqual(offer.work.files.map(file => file.path), files);
      assert.equal(workspace.fixture.attempts.get(offer.id)?.state, "interrupted");
      assert.equal(modelStarts(), 0);
    } finally {
      await close();
    }
  }
});

test("[AC-1] [Issue #469] PR 续修提示按收窄后的可编辑文件列出专项", async () => {
  const workspace = await openQueueWorkspace(mixedScopeFiles, [sourceOnlyTest]);
  const { request, close } = workspace;
  try {
    const head = request.spec.baseRevision;
    assert.ok(head);
    // 保留最初获批的两个专项，恢复失败补丁后只允许纠正第二个。
    await mkdir(workspace.artifactRoot, { recursive: true });
    const target = await mkdtemp(join(workspace.artifactRoot, `issue-${request.number}-`));
    const source = join(target, "source");
    await request.publisher.checkout(source, workspace.stop.signal);
    for (const path of [firstScopeTest, secondScopeTest]) {
      await writeFile(join(source, path), "export const ready = true;\n");
    }
    const evidence = await readCandidateSnapshot(source, head, request.spec.files, workspace.stop.signal);
    const reviewTarget = { head, base: "main", branch: request.branch };
    const captured = await captureLocalPrompt(workspace, {
      ...request, reviewTarget,
      publisher: { ...request.publisher, async checkoutPublished() {} },
      failedReviewDraft: { artifact: evidence.artifact, sha256: evidence.sha256, evidence, testFiles: [secondScopeTest] },
      spec: { ...request.spec, instructions: scopeInstructions },
    });
    assertScopeGuidance(captured.prompt, [secondScopeTest]);
    assertScopeContext(captured.context, [secondScopeTest]);
    assert.ok(captured.context);
    assert.deepEqual(JSON.parse(captured.context).recoveredReadOnlySources, { [firstScopeTest]: "export const ready = true;\n" });
  } finally {
    await close();
  }
});

test("[AC-1] [Issue #469] 本机提示只列本单获准新建的专项，设备拒绝新建请求", async () => {
  const workspace = await openQueueWorkspace([fileFor(1), firstScopeTest], [sourceOnlyTest]);
  const { monitor, developerOptions, stop, modelStarts, close } = workspace;
  const createFilesAllowed = [newScopeTest, "tests/worker/unrequested.test.mts"];
  const request = { ...workspace.request, spec: { ...workspace.request.spec, createFiles: [newScopeTest] } };
  try {
    const captured = await captureLocalPrompt(workspace, request, createFilesAllowed);
    assertScopeGuidance(captured.prompt, [firstScopeTest, newScopeTest]);
    assertScopeContext(captured.context, [fileFor(1), firstScopeTest]);
    assert.ok(captured.prompt.includes(`必须新建本机批准的以下精确路径：${JSON.stringify([newScopeTest])}。`));

    const prepare = createIssueDeveloper(monitor, { ...developerOptions, createFilesAllowed });
    await assert.rejects(prepare(request, () => {}, stop.signal), IssueDeliverySourcesChanged);
    assert.equal(workspace.fixture.attempts.size, 0);
    assert.equal(modelStarts(), 0);
  } finally {
    await close();
  }
});

test("[AC-1] [Issue #469] 本机恢复候选时列出已载入的新专项，且只列一次", async () => {
  const workspace = await openQueueWorkspace([fileFor(1), firstScopeTest], [sourceOnlyTest]);
  const { artifactRoot, stop, close } = workspace;
  const request = { ...workspace.request, spec: { ...workspace.request.spec, createFiles: [newScopeTest] } };
  const { number, spec, workerProof, publisher } = request;
  try {
    assert.ok(workerProof && spec.baseRevision);
    const revision = spec.baseRevision;
    await mkdir(artifactRoot, { recursive: true });
    const target = await mkdtemp(join(artifactRoot, `issue-${number}-`));
    const source = join(target, "source");
    await publisher.checkout(source, stop.signal);
    const baseline = await readEditableFiles(source, spec.files);
    const proposal = await prepareCodeProposal(target, baseline, async () => JSON.stringify({
      report: "保存首轮新增专项",
      edits: [{ path: newScopeTest, before: "", after: fileText }],
    }), undefined, new Set([newScopeTest]));
    const applied = await applyCheckedCodeChanges(target, source, baseline, proposal);
    const git = async (args: string[]) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" }).trim();
    const tree = await stageCreationTree(source, git, revision, proposal.changes);
    const candidate = await captureIssueCandidate(artifactRoot, target, source, {
      issue: number, proof: workerProof, spec, head: revision, round: 1, authorization: undefined, parentDigest: undefined,
    }, applied, stop.signal);
    assert.equal(candidate.tree, tree);

    const captured = await captureLocalPrompt(workspace, {
      ...request,
      candidateCheckpoint: { round: 2, resume: { ...candidate, round: 1 }, save() {
        assert.fail("本用例在收到恢复提示后结束，不应保存下一轮候选");
      } },
      previousFailure: { stage: "tests", reason: "check-failed", issueCandidateDigest: candidate.digest,
        isolation: { step: "quality", outcome: "exit", exitCode: 1 } },
    }, [newScopeTest]);
    assertScopeGuidance(captured.prompt, [firstScopeTest, newScopeTest]);
    assertScopeContext(captured.context, [fileFor(1), firstScopeTest, newScopeTest]);
    assert.doesNotMatch(captured.prompt, /必须新建本机批准/);
    assert.match(captured.prompt, /editableFiles 已载入上轮受检候选/);
  } finally {
    await close();
  }
});

test("AC-3 只清理未派发的准备目录，保留已发出派单的目录与回执", async () => {
  const { fixture, session, stop, artifactRoot, monitor, developerOptions, request, close } = await openQueueWorkspace();
  try {
    const prepare = createIssueDeveloper(monitor, developerOptions);
    await assert.rejects(prepare(request, () => {}, stop.signal), IssueDeviceUnavailable);
    assert.deepEqual(await readdir(artifactRoot), []);
    assert.equal(fixture.attempts.size, 0);

    let retained = "";
    const failCleanup = createIssueDeveloper(monitor, { ...developerOptions, removeDeferredWorkspace: async path => {
      retained = basename(path);
      throw new Error("模拟清理权限故障");
    } });
    await assert.rejects(failCleanup(request, () => {}, stop.signal), (error: unknown) =>
      error instanceof IssueDeviceUnavailable && error.requiredFileBytes === Buffer.byteLength(fileText) && error.retainedArtifact === retained);
    assert.match(retained, /^issue-1-/);
    assert.deepEqual(await readdir(artifactRoot), [retained]);
    assert.equal(fixture.attempts.size, 0);

    const device = queueDevice("a");
    const poll = session.workers.poll(device, stop.signal);
    const prepared = assert.rejects(prepare(request, () => {}, stop.signal), IssueVerificationUncertain);
    const offer = await nextOffer(poll);
    assert.equal(await acceptOffer(session.workers, device, offer), 200);
    stop.abort();
    await prepared;
    assert.equal(fixture.attempts.get(offer.id)?.state, "interrupted");
    assert.equal((await readdir(artifactRoot)).length, 2);
  } finally {
    await close();
  }
});
