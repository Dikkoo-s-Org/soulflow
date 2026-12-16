import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest, readCodeOffer, readCodeReceipt, modelStartRequest, type ModelStartReceipt, type CodeOffer, } from "../../src/execution/code-worker/protocol.mts";
import { IssueVerificationUncertain } from "../../src/execution/issue/verify.mts";
import { first, second, digest, revalidate, work, database } from "./fixtures.mts";
import { fitDeviceReceipt, openModelStartJournal } from "../../src/workbench/code-device.mts";
import type { ReceiptContent } from "../../src/workbench/device/execute.mts";
import { createEvidenceControl, proposalCheckpoint, storedProposalField, type IssueProposal } from "../../src/workbench/conversation/proposal.mts";
import { evidenceVersion } from "../../src/planning/conversation/delivery-loop.mts";
import type { TaskEvidenceControl } from "../../src/delivery/execution-contracts.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { qualityPacket, reviewQuality } from "../../src/planning/tickets/quality.mts";

test("[AC-2] [Issue #513] 真实证据控制器在第二次保存失败后允许原请求重试，重启仅对账已获许可的线程", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-start-two-stores-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "host.sqlite");
  let activity = openActivityStore(path);
  const flow = await readyQualityFlow();
  const plan = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "development-plan");
  assert.ok(plan);
  const ticket = { id: String(work.issue), title: "启动恢复", instructions: "核对启动占位恢复。",
    paths: work.files.map(file => file.path), dependsOn: [], criteria: ["AC-1"], validation };
  const batch = randomUUID();
  const quality = await reviewQuality(qualityPacket(flow, work.revision, batch, [ticket]),
    { id: batch, base: work.revision, items: [ticket] }, passingQualityReview, new AbortController().signal);
  const reference = { reportId: `${flow.id}/research`, reportVersion: 1,
    reportSha256: contentDigest("fixed report"), conclusionId: "fixed-conclusion" };
  // 固定已完成复核的任务；本用例从启动协调器开始验证两处保存的故障边界。
  const task = { task: ticket.id, dependsOn: [], status: "ready" as const, criteria: ticket.criteria,
    revision: 1, sources: [reference], conclusions: [{ ...reference, evaluationState: "evaluated" as const,
      nature: "fact" as const, judgment: "supported" as const }], waits: [] };
  const proposal: IssueProposal = { id: batch, flowId: flow.id, actor: "owner", planId: plan.id,
    version: plan.version, base: work.revision, items: [], drafts: [ticket], published: [work.issue],
    createdAt: 1, approvedAt: 2, status: "submitted", quality,
    taskEvidence: { bindings: [{ task: task.task, dependsOn: [], conclusions: [reference] }], starts: [],
      history: [{ revision: 1, at: 1, operation: "bind", tasks: [task] },
        { revision: 2, at: 2, operation: "approve", tasks: [{ ...task, approved: 1 }] }] } };
  assert.ok(activity.checkpoint<IssueProposal>("proposals").save(batch, proposalCheckpoint(proposal)));
  let proposals = new Map<string, IssueProposal>();
  let control!: TaskEvidenceControl;
  let reservationWrites = 0;
  const attach = () => {
    const checkpoint = activity.checkpoint<IssueProposal>("proposals");
    proposals = new Map(checkpoint.load(storedProposalField).map(row => [row.id, row]));
    createEvidenceControl({ proposals, current: () => true, closed: () => false,
      resume: async () => 200,
      save(row) {
        if (!checkpoint.save(row.id, proposalCheckpoint(row))) return false;
        proposals.set(row.id, row);
        reservationWrites++;
        return true;
      }, register(value) { control = value; return () => {}; } });
  };
  attach();
  let rejectWorkerSave = true;
  const openPool = () => {
    const checkpoint = activity.checkpoint<WorkerAttempt>("attempts");
    return createCodeWorkerPool({ load: checkpoint.load, save(id, row, event) {
      if (rejectWorkerSave && row.modelStarts?.length) return false;
      return checkpoint.save(id, row, event);
    } }, new Set([first.id]));
  };
  let pool = openPool();
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); activity.close(); });
  const expected = control.version(batch, work.issue);
  assert.equal(typeof expected, "string");
  assert.ok(expected);
  const guard = { version: expected,
    reserve: (id: string) => control.reserve(batch, work.issue, expected, id),
    confirm(id: string, thread: string) { assert.ok(control.confirm(batch, work.issue, expected, id, thread)); } };
  const execution = assert.rejects(pool.execute(work, stop.signal, 5000, () => {}, revalidate,
    undefined, undefined, false, guard), IssueVerificationUncertain);
  const delivery = await pool.poll({ ...first, modelStart: true }, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const offer = delivery.offer;
  assert.equal(pool.receipt(first, { id: offer.id, digest: offer.digest, at: 1, phase: "accepted" }), 200);
  const identity = { id: offer.id, digest: offer.digest, process: randomUUID(), round: 1, version: expected };
  const request: ModelStartReceipt = { ...identity, request: modelStartRequest(first.id, first.instance, identity),
    phase: "start-request", at: 2 };
  assert.equal(await pool.modelStartReceipt(first, request), 503);
  const reserved = structuredClone(proposals.get(batch)?.taskEvidence?.starts);
  assert.equal(reserved?.length, 1);
  assert.equal(control.version(batch, work.issue), false);
  assert.equal(pool.attemptsForIssue(work.repo, work.issue)[0]?.modelStarts, undefined);
  assert.throws(() => control.reserve(batch, work.issue, expected, contentDigest("another request")));
  const owner = proposals.get(batch);
  assert.ok(owner?.taskEvidence);
  const newerTask = { ...task, revision: 2, approved: 2 };
  const newer = { ...owner, taskEvidence: { ...owner.taskEvidence,
    history: [...owner.taskEvidence.history, { revision: 3, at: 3, operation: "supplement" as const, tasks: [newerTask] }] } };
  proposals.set(batch, newer);
  assert.notEqual(evidenceVersion(newer, newerTask), expected);
  assert.throws(() => control.reserve(batch, work.issue, expected, request.request));
  proposals.set(batch, owner);
  rejectWorkerSave = false;
  assert.equal(await pool.modelStartReceipt(first, request), 200);
  assert.equal(await pool.modelStartReceipt(first, request), 200);
  assert.equal(reservationWrites, 1);
  assert.deepEqual(proposals.get(batch)?.taskEvidence?.starts, reserved);
  assert.equal(pool.attemptsForIssue(work.repo, work.issue)[0]?.modelStarts?.length, 1);
  pool.close();
  await execution;
  activity.close();
  activity = openActivityStore(path);
  attach();
  pool = openPool();
  assert.deepEqual(proposals.get(batch)?.taskEvidence?.starts, reserved);
  assert.equal(await pool.modelStartReceipt(first, request), 410);
  await assert.rejects(pool.execute(work, stop.signal, 5000, () => assert.fail("未决启动不能重新派发"), revalidate,
    undefined, undefined, true, guard), IssueVerificationUncertain);
  const confirmed = { ...request, phase: "start-confirmed" as const, thread: "recovered-start" };
  assert.equal(await pool.modelStartReceipt(first, confirmed), 200);
  assert.equal(await pool.modelStartReceipt(first, confirmed), 200);
  // 生产装配通过已保存的 WorkerAttempt 确证补齐业务占位；这里执行同一对账操作。
  const savedStart = pool.attemptsForIssue(work.repo, work.issue)[0]?.modelStarts?.[0];
  assert.ok(savedStart?.thread);
  assert.ok(control.confirm(batch, work.issue, savedStart.version, savedStart.id, savedStart.thread));
  const reconciled = structuredClone(proposals.get(batch)?.taskEvidence);
  assert.ok(control.confirm(batch, work.issue, savedStart.version, savedStart.id, savedStart.thread));
  assert.deepEqual(proposals.get(batch)?.taskEvidence, reconciled);
  assert.throws(() => control.reserve(batch, work.issue, expected, request.request));
  assert.equal(control.hasCurrentStart(batch, work.issue), true);
});

