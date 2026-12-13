import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { codeEditFileHardLimit, legacyCodeEditFileBytes, readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { createCodeWorkerPool, } from "../../src/execution/code-worker/pool.mts";
import { contentDigest, readCodeOffer, readCodeReceipt, readWorkerCapacity, workerProtocolVersion, type CodeWork } from "../../src/execution/code-worker/protocol.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../../src/execution/remote/handoff.mts";
import { repo, first, second, digest, revalidate, work, database } from "./fixtures.mts";

test("[AC-3] [Issue #451] 设备池拒绝越界重复位置，合法回执可重放且重启回读一致", async t => {
  const { checkpoint, audit } = database();
  const devices = new Set([first.id]);
  const pool = createCodeWorkerPool(checkpoint, devices);
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiting = pool.poll(first, signal);
  const pending = pool.execute(work, signal, 3000, () => {}, revalidate);
  const delivery = await waiting;
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  assert.equal(pool.receipt(first, { id, digest, phase: "accepted", at: 100 }), 200);
  const failed = (other: string) => readCodeReceipt({ id, digest, at: 101, phase: "failed", failureStage: "tests",
    isolation: { step: "quality", outcome: "exit", exitCode: 1,
      diagnostics: [`src/worker.mts:106-113 JSCPD:NEW ${other}:107-114`] } });
  const outside = failed("src/private.mts");
  assert.ok(outside);
  assert.equal(pool.receipt(first, outside), 422);
  assert.doesNotMatch(JSON.stringify([checkpoint.load(), audit]), /private/);
  const receipt = failed("src/worker.mts");
  assert.ok(receipt?.phase === "failed");
  assert.equal(pool.receipt(first, receipt), 200);
  assert.equal((await pending).phase, "failed");
  const count = audit.length;
  assert.equal(pool.receipt(first, receipt), 200);
  assert.equal(audit.length, count);
  pool.close();
  const restarted = createCodeWorkerPool(checkpoint, devices);
  t.after(restarted.close);
  assert.deepEqual(restarted.failedAttempt(work)?.isolation, receipt.isolation);
});

test("[AC-2] [Issue #453] 设备池拒绝越界类型和静态检查回执且不写入，合法回执可重放和恢复", async t => {
  const { checkpoint, audit } = database();
  let writes = 0;
  const store: typeof checkpoint = { ...checkpoint, save(...args) {
    writes += 1;
    return checkpoint.save(...args);
  } };
  const devices = new Set([first.id]);
  const pool = createCodeWorkerPool(store, devices);
  t.after(pool.close);
  const signal = new AbortController().signal;
  const pending = pool.execute(work, signal, 3000, () => {}, revalidate);
  const delivery = await pool.poll(first, signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  const failed = (diagnostics: string[]) => readCodeReceipt({ id, digest, at: 101, phase: "failed", failureStage: "tests",
    isolation: { step: "quality", outcome: "exit", exitCode: 1, diagnostics } });
  const state = () => JSON.stringify([writes, checkpoint.load(), audit]);
  const accepted = state();
  const allowed = "src/worker.mts:3:4 TS2322";
  for (const outside of ["src/private.mts:1:2 TS2345", "src/private.mts:5:6 BIOME:error:lint/suspicious/noExplicitAny"]) {
    const invalid = failed([allowed, outside]);
    assert.ok(invalid?.phase === "failed");
    assert.equal(pool.receipt(first, invalid), 422);
    assert.equal(state(), accepted);
    assert.equal(pool.failedAttempt(work), undefined);
  }
  const receipt = failed([allowed, "src/worker.mts:7:8 BIOME:warning:lint/suspicious/noExplicitAny"]);
  assert.ok(receipt?.phase === "failed");
  assert.equal(pool.receipt(first, receipt), 200);
  assert.deepEqual(await pending, receipt);
  assert.deepEqual(checkpoint.load()[0]?.receipt?.isolation, receipt.isolation);
  const saved = state();
  assert.equal(pool.receipt(first, receipt), 200);
  assert.equal(state(), saved);
  pool.close();
  const restarted = createCodeWorkerPool(store, devices);
  t.after(restarted.close);
  assert.deepEqual(restarted.failedAttempt(work)?.isolation, receipt.isolation);
  assert.equal(restarted.receipt(first, receipt), 200);
  assert.equal(state(), saved);
});

test("只有最近一条与原审批匹配的设备失败回执可用于恢复", async t => {
  const { checkpoint, audit } = database();
  const devices = new Set([first.id]);
  const pool = createCodeWorkerPool(checkpoint, devices);
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiting = pool.poll(first, signal);
  const candidatePatch = "diff --git a/src/worker.mts b/src/worker.mts\n--- a/src/worker.mts\n+++ b/src/worker.mts\n";
  const pending = pool.execute(work, signal, 1000, () => {}, revalidate, receipt => receipt.candidatePatch === candidatePatch);
  const delivery = await waiting;
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  const isolation = { step: "quality", outcome: "exit", exitCode: 2,
    diagnostics: ["src/worker.mts:3:4 TS2322"] } as const;
  const [authorizedFile] = work.files;
  assert.ok(authorizedFile);
  const candidateFiles = [{ path: authorizedFile.path, before: authorizedFile.sha256, after: contentDigest("updated"), mode: 0o100644 as const }];
  const candidateDigest = contentDigest(JSON.stringify(candidateFiles));
  const failure = readCodeReceipt({ id, digest, at: 101, phase: "failed", failureStage: "tests",
    isolation, candidateDigest, candidateFiles, candidatePatch, candidatePatchDigest: contentDigest(candidatePatch) });
  assert.ok(failure?.phase === "failed");
  assert.doesNotMatch(JSON.stringify(failure), /ghp_12345678901234567890/);
  assert.equal(failure.isolation?.diagnostics?.length, 1);
  assert.equal(readCodeReceipt({ ...failure, failureStage: "external error" }), undefined);
  assert.equal(readCodeReceipt({ ...failure, candidateDigest: "invalid" }), undefined);
  assert.equal(readCodeReceipt({ ...failure, isolation: { ...isolation, outcome: "timeout" } }), undefined);
  assert.equal(readCodeReceipt({ ...failure, isolation: { ...isolation,
    diagnostics: ["src/secret.mts:4:5 TS2345 Authorization: Bearer ghp_12345678901234567890"] } }), undefined);
  assert.equal(readCodeReceipt({ ...failure, candidateFiles: [{ ...candidateFiles[0], path: "src/unauthorized.mts" }] }), undefined);
  assert.equal(readCodeReceipt({ ...failure, candidateFiles: [{ ...candidateFiles[0], before: "f".repeat(64) }] }), undefined);
  assert.equal(readCodeReceipt({ ...failure, candidatePatch: "raw output" }), undefined);
  assert.equal(readCodeReceipt({ ...failure, candidateFiles: [{ ...candidateFiles[0], extra: "sensitive payload" }] }), undefined);
  assert.equal(readCodeReceipt({ ...failure, failureStage: undefined }), undefined);
  assert.equal(readCodeReceipt({ ...failure, failureStage: undefined, isolation: undefined, candidateDigest: undefined,
    candidateFiles: undefined, candidatePatch: undefined, candidatePatchDigest: undefined })?.phase, "failed");
  assert.equal(pool.receipt(first, failure), 200);
  const auditCount = audit.length;
  assert.equal(pool.receipt(first, failure), 200);
  assert.equal(audit.length, auditCount);
  assert.equal((await pending).phase, "failed");
  assert.equal(checkpoint.load()[0]?.receipt?.failureStage, "tests");
  assert.equal(checkpoint.load()[0]?.receipt?.isolation?.diagnostics?.length, 1);
  assert.equal(checkpoint.load()[0]?.receipt?.candidateDigest, candidateDigest);
  assert.equal((pool.snapshot().attempts[0]?.receipt as { candidatePatch?: string } | undefined)?.candidatePatch, undefined);
  assert.equal((audit.at(-1)?.details as { failureStage?: string } | undefined)?.failureStage, "tests");
  assert.doesNotMatch(JSON.stringify(audit), /ghp_12345678901234567890/);
  assert.doesNotMatch(JSON.stringify(audit), /diff --git/);
  pool.close();

  const restarted = createCodeWorkerPool(checkpoint, devices);
  t.after(restarted.close);
  assert.equal(restarted.failedAttempt(work)?.id, id);
  assert.deepEqual(restarted.failedAttempt(work)?.candidateFiles, candidateFiles);
  assert.equal(restarted.failedAttempt(work)?.candidatePatch, candidatePatch);
  assert.equal(restarted.hasAttempt(repo, work.issue), true);
  assert.equal(restarted.snapshot().attempts[0]?.receipt?.isolation?.diagnostics?.length, 1);
  assert.equal(audit.filter(event => (event.details as { action?: string })?.action === "offered").length, 1);
  for (const scope of [{ ...work, repo: "other/repo" }, { ...work, issue: 11 }, { ...work, issueRevision: "f".repeat(64) },
    ...Object.keys(work.plan).map(key => ({ ...work, plan: { ...work.plan, [key]: key === "version" ? 3 : "changed" } }))]) {
    assert.equal(restarted.failedAttempt(scope), undefined);
  }

  const later = { ...work, plan: { ...work.plan, version: 3 } };
  const again = restarted.poll(first, signal);
  const next = assert.rejects(restarted.execute(later, signal, 1000, () => {}, revalidate), { reason: "needs-reconciliation" });
  const newer = await again;
  assert.ok(newer.status === 200 && newer.offer);
  assert.equal(restarted.failedAttempt(work), undefined);
  restarted.close();
  await next;
  assert.equal(restarted.failedAttempt(later), undefined);
});

test("失败诊断按检查阶段匹配，派发上下文可携带已校验的上一份候选补丁", () => {
  const id = randomUUID();
  const candidate = "diff --git a/src/worker.mts b/src/worker.mts\n";
  const retryWork = { ...work, previousCandidatePatch: { patch: candidate, sha256: contentDigest(candidate) } };
  const offer = { version: workerProtocolVersion, id, digest: contentDigest(JSON.stringify(retryWork)), work: retryWork };
  assert.equal(readCodeOffer(offer)?.work.previousCandidatePatch?.patch, candidate);
  const invalidWork = { ...retryWork, previousCandidatePatch: { patch: "unverified", sha256: contentDigest(candidate) } };
  assert.equal(readCodeOffer({ ...offer, work: invalidWork, digest: contentDigest(JSON.stringify(invalidWork)) }), undefined);
  assert.ok(readCodeReceipt({ id, digest, at: 101, phase: "failed", failureStage: "dependencies",
    isolation: { step: "dependencies", outcome: "exit", exitCode: 1 } })?.phase === "failed");
  assert.equal(readCodeReceipt({ id, digest, at: 101, phase: "failed", failureStage: "tests",
    isolation: { step: "dependencies", outcome: "exit", exitCode: 1 } }), undefined);
});

test("合法的恢复补丁独立计量，不挤占最大源码上下文预算", () => {
  const config = readCodeWorkerConfig();
  const largeContext = JSON.stringify({ editableFiles: [{ path: "src/large.mts", text: "x".repeat(864_500) }] });
  const patch = `diff --git a/before/src/large.mts b/after/src/large.mts\n${"x".repeat(108_900)}`;
  const largeWork: CodeWork = { ...work, files: Array.from({ length: 15 }, (_, index) => ({
    path: `src/file-${String(index).padStart(2, "0")}.mts`, sha256: digest, bytes: 52_800,
  })), context: largeContext, previousCandidatePatch: { patch, sha256: contentDigest(patch) } };
  const offer = { version: workerProtocolVersion, id: randomUUID(), digest: contentDigest(JSON.stringify(largeWork)), work: largeWork };
  assert.ok(Buffer.byteLength(largeContext) < config.maxContextBytes);
  assert.ok(Buffer.byteLength(JSON.stringify({ offer })) < config.messageBytes);
  assert.ok(readCodeOffer(offer, config));
});

test("满载设备仅上报在线，空闲设备才会收到工单", async t => {
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id, second.id]));
  t.after(pool.close);
  const full = new AbortController();
  const waiting = pool.poll({ ...first, ready: false }, full.signal);
  const spare = pool.poll(second, new AbortController().signal);
  const result = assert.rejects(pool.execute(work, full.signal, 1000, () => {}, revalidate), { reason: "needs-reconciliation" });
  const delivery = await spare;
  assert.ok(delivery.status === 200 && delivery.offer);
  full.abort();
  assert.deepEqual(await waiting, { status: 200, offer: null });
  await result;
  assert.equal(pool.snapshot().attempts[0]?.device, second.id);
});

