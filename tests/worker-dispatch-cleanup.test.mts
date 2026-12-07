import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { IssueDeviceUnavailable } from "../src/delivery/execution-contracts.mts";
import { createIssueDeveloper, } from "../src/execution/issue-delivery.mts";
import { createDispatchMonitor } from "../src/execution/dispatch-monitor.mts";
import { IssueVerificationUncertain } from "../src/execution/issue-verification.mts";
import { queueRepo, workerTimeout, fileFor, fileText, type QueuePrepare, queueDevice, nextOffer, acceptOffer, queueFixture } from "./fixtures/worker-receipt-recovery.mts";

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

test("AC-3 只清理未派发的准备目录，保留已发出派单的目录与回执", async () => {
  const root = await mkdtemp(join(tmpdir(), "souflow-queue-prepare-"));
  const fixture = await queueFixture([1]);
  const session = fixture.open();
  const stop = new AbortController();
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
    const developerOptions = {
      root: artifactRoot, image: "node:22", timeoutMs: workerTimeout, workers: session.workers,
      startTask: () => assert.fail("设备工单不得启动本机模型"),
    };
    const monitor = createDispatchMonitor("fixture");
    const prepare = createIssueDeveloper(monitor, developerOptions);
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
    stop.abort();
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});