test("[AC-3] [Issue #513] 两处保存之间重启保留真实业务占位，缺少 Worker 启动记录不能补发许可", async t => {
  const { checkpoint } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  let reserved = false;
  const guard = { version: digest, reserve() { reserved = true; throw Error("业务保存后进程中断"); },
    confirm() { assert.fail("没有启动记录不能确认"); } };
  const execution = assert.rejects(pool.execute(work, stop.signal, 5000, () => assert.fail("不得开工"), revalidate,
    undefined, undefined, false, guard), IssueVerificationUncertain);
  const delivery = await pool.poll({ ...first, modelStart: true }, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const offer = delivery.offer;
  assert.equal(pool.receipt(first, { id: offer.id, digest: offer.digest, at: 1, phase: "accepted" }), 200);
  const identity = { id: offer.id, digest: offer.digest, process: randomUUID(), round: 1, version: digest };
  const request: ModelStartReceipt = { ...identity, request: modelStartRequest(first.id, first.instance, identity),
    phase: "start-request", at: 2 };
  assert.equal(await pool.modelStartReceipt(first, request), 403);
  assert.equal(reserved, true);
  assert.equal(checkpoint.load()[0]?.modelStarts, undefined);
  pool.close();
  await execution;
  const restarted = createCodeWorkerPool(checkpoint, new Set([first.id]));
  t.after(restarted.close);
  assert.equal(await restarted.modelStartReceipt(first, request), 410);
  assert.equal(await restarted.modelStartReceipt(first,
    { ...request, phase: "start-confirmed", thread: "unrecorded-thread" }), 409);
  await assert.rejects(restarted.execute(work, stop.signal, 5000, () => assert.fail("不得重新派发"), revalidate,
    undefined, undefined, true, guard), IssueVerificationUncertain);
});

test("[AC-3] [Issue #513] 设备 SQLite 重启只补发已保存的线程确证，未决意图和写入失败不重放许可", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-start-journal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "device.sqlite");
  let store = openActivityStore(path);
  const hostPath = join(root, "host.sqlite");
  let hostStore = openActivityStore(hostPath);
  const allowed = new Set([first.id]);
  let pool = createCodeWorkerPool(hostStore.checkpoint<WorkerAttempt>("attempts"), allowed);
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); store.close(); hostStore.close(); });
  let reservations = 0;
  const execution = assert.rejects(pool.execute(work, stop.signal, 5000, () => {}, revalidate, undefined, undefined, false,
    { version: digest, reserve() { reservations++; }, confirm() {} }), IssueVerificationUncertain);
  const polled = await pool.poll({ ...first, modelStart: true }, stop.signal);
  assert.ok(polled.status === 200 && polled.offer);
  const offer = polled.offer;
  assert.equal(pool.receipt(first, { id: offer.id, digest: offer.digest, at: 1, phase: "accepted" }), 200);
  const sent: ModelStartReceipt[] = [];
  let disconnect = false;
  const publish = async (job: Pick<ModelStartReceipt, "id" | "digest">, detail: ReceiptContent, at: number) => {
    if (detail.phase !== "start-request" && detail.phase !== "start-confirmed") assert.fail("预期逐轮启动回执");
    const receipt = { ...job, ...detail, at };
    sent.push(receipt);
    if (disconnect) throw Error("连接中断");
    assert.equal(await pool.modelStartReceipt(first, receipt), 200);
  };
  let checkpoint = store.checkpoint<ModelStartReceipt>("model-starts");
  const journal = openModelStartJournal(checkpoint, first.id, first.instance, publish);
  const before = journal.beforeStart(offer);
  assert.ok(before);
  const confirm = await before(1);
  disconnect = true;
  await assert.rejects(confirm("saved-thread"), /连接中断/);
  const confirmed = checkpoint.load()[0];
  assert.ok(confirmed?.phase === "start-confirmed");
  assert.equal(confirmed.thread, "saved-thread");
  await assert.rejects(before(2), /连接中断/);
  assert.equal(checkpoint.load().filter(receipt => receipt.phase === "start-request").length, 1);
  const requests = sent.filter(receipt => receipt.phase === "start-request").length;
  pool.close();
  await execution;
  hostStore.close();
  hostStore = openActivityStore(hostPath);
  pool = createCodeWorkerPool(hostStore.checkpoint<WorkerAttempt>("attempts"), allowed);
  store.close();
  store = openActivityStore(path);
  checkpoint = store.checkpoint<ModelStartReceipt>("model-starts");
  disconnect = false;
  const restarted = openModelStartJournal(checkpoint, first.id, first.instance, publish);
  await restarted.recover();
  await restarted.recover();
  assert.equal(sent.filter(receipt => receipt.phase === "start-request").length, requests);
  assert.deepEqual(sent.slice(-2), [confirmed, confirmed]);
  assert.equal(checkpoint.load().length, 2);
  assert.equal(reservations, 1);
  assert.deepEqual(pool.attemptsForIssue(work.repo, work.issue)[0]?.modelStarts,
    [{ id: confirmed.request, version: digest, thread: "saved-thread" }]);
  const failedStore = openModelStartJournal({ load: checkpoint.load, save: () => false }, first.id, first.instance, publish);
  const failedStart = failedStore.beforeStart({ ...offer, id: randomUUID() });
  assert.ok(failedStart);
  const beforeFailure = sent.length;
  await assert.rejects(failedStart(1), /无法保存/);
  assert.equal(sent.length, beforeFailure);
});