test("AC-3 只选择所属成员的设备，受理前缺少授权、所有者不符或撤销均不推进尝试", async t => {
  const savedDevices = new Map<string, RemoteDevice>();
  const handoff = createRemoteHandoff({ load: () => [...savedDevices.values()], save(id, row) {
    savedDevices.set(id, row);
    return true;
  } }, { load: (): RemoteJob[] => [], save: () => true }, 1000);
  const pending = handoff.startPairing("新人 Mac", "alice");
  assert.ok(pending.status === 201);
  const enrolled = handoff.confirmPairing(pending.code, "alice");
  assert.ok(enrolled.status === 201);
  const device = { ...first, id: enrolled.bundle.id };
  const allow = new Set([device.id]);
  const { checkpoint, audit } = database();
  const config = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_WAIT_MS: "100" });
  let claimedBy: string | undefined = "bob";
  const pool = createCodeWorkerPool(checkpoint, allow, config, Date.now,
    event => { audit.push(event); return true; }, (id, repository, issue, flowId) =>
      repository === repo && [work.issue, work.issue + 1].includes(issue) && flowId === work.plan.flowId
      && claimedBy !== undefined && handoff.ownsDevice(id, claimedBy));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const started: string[] = [];
  const firstTask = pool.execute(work, stop.signal, 2000, thread => started.push(thread), revalidate);
  assert.deepEqual(await pool.poll(device, stop.signal), { status: 200, offer: null });
  assert.deepEqual(checkpoint.load(), []);
  claimedBy = "alice";
  const firstDelivery = await pool.poll(device, stop.signal);
  assert.ok(firstDelivery.status === 200 && firstDelivery.offer);
  const initial = { id: firstDelivery.offer.id, digest: firstDelivery.offer.digest, at: 100 };
  assert.equal(pool.receipt(device, { ...initial, phase: "accepted" }), 200);
  assert.equal(pool.receipt(device, { ...initial, phase: "accepted" }), 200);
  assert.equal(pool.receipt(device, { ...initial, phase: "started", thread: "owner-session" }), 200);
  assert.equal(pool.receipt(device, { ...initial, phase: "tested", output: "ok", patch: digest }), 200);
  assert.equal((await firstTask).phase, "tested");

  const secondTask = assert.rejects(pool.execute({ ...work, issue: work.issue + 1 }, stop.signal, 2000,
    thread => started.push(thread), revalidate), { reason: "needs-reconciliation" });
  const secondDelivery = await pool.poll(device, stop.signal);
  assert.ok(secondDelivery.status === 200 && secondDelivery.offer);
  const held = { id: secondDelivery.offer.id, digest: secondDelivery.offer.digest, at: 101, phase: "accepted" } as const;
  const attempt = () => checkpoint.load().find(row => row.id === held.id);
  for (const actor of [undefined, "bob"]) {
    claimedBy = actor;
    assert.equal(pool.receipt(device, held), 403);
    assert.equal(attempt()?.state, "offered");
    assert.equal(attempt()?.receipt, undefined);
  }
  claimedBy = "alice";
  assert.equal(handoff.revoke(device.id, "alice"), 200);
  assert.equal(pool.permits(device.id), true);
  assert.equal(pool.receipt(device, held), 403);
  assert.equal(pool.receipt(device, { ...held, phase: "started", thread: "unexpected" }), 409);
  assert.equal(attempt()?.state, "offered");
  assert.deepEqual(started, ["owner-session"]);
  assert.deepEqual(audit.filter(event => event.subject === held.id).map(event => (event.details as { action: string }).action),
    ["offered", "acceptance-denied", "acceptance-denied", "acceptance-denied"]);
  stop.abort();
  await secondTask;
});

