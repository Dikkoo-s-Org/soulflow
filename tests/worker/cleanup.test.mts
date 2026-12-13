import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { IssueDeviceUnavailable } from "../../src/delivery/execution-contracts.mts";
import { createIssueDeveloper, } from "../../src/execution/issue/deliver.mts";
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

async function openQueueWorkspace() {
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
    await mkdir(join(seed, "src"), { recursive: true });
    await writeFile(join(seed, fileFor(1)), fileText);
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
      number: 1, spec: { baseRevision: git("rev-parse", "HEAD"), files: [fileFor(1)], dependsOn: [], instructions: "开发 1" },
      branch: "feat/1-fixture", upstream: [], requireDevice: true, deferIfNoDevice: true,
      workerProof: { repo, issueRevision: approvedIssueRevision, plan }, revalidateWorker: async () => {},
      publisher: {
        async checkout(target) { git("clone", "--local", seed, target); return { base: "main", author: "fixture", email: "queue@example.invalid" }; },
        async find() { return undefined; },
        async publish() { return assert.fail("未完成检查不得发布"); },
      },
    };
    return { fixture, session, stop, artifactRoot, monitor, developerOptions, request, modelStarts: () => modelStarts, close };
  } catch (error) {
    await close();
    throw error;
  }
}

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