test("[AC-2] [AC-3] [Issue #513] 逐轮许可幂等，未知启动跨断线和重启保留，迟到确证只对账原请求", async t => {
  const { checkpoint } = database();
  const device = { ...first, modelStart: true as const };
  const allowed = new Set([first.id]);
  let failStartSave = true;
  const pool = createCodeWorkerPool({ load: checkpoint.load, save(id, row, event) {
    if (failStartSave && row.modelStarts?.length) { failStartSave = false; return false; }
    return checkpoint.save(id, row, event);
  } }, allowed);
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const reserves: string[] = [], confirms: string[] = [];
  let current = true;
  const guard = { version: digest, reserve(request: string) {
    if (!current) throw Error("证据失效");
    if (!reserves.includes(request)) reserves.push(request);
  },
    confirm(request: string, thread: string) { confirms.push(`${request}:${thread}`); } };
  const execution = assert.rejects(pool.execute(work, stop.signal, 5000, () => {}, revalidate,
    undefined, undefined, false, guard), IssueVerificationUncertain);
  const delivery = await pool.poll(device, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest: offerDigest } = delivery.offer;
  assert.equal(pool.receipt(device, { id, digest: offerDigest, at: 100, phase: "accepted" }), 200);
  const requestFor = (round: number): ModelStartReceipt => {
    const fields = { id, digest: offerDigest, process: device.instance, round, version: guard.version };
    return { ...fields, at: 101, phase: "start-request", request: modelStartRequest(device.id, device.instance, fields) };
  };
  const firstRequest = requestFor(1);
  assert.deepEqual(readCodeReceipt(firstRequest), firstRequest);
  assert.deepEqual(fitDeviceReceipt(firstRequest, device.instance, 4096), firstRequest);
  assert.throws(() => fitDeviceReceipt(firstRequest, device.instance, 1), /超过消息上限/);
  assert.throws(() => fitDeviceReceipt({ ...firstRequest, phase: "start-confirmed", thread: "thread" }, device.instance, 1), /超过消息上限/);
  for (const change of [{ round: 0 }, { process: "invalid" }, { version: "old" }, { request: "invalid" }]) {
    assert.equal(readCodeReceipt({ ...firstRequest, ...change }), undefined);
  }
  assert.deepEqual(await Promise.all([pool.modelStartReceipt(device, firstRequest), pool.modelStartReceipt(device, firstRequest)]), [503, 503]);
  assert.equal(checkpoint.load()[0]?.modelStarts, undefined);
  assert.deepEqual(reserves, [firstRequest.request]);
  assert.equal(await pool.modelStartReceipt(device, firstRequest), 200);
  assert.deepEqual(reserves, [firstRequest.request]);
  assert.equal(await pool.modelStartReceipt(device, requestFor(2)), 409);
  assert.equal(pool.receipt(device, { id, digest: offerDigest, at: 102, phase: "started", thread: "unconfirmed" }), 409);
  const confirmed = { ...firstRequest, phase: "start-confirmed", thread: "round-one" } as const;
  assert.equal(await pool.modelStartReceipt(device, confirmed), 200);
  assert.equal(pool.receipt(device, { id, digest: offerDigest, at: 102, phase: "started", thread: confirmed.thread }), 200);
  assert.equal(await pool.modelStartReceipt(device, { ...confirmed, thread: "conflict" }), 409);
  assert.equal(await pool.modelStartReceipt(device, firstRequest), 409);
  current = false;
  const retry = requestFor(2);
  const replaced = { ...retry, process: randomUUID() };
  assert.equal(await pool.modelStartReceipt(device, { ...replaced, request: modelStartRequest(device.id, device.instance, replaced) }), 409);
  assert.equal(await pool.modelStartReceipt(device, retry), 403);
  assert.equal(reserves.length, 1);
  current = true;
  assert.equal(await pool.modelStartReceipt(device, retry), 200);
  pool.disconnect(device.id);
  pool.disconnect(device.id);
  await execution;
  assert.equal(await pool.modelStartReceipt(device, retry), 410);
  pool.close();
  const restarted = createCodeWorkerPool(checkpoint, allowed);
  t.after(restarted.close);
  assert.equal(await restarted.modelStartReceipt(device, retry), 410);
  await assert.rejects(restarted.execute(work, stop.signal, 5000, () => {}, revalidate,
    undefined, undefined, true, guard), IssueVerificationUncertain);
  assert.equal(await restarted.modelStartReceipt({ ...device, instance: second.instance },
    { ...retry, phase: "start-confirmed", thread: "retry-thread" }), 409);
  const late = { ...retry, phase: "start-confirmed", thread: "retry-thread" } as const;
  assert.equal(await restarted.modelStartReceipt(device, late), 200);
  assert.equal(await restarted.modelStartReceipt(device, late), 200);
  assert.equal(await restarted.modelStartReceipt(device, requestFor(3)), 409);
  assert.deepEqual(restarted.attemptsForIssue(work.repo, work.issue)[0]?.modelStarts, [
    { id: firstRequest.request, version: digest, thread: "round-one" },
    { id: retry.request, version: digest, thread: "retry-thread" },
  ]);
  assert.deepEqual(confirms, [`${firstRequest.request}:round-one`]);
});