test("设备就绪时重新检查授权，工单改动后不会发给设备", async t => {
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id]));
  t.after(pool.close);
  const controller = new AbortController();
  const rejected = assert.rejects(pool.execute(work, controller.signal, 1000, () => {},
    async () => { throw Error("Issue 已改派"); }), { message: "Issue 已改派" });
  const waiting = pool.poll(first, controller.signal);
  await rejected;
  assert.deepEqual(pool.snapshot().attempts, []);
  controller.abort();
  assert.deepEqual(await waiting, { status: 200, offer: null });
});

test("需要较大文件的工单只派给能力足够的设备，已有连接保持兼容", async t => {
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id, second.id]));
  t.after(pool.close);
  const signal = new AbortController();
  const older = pool.poll(first, signal.signal);
  const bytes = 512 * 1024 + 1;
  const capacity = readWorkerCapacity({ ...second, version: 1, editFileBytes: bytes }, pool.config.maxSlots);
  assert.ok(capacity);
  assert.equal(readWorkerCapacity({ ...second, version: 1, editFileBytes: codeEditFileHardLimit + 1 }, pool.config.maxSlots), undefined);
  const newer = pool.poll({ ...second, ...capacity }, signal.signal);
  const delivered = pool.execute({ ...work, files: [{ path: "src/worker.mts", sha256: digest, bytes }] },
    signal.signal, 1000, () => {}, revalidate);
  const result = await newer;
  assert.ok(result.status === 200 && result.offer);
  assert.equal(pool.snapshot().attempts[0]?.device, second.id);
  assert.equal(readCodeOffer(result.offer)?.work.files[0]?.bytes, bytes);
  assert.equal(readCodeOffer({ ...result.offer, work: { ...work,
    files: [{ path: "src/worker.mts", sha256: digest, bytes: legacyCodeEditFileBytes }] } }), undefined);
  const lowered = new AbortController();
  const uninterrupted = pool.poll({ ...second, editFileBytes: legacyCodeEditFileBytes }, lowered.signal);
  lowered.abort();
  assert.deepEqual(await uninterrupted, { status: 200, offer: null });
  assert.equal(pool.snapshot().attempts.length, 1);
  assert.equal(pool.receipt(second, { id: result.offer.id, digest: result.offer.digest, at: 100, phase: "declined" }), 200);
  assert.equal((await delivered).phase, "declined");
  signal.abort();
  assert.deepEqual(await older, { status: 200, offer: null });
});