test("AC-1、AC-2、AC-3 最终 tested 回执同实例原样重放返回 200，换实例返回 409，终态及两类写入保持一致", async t => {
  const { checkpoint, audit } = database();
  const testedSaves = new Map<string, number>();
  const trackedCheckpoint: Checkpoint<WorkerAttempt, BusinessEvent> = {
    load: checkpoint.load,
    save(id, row, event) {
      if (row.state === "tested") testedSaves.set(id, (testedSaves.get(id) ?? 0) + 1);
      return checkpoint.save(id, row, event);
    },
  };
  const pool = createCodeWorkerPool(trackedCheckpoint, new Set([first.id]));
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiting = pool.poll(first, signal);
  const execution = pool.execute(work, signal, 2000, () => {}, revalidate);
  const settled = assert.doesNotReject(async () => {
    assert.equal((await execution).phase, "tested");
  });
  const delivery = await waiting;
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, { id, digest, at: 101, phase: "started", thread: "terminal-replay-thread" }), 200);
  const tested = { id, digest, at: 102, phase: "tested", output: "完成", patch: contentDigest("terminal-replay-patch") } as const;
  assert.equal(pool.receipt(first, tested), 200);
  await settled;

  const terminal = checkpoint.load().find(attempt => attempt.id === id);
  assert.ok(terminal);
  assert.equal(terminal.state, "tested");
  assert.deepEqual(readCodeReceipt(tested, pool.config), tested);
  assert.equal(terminal.receipt?.codexTiming, undefined);
  const snapshot = pool.snapshot();
  const monitored = snapshot.attempts[0];
  assert.ok(monitored && snapshot.devices[0]);
  assert.equal(monitored.receipt?.codexTiming, undefined);
  assert.equal(Object.hasOwn(monitored, "instance"), false);
  assert.equal(Object.hasOwn(snapshot.devices[0], "instance"), false);
  assert.deepEqual(snapshot.codexComparisons, { unavailable: { [id]: "legacy-receipt" }, pairs: {} });
  const baseline = structuredClone(terminal);
  const assertTerminalUnchanged = () => {
    assert.deepEqual(checkpoint.load().find(attempt => attempt.id === id), baseline);
    assert.equal(testedSaves.get(id), 1);
    assert.equal(audit.filter(event => event.attemptId === id && event.kind === "remote.code"
      && (event.details as { action?: string } | undefined)?.action === "tested").length, 1);
  };
  assertTerminalUnchanged();

  await t.test("AC-2 同实例原样重放返回 200，保留完整终态及两类写入次数", () => {
    assert.equal(pool.receipt(first, tested), 200);
    assertTerminalUnchanged();
  });

  await t.test("AC-3 仅替换实例后重放返回 409，保留完整终态及两类写入次数", () => {
    assert.equal(pool.receipt({ ...first, instance: `${first.instance}-different` }, tested), 409);
    assertTerminalUnchanged();
  });
});

test("设备会话时点须匹配开工回执，落库后可回读并原样重放", async t => {
  const { checkpoint, audit } = database();
  let testedWrites = 0;
  const tracked: Checkpoint<WorkerAttempt, BusinessEvent> = {
    load: checkpoint.load,
    save(id, row, event) {
      if (row.state === "tested") testedWrites++;
      return checkpoint.save(id, row, event);
    },
  };
  const allowed = new Set([first.id]);
  const pool = createCodeWorkerPool(tracked, allowed);
  t.after(pool.close);
  const signal = new AbortController().signal;
  const execution = pool.execute(work, signal, 2000, () => {}, revalidate);
  void execution.catch(() => {});
  const delivery = await pool.poll(first, signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  const codexTiming = { attemptId: id, thread: "timed-thread", startedAt: 101, finishedAt: 120 };
  const tested = { id, digest, at: 140, phase: "tested", output: "完成", patch: contentDigest("timed-patch"), codexTiming } as const;
  const receipt = readCodeReceipt({ ...tested, futureField: true }, pool.config);
  assert.deepEqual(receipt, tested);
  assert.ok(receipt?.phase === "tested");

  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, receipt), 409);
  assert.equal(pool.receipt(first, { id, digest, at: codexTiming.startedAt, phase: "started", thread: codexTiming.thread }), 200);
  assert.equal(pool.receipt(first, { ...receipt, id: randomUUID() }), 409);
  assert.equal(pool.receipt({ ...first, instance: second.instance }, receipt), 409);

  const otherAttempt = { ...codexTiming, attemptId: randomUUID() };
  for (const timing of [otherAttempt, { ...codexTiming, finishedAt: undefined }, { ...codexTiming, finishedAt: 100 },
    { ...codexTiming, finishedAt: 141 }, { ...codexTiming, durationMs: 19 }]) {
    assert.equal(readCodeReceipt({ ...tested, codexTiming: timing }, pool.config), undefined);
  }
  for (const timing of [otherAttempt, { ...codexTiming, thread: "other-thread" }, { ...codexTiming, startedAt: 102 }]) {
    assert.equal(pool.receipt(first, { ...receipt, codexTiming: timing }), 422);
  }
  const failed = { id, digest, at: 140, phase: "failed" } as const;
  assert.deepEqual(readCodeReceipt({ ...failed, codexTiming }, pool.config), failed);
  assert.equal(checkpoint.load()[0]?.state, "started");
  assert.equal(testedWrites, 0);

  assert.equal(pool.receipt(first, receipt), 200);
  assert.deepEqual(await execution, receipt);
  assert.deepEqual(checkpoint.load()[0]?.receipt?.codexTiming, codexTiming);
  assert.deepEqual(pool.snapshot().attempts[0]?.receipt?.codexTiming, codexTiming);
  const saved = structuredClone(checkpoint.load()[0]);
  const { codexTiming: _timing, ...withoutTiming } = receipt;
  assert.ok(saved?.receipt);
  assert.equal(saved.receipt.digest, contentDigest(JSON.stringify(withoutTiming)));
  assert.equal(pool.receipt(first, receipt), 200);
  assert.equal(pool.receipt(first, withoutTiming), 200);
  assert.equal(pool.receipt(first, { ...receipt, codexTiming: { ...codexTiming, finishedAt: 121 } }), 409);
  pool.close();

  const restarted = createCodeWorkerPool(tracked, allowed);
  t.after(restarted.close);
  assert.deepEqual(restarted.snapshot().attempts[0]?.receipt?.codexTiming, codexTiming);
  assert.equal(restarted.receipt(first, receipt), 200);
  assert.deepEqual(checkpoint.load()[0], saved);

  const old = database().checkpoint;
  const { codexTiming: _storedTiming, ...oldReceipt } = saved.receipt;
  assert.equal(old.save(id, { ...saved, receipt: oldReceipt }), true);
  const upgraded = createCodeWorkerPool(old, allowed);
  t.after(upgraded.close);
  assert.equal(upgraded.receipt(first, receipt), 200);
  assert.deepEqual(old.load()[0]?.receipt, oldReceipt);

  assert.equal(testedWrites, 1);
  assert.equal(audit.filter(event => event.attemptId === id
    && (event.details as { action?: string } | undefined)?.action === "tested").length, 1);
});