test("双机通信使用注入的离线时间、执行位和上下文限制", async t => {
  const config = readCodeWorkerConfig({
    SOULFLOW_CODE_WORKER_WAIT_MS: "100", SOULFLOW_CODE_WORKER_HTTP_TIMEOUT_MS: "180",
    SOULFLOW_CODE_WORKER_OFFLINE_MS: "250", SOULFLOW_CODE_WORKER_MAX_SLOTS: "1",
    SOULFLOW_CODE_WORKER_ACTIVITY_MS: "400", SOULFLOW_CODE_WORKER_MAX_UPSTREAM: "0",
  });
  assert.throws(() => readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_WAIT_MS: "25000" }), /SOULFLOW_CODE_WORKER_HTTP_TIMEOUT_MS/);
  assert.equal(readWorkerCapacity({ ...first, version: 1, slots: 2 }, config.maxSlots), undefined);
  let now = 1000;
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id]), config, () => now);
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiting = pool.poll(first, signal);
  await assert.rejects(pool.execute(work, signal, 1000, () => {}, revalidate), /工单上下文无效/);
  assert.deepEqual(await waiting, { status: 200, offer: null });
  assert.equal(pool.snapshot().activityMs, 400);
  assert.equal(pool.snapshot().devices[0]?.online, true);
  now += 251;
  assert.equal(pool.snapshot().devices[0]?.online, false);
});