test("#165 AC-1 AC-2 AC-3 首次开工通知失败后重放补偿并完成 tested", async t => {
  const { checkpoint, audit } = database();
  const startedSaves = new Map<string, number>();
  const trackedCheckpoint: Checkpoint<WorkerAttempt, BusinessEvent> = {
    load: checkpoint.load,
    save(...args: Parameters<typeof checkpoint.save>) {
      const [id, row] = args;
      const saved = checkpoint.save(...args);
      if (saved && row.state === "started") startedSaves.set(id, (startedSaves.get(id) ?? 0) + 1);
      return saved;
    },
  };
  const pool = createCodeWorkerPool(trackedCheckpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });

  const expectedError = Error("模拟首次开工通知失败");
  let notificationAttempts = 0;
  const successfulThreads: string[] = [];
  const execution = pool.execute(work, stop.signal, 2000, thread => {
    notificationAttempts++;
    if (notificationAttempts === 1) throw expectedError;
    successfulThreads.push(thread);
  }, revalidate);
  void execution.catch(() => {});

  const delivery = await pool.poll(first, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  const started = { id, digest, at: 101, phase: "started", thread: "start-notification-replay-thread" } as const;
  const assertStarted = (expectedAttempts: number, expectedThreads: string[]) => {
    assert.equal(checkpoint.load().find(attempt => attempt.id === id)?.state, "started");
    assert.equal(startedSaves.get(id), 1);
    assert.equal(audit.filter(event => event.attemptId === id && event.kind === "remote.code"
      && (event.details as { action?: string } | undefined)?.action === "started").length, 1);
    assert.equal(notificationAttempts, expectedAttempts);
    assert.deepEqual(successfulThreads, expectedThreads);
  };

  assert.throws(() => pool.receipt(first, started), (error: unknown) => error === expectedError);
  assertStarted(1, []);

  assert.equal(pool.receipt(first, started), 200);
  assertStarted(2, [started.thread]);

  assert.equal(pool.receipt(first, started), 200);
  assertStarted(2, [started.thread]);

  assert.equal(pool.receipt(first, { id, digest, at: 102, phase: "tested",
    output: "完成", patch: contentDigest("start-notification-replay-patch") }), 200);
  assert.equal((await execution).phase, "tested");
});

test("主机将两张同时可做的工单推给不同设备，拒绝跨设备回执并记录开工与测试", async t => {
  const { checkpoint, audit } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id, second.id]));
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waitFirst = pool.poll(first, signal);
  const waitSecond = pool.poll(second, signal);
  const threads: string[] = [];
  const executeFirst = pool.execute(work, signal, 1000, thread => threads.push(thread), revalidate);
  const executeSecond = pool.execute({ ...work, issue: 11 }, signal, 1000, thread => threads.push(thread), revalidate);
  const pair = await Promise.all([waitFirst, waitSecond]);
  const offers: CodeOffer[] = pair.flatMap(item => item.status === 200 && item.offer ? [item.offer] : []);
  assert.deepEqual(offers.map(offer => offer.work.issue), [10, 11]);
  const [offerA, offerB] = offers;
  assert.ok(offerA && offerB);
  assert.equal(readCodeOffer({ ...offerA, work: { ...work, revision: "c".repeat(40) } }), undefined);
  for (const [index, offer] of offers.entries()) {
    const [device, other] = index === 0 ? [first, second] : [second, first];
    const receipt = { id: offer.id, digest: offer.digest, at: 100 };
    assert.equal(pool.receipt(other, { ...receipt, phase: "accepted" }), 409);
    assert.equal(pool.receipt(device, { ...receipt, phase: "started", thread: "early" }), 409);
    assert.equal(pool.receipt(device, { ...receipt, phase: "accepted" }), 200);
    assert.equal(pool.receipt(device, { ...receipt, phase: "accepted" }), 200);
    assert.equal(pool.receipt(device, { ...receipt, phase: "started", thread: `thread-${index}` }), 200);
    assert.equal(pool.receipt(device, { ...receipt, phase: "tested", output: "{}", patch: digest }), 200);
  }
  assert.deepEqual((await Promise.all([executeFirst, executeSecond])).map(result => result.phase), ["tested", "tested"]);
  assert.deepEqual(threads, ["thread-0", "thread-1"]);
  assert.deepEqual(pool.snapshot().devices.map(device => [device.id, device.count]), [[first.id, 0], [second.id, 0]]);
  assert.deepEqual(audit.map(event => (event.details as { action: string }).action),
    ["offered", "offered", "accepted", "started", "tested", "accepted", "started", "tested"]);
  assert.ok(!JSON.stringify(audit).includes('"output"'));
});

test("AC-3 同一设备并发重取只复核一次，改派后两个请求均收不到工单", async t => {
  const config = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_WAIT_MS: "100" });
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id]), config);
  const stop = new AbortController();
  let releaseReview!: () => void;
  const reviewGate = new Promise<void>(resolve => { releaseReview = resolve; });
  t.after(() => { releaseReview(); stop.abort(); pool.close(); });

  let reviews = 0;
  let assignee = "alice";
  const execution = pool.execute(work, stop.signal, 5000, () => {}, async () => {
    reviews++;
    if (reviews > 1) await reviewGate;
    if (assignee !== "alice") throw new IssueVerificationUncertain("needs-reconciliation");
  });
  const stopped = assert.rejects(execution, { reason: "needs-reconciliation" });
  const initial = await pool.poll(first, stop.signal);
  assert.ok(initial.status === 200 && initial.offer);
  assert.equal(reviews, 1);

  const replay = pool.poll(first, stop.signal);
  assert.equal(reviews, 2);
  const duplicate = pool.poll(first, stop.signal);
  assignee = "bob";
  releaseReview();

  const results = await Promise.all([replay, duplicate]);
  assert.equal(reviews, 2);
  assert.deepEqual(results, [{ status: 200, offer: null }, { status: 409 }]);
  stop.abort();
  await stopped;
});

test("断线后只向原设备重发未确认工单，主机重启后不把状态未明的工单交给其他设备", async t => {
  const { checkpoint, audit } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id, second.id]));
  t.after(pool.close);
  const signal = new AbortController().signal;
  const waiter = pool.poll(first, signal);
  const pending = assert.rejects(pool.execute(work, signal, 1000, () => {}, revalidate), { reason: "needs-reconciliation" });
  const delivery = await waiter;
  assert.ok(delivery.status === 200 && delivery.offer);
  const { id, digest } = delivery.offer;
  const replay = await pool.poll(first, signal);
  assert.deepEqual(replay, delivery);
  assert.equal(pool.receipt(first, { id, digest, at: 100, phase: "accepted" }), 200);
  pool.close();
  await pending;
  const restarted = createCodeWorkerPool(checkpoint, new Set([first.id, second.id]));
  t.after(restarted.close);
  // 接收记录可能已落库但设备没拿到应答。租约结束后不能靠原回执继续开工。
  assert.equal(restarted.receipt(first, { id, digest, at: 100, phase: "accepted" }), 410);
  assert.equal(restarted.receipt(first, { id, digest, at: 101, phase: "started", thread: "stale" }), 410);
  assert.equal(restarted.snapshot().attempts[0]?.state, "interrupted");
  assert.equal(restarted.attemptsForIssue(work.repo, work.issue)[0]?.awaitingOutcome, "accepted");
  await assert.rejects(restarted.execute(work, signal, 1000, () => {}, revalidate,
    undefined, undefined, true), IssueVerificationUncertain);
  const late = { id, digest, at: 103, phase: "interrupted" as const };
  assert.equal(restarted.receipt(first, late), 410);
  assert.equal(restarted.receipt(first, late), 410);
  assert.equal(restarted.receipt(first, { ...late, at: 104 }), 410);
  const settled = restarted.attemptsForIssue(work.repo, work.issue)[0];
  assert.equal(settled?.lateOutcome?.at, 103);
  assert.equal(settled?.awaitingOutcome, undefined);
  assert.equal(settled?.lateOutcome?.phase, "interrupted");
  assert.equal(restarted.confirmedInterruption(work), undefined);
  assert.equal(audit.filter(event => (event.details as { action: string }).action === "offered").length, 1);
});
