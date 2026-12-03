import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, type IssueDetail, type IssuePull } from "../src/connections/issue-tracker.mts";
import { IssueDeviceUnavailable } from "../src/delivery/execution-contracts.mts";
import { checkoutReviewedIssueBase, createIssueDeveloper, IssueDeliveryFailed, IssueDeliverySourcesChanged } from "../src/execution/issue-delivery.mts";
import { createCodeWorkerPool, type CodeWorkerPool, type WorkerAttempt } from "../src/execution/code-worker-pool.mts";
import { createDispatchMonitor } from "../src/execution/dispatch-monitor.mts";
import { IssueVerificationUncertain } from "../src/execution/issue-verification.mts";
import { codeReviewOptions, createLocalDispatch, type Run } from "../src/execution/local-dispatch.mts";
import { contentDigest, type CodeOffer, type CodeWork } from "../src/execution/code-worker-protocol.mts";
import { currentDevelopmentPlan } from "../src/planning/conversation-flow.mts";
import { qualityPacket, reviewQuality, type QualityTicket } from "../src/planning/dispatch-quality.mts";
import { createConversationDelivery, type IssueProposal } from "../src/workbench/conversation-delivery.mts";
import { createIssueDispatch, type Claim, type IssueDeliveryOptions } from "../src/workbench/issue-dispatch.mts";
import { deviceWaitBinding } from "../src/delivery/device-wait.mts";
import { createPlannedIssuePublication } from "../src/workbench/planned-issue-publication.mts";
import type { Checkpoint } from "../src/audit/activity-store.mts";
import { passingQualityReview, readyQualityFlow, validation } from "./fixtures/planning-quality.mts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const base = "a".repeat(40), mergedHead = "b".repeat(40), revision = "c".repeat(40);
const source = "src/upstream.mts", files = [1, 2, 3, 4].map(n => `src/main${n}.mts`);
const testFiles = ["tests/main.test.mts", "tests/other.test.mts"];
function memory<T extends object>(rows = new Map<string, T>()): Checkpoint<T> {
  return { load: () => structuredClone([...rows.values()]), save(key, value) { rows.set(key, structuredClone(value)); return true; } };
}

test("已修订工单的每个明确失败回执仅续派一次，保留原 4+2 文件授权", async t => {
  for (const deviceMode of [false, true]) for (const scenario of ["success", "fails-again", "no-request", "old-request", "wrong-revision", "wrong-version", "wrong-issue",
    "wrong-owner", "wrong-parent", "wrong-amendment", "scope-revoked", "review-blocked", "review-transient", "offer-save-failed",
    "consumed-receipt", "unknown-lineage", "wrong-offer", "local-mode"] as const) {
    if (!deviceMode && scenario === "wrong-offer") continue;
    await t.test(`${deviceMode ? "设备等待标记" : "旧记录"}/${scenario}`, async () => {
    const flow = await readyQualityFlow();
    flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
    const plan = currentDevelopmentPlan(flow);
    assert.ok(plan);
    const drafts: QualityTicket[] = [
      { id: "T1", title: "上游", instructions: "上游", paths: [source], criteria: ["AC-1"], dependsOn: [], validation },
      { id: "T2", title: "下游", instructions: "下游", paths: files, sources: [source], criteria: ["AC-1"], dependsOn: ["T1"], validation },
    ];
    const quality = await reviewQuality(qualityPacket(flow, base, id(1), drafts),
      { id: id(1), base, items: drafts, sourceHandoff: true }, passingQualityReview, new AbortController().signal);
    const binding = { policy: quality.policy, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest };
    const merged: IssuePull = { number: 10, url: "https://github.com/a/b/pull/10", state: "MERGED", head: mergedHead,
      mergeCommit: mergedHead, baseName: "main", ci: "SUCCESS" };
    const parent: IssueDetail = { number: 1, title: "上游", body: "上游", url: "https://github.com/a/b/issues/1", state: "CLOSED", assignees: ["member"], pulls: [merged] };
    const child: IssueDetail = { ...parent, number: 2, title: "下游", body: "下游", state: "OPEN", pulls: [] };
    const approval = (issue: IssueDetail) => ({ flowId: flow.id, planId: plan.id, version: plan.version, quality: binding, issueRevision: issueRevision(issue) });
    const shared = { requestId: id(1), claimedBy: "member", account: "member", syncedAt: 0 };
    const amendment = { id: id(3), flowId: flow.id, actor: "member", requestId: id(1), issue: 2, version: plan.version,
      issueRevision: issueRevision(child), attemptId: id(2), blockedRevision: "d".repeat(40), revision, testFiles, validation, approvedAt: 1 };
    const records = new Map<string, Claim>([
      ["1", { ...parent, ...shared, phase: "submitted", approval: approval(parent), target: { branch: "feat/parent", head: mergedHead },
        pull: merged, delivery: { baseRevision: base, files: [source], dependsOn: [], instructions: "上游" } }],
      ["2", { ...child, ...shared, phase: "deliveryFailed", approval: approval(child), retryCount: 1,
        retriedWorkerAttempt: id(2), recoveryDispatchAttempt: scenario === "unknown-lineage" ? id(99) : id(4),
        failure: { stage: "device", reason: "device-failed", workerStage: "patch" },
        sourceRefresh: { revision, state: "passed", amendmentId: scenario === "wrong-amendment" ? id(99) : amendment.id, woken: true },
        ...(scenario === "review-blocked" ? { handoffReleaseNotRequired: true } : {}),
        prePrAmendments: [amendment], ...(scenario === "consumed-receipt" ? { recoveredWorkerAttempts: [id(4)] } : {}),
        delivery: { baseRevision: base, files, dependsOn: [1], instructions: "下游", sourcePaths: [source], sourceFrom: [{ issue: 1, path: source }] } }],
    ]);
    if (deviceMode) {
      const claim = records.get("2");
      assert.ok(claim);
      claim.deviceWait = { version: 1, binding: deviceWaitBinding("a/b", claim), offered: scenario === "wrong-offer" ? id(99) : id(4) };
    }
    const original = structuredClone(records.get("2"));
    const proposals = new Map<string, IssueProposal>([[id(1), { id: id(1), flowId: flow.id, actor: "member", planId: plan.id, version: plan.version,
      base, items: [], drafts, published: [1, 2], sourceHandoff: true, quality, status: "submitted", approvedAt: 1, createdAt: 0 }]]);
    let latestAttempt = id(4), starts = 0, publications = 0, reviews = 0, reviewTransient = scenario === "review-transient";
    let refuseOfferSave = scenario === "offer-save-failed";
    const events: string[] = [];
    const childPull: IssuePull = { number: 11, url: "https://github.com/a/b/pull/11", state: "OPEN", head: "e".repeat(40), baseName: "main" };
    const tracker: DeliveryTracker = { repo: "a/b", account: async () => "member", assign: async () => assert.fail("不重新认领"), candidates: async () => [],
      read: async n => n === 1 ? parent : { ...child, ...(scenario === "wrong-issue" ? { body: "未批准需求" } : {}),
        ...(scenario === "wrong-owner" ? { assignees: ["other"] } : {}), pulls: publications ? [childPull] : [] },
      delivery: { checkout: async () => assert.fail("调度夹具"),
        find: async branch => branch === "feat/parent" ? { ...merged, ...(scenario === "wrong-parent" ? { head: base } : {}) } : publications ? childPull : undefined,
        publish: async () => { publications++; return childPull; } } };
    const requested = { issue: 2, requestId: id(1), version: scenario === "wrong-version" ? 99 : plan.version,
      issueRevision: issueRevision(child), revision: scenario === "wrong-revision" ? "f".repeat(40) : revision,
      attemptId: scenario === "old-request" ? id(2) : id(4), requireAmendment: true as const };
    const recoveryRequests = new Set(scenario === "no-request" ? [] : [requested.attemptId]);
    for (let restart = 0; restart < 3; restart++) {
      let conversation: ReturnType<typeof createConversationDelivery>;
      const options: IssueDeliveryOptions = { specs: new Map(), pollMs: 60_000, conversation: true, requireQuality: true,
        ...(scenario === "local-mode" ? { executionMode: "local" as const, hasAnyWorkerAttempt: () => true }
          : deviceMode ? { executionMode: "device" as const, hasAnyWorkerAttempt: () => true } : {}),
        sourceRefresh: requested, recoverDeviceTestAttempts: recoveryRequests, hasWorkerAttempt: () => true,
        failedWorkerAttempt: () => ({ id: latestAttempt, failureStage: "patch" }),
        reviewScopeCurrent: c => scenario !== "scope-revoked" && !!conversation?.reviewScope(c, flow),
        reviewSourceHandoff: (c, proof, sources, signal) => conversation.reviewHandoff(c, flow, proof, sources, signal),
        async prepare({ spec, sourceHandoff, revalidateWorker, workerOffered, branch, previousFailure, requireDevice }, connected, signal) {
          assert.notEqual(scenario, "local-mode", "已有设备回执不能改由本机重跑");
          assert.equal(requireDevice, true);
          assert.ok(sourceHandoff);
          assert.equal(sourceHandoff.refreshRevision, revision);
          assert.equal(sourceHandoff.reuseApprovedRevision, true);
          assert.deepEqual(spec.files, [...files, ...testFiles]);
          assert.equal(previousFailure?.workerStage, "patch");
          const producers = await sourceHandoff.current("main", signal);
          await sourceHandoff.review({ original: base, execution: revision, producers, changedPaths: [source], blobs: [], refreshed: true },
            Object.fromEntries([...files, ...testFiles, source].map(path => [path, "已批准源码"])), signal);
          await revalidateWorker?.(signal);
          sourceHandoff.ready();
          assert.equal(records.get("2")?.phase, deviceMode ? "waitingDevice" : "developing");
          await revalidateWorker?.(signal);
          const offered = id(5 + starts);
          workerOffered?.(offered);
          if (deviceMode) {
            assert.equal(records.get("2")?.phase, "deviceOffered");
            assert.equal(records.get("2")?.deviceWait?.offered, offered);
            assert.equal(records.get("2")?.pendingWorkerAttempt, undefined);
            connected(`thread-${offered}`);
            assert.equal(records.get("2")?.phase, "developing");
          }
          latestAttempt = offered;
          starts++;
          if (scenario === "fails-again") throw new IssueDeliveryFailed({ stage: "device", reason: "device-failed", workerStage: "patch" });
          return { workspace: "fixture", branch, base: "main", head: childPull.head as string, executionRevision: revision };
        } };
      const dispatch = createIssueDispatch(tracker, { load: memory(records).load, save(key, value, event) {
        const action = (event?.details as { action?: string } | undefined)?.action;
        if (action === "worker-redispatched" && refuseOfferSave) { refuseOfferSave = false; return false; }
        if (action) events.push(action);
        return memory(records).save(key, value);
      } }, async () => assert.fail("不改走只读核验"), () => true, 2, new Map(), options, false,
        () => assert.fail("显式失败恢复沿用自己的派发入口"));
      conversation = createConversationDelivery(dispatch, memory(proposals), async () => [], passingQualityReview, async () => ({}), {
        draft: async () => assert.fail("不改原草稿"), publish: createPlannedIssuePublication(memory()), connection: () => tracker,
        sourceReview: { concurrency: 1, reviewer: async packet => {
          reviews++;
          if (reviewTransient) { reviewTransient = false; throw new IssueDeliverySourcesChanged(); }
          assert.equal(packet.revision, revision);
          assert.deepEqual(packet.ticket.paths, [...files, ...testFiles]);
          return JSON.stringify({ status: scenario === "review-blocked" ? "block" : "pass", summary: "复核固定授权",
            evidence: [source, ...testFiles].map(path => ({ ref: `repo:${path}`, quote: "已批准源码" })) });
        } },
      });
      try {
        for (let n = 0; n < 3; n++) { await dispatch.refresh(); await setImmediate(); }
        const shown = dispatch.snapshot(false).items.find(item => item.number === 2);
        assert.ok(shown);
        assert.equal(Object.hasOwn(shown, "recoveredWorkerAttempts"), false, "内部消费清单不进入公开快照");
        if (scenario === "review-blocked") {
          assert.equal(records.get("2")?.handoffReleaseNotRequired, undefined);
          const ownerView = dispatch.snapshot(false, "member").items.find(item => item.number === 2);
          assert.ok(ownerView && "handoffReleasePending" in ownerView && ownerView.handoffReleasePending);
        }
        if (starts) assert.equal("retryCount" in shown ? shown.retryCount : undefined, 1 + starts, "界面仍能读取准确的累计次数");
      }
      finally { await conversation.close(); await dispatch.close(); }
      if (scenario === "fails-again" && restart === 1) {
        assert.equal(starts, 1, "再次失败不会凭旧恢复配置自动重跑");
        requested.attemptId = latestAttempt;
        recoveryRequests.add(latestAttempt);
      }
    }
    const expected = ["success", "review-transient", "offer-save-failed"].includes(scenario) ? 1 : scenario === "fails-again" ? 2 : 0;
    assert.equal(starts, expected);
    assert.equal(publications, scenario === "fails-again" ? 0 : expected);
    assert.equal(events.filter(action => action === "worker-redispatched").length, expected);
    assert.deepEqual(records.get("2")?.approval, original?.approval);
    assert.deepEqual(records.get("2")?.delivery, original?.delivery);
    assert.deepEqual(records.get("2")?.prePrAmendments, [amendment]);
    if (scenario === "local-mode") {
      assert.equal(records.get("2")?.phase, "uncertain");
      assert.equal(records.get("2")?.retryCount, 1);
      assert.equal(records.get("2")?.recoveryDispatchAttempt, original?.recoveryDispatchAttempt);
      assert.equal(records.get("2")?.pendingWorkerAttempt, original?.pendingWorkerAttempt);
      assert.equal(events.filter(action => action === "worker-recovery-device-required").length, 1);
      assert.equal(events.filter(action => action === "worker-retry-queued" || action === "worker-retry-resumed").length, 0);
      assert.equal(reviews, 0);
    }
    if (expected) {
      assert.ok(reviews >= expected);
      assert.equal(records.get("2")?.retryCount, 1 + expected);
      assert.deepEqual(records.get("2")?.recoveredWorkerAttempts, expected === 2 ? [id(2), id(4), id(5)] : [id(2), id(4)]);
      assert.equal(records.get("2")?.pendingWorkerAttempt, undefined);
    }
    });
  }
});

const queueRepo = "a/b";
const queueOwner = "member";
const workerTimeout = 5_000;
const fileFor = (number: number) => `src/queue-${number}.mts`;
const fileText = "export const ready = false;\n";
type QueueDevice = Parameters<CodeWorkerPool["poll"]>[0];
type QueuePrepare = Parameters<IssueDeliveryOptions["prepare"]>[0];

function queueDevice(id: string, overrides: Partial<QueueDevice> = {}): QueueDevice {
  return { id, instance: id, name: id, repo: queueRepo, slots: 1, ready: true, ...overrides };
}

async function nextOffer(poll: ReturnType<CodeWorkerPool["poll"]>) {
  const response = await poll;
  assert.ok(response.status === 200 && response.offer, "设备应收到工单");
  return response.offer;
}

async function acceptOffer(workers: CodeWorkerPool, device: QueueDevice, offer: CodeOffer) {
  const receipt = { id: offer.id, digest: offer.digest, at: 1, phase: "accepted" } as const;
  const status = await workers.revalidateAcceptance(device, receipt);
  return status === 200 ? workers.receipt(device, receipt) : status;
}

function finishOffer(workers: CodeWorkerPool, device: QueueDevice, offer: CodeOffer) {
  const receipt = { id: offer.id, digest: offer.digest };
  assert.equal(workers.receipt(device, { ...receipt, at: 2, phase: "started", thread: `thread-${offer.id}` }), 200);
  const output = JSON.stringify({ report: "测试候选补丁", edits: [{ path: fileFor(offer.work.issue), before: "false", after: "true" }] });
  assert.equal(workers.receipt(device, { ...receipt, at: 3, phase: "tested", patch: contentDigest(output), output }), 200);
}

async function queueFixture(numbers: number[], baseRevision = base) {
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: baseRevision, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const planVersion = plan.version;
  const drafts: QualityTicket[] = [1, 2, 3].map(number => ({ id: `T${number}`, title: `工单 ${number}`, instructions: `开发 ${number}`,
    paths: [fileFor(number)], criteria: ["AC-1"], dependsOn: [], validation }));
  const quality = await reviewQuality(qualityPacket(flow, baseRevision, id(1), drafts),
    { id: id(1), base: baseRevision, items: drafts }, passingQualityReview, new AbortController().signal);
  const binding = { policy: quality.policy, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest };
  const issues = new Map<number, IssueDetail>([1, 2, 3].map(number => [number, {
    number, title: `工单 ${number}`, body: `开发 ${number}`, url: `https://github.com/${queueRepo}/issues/${number}`,
    state: "OPEN", assignees: [queueOwner], pulls: [],
  }]));
  const read = (number: number) => {
    const issue = issues.get(number);
    assert.ok(issue);
    return issue;
  };
  const claim = (number: number): Claim => ({ ...read(number), requestId: id(1), claimedBy: queueOwner, account: queueOwner, syncedAt: 0,
    phase: "waiting", approval: { flowId: flow.id, planId: plan.id, version: plan.version, quality: binding, issueRevision: issueRevision(read(number)) },
    delivery: { baseRevision, files: [fileFor(number)], dependsOn: [], instructions: `开发 ${number}` } });
  const claims = new Map(numbers.map(number => [String(number), claim(number)]));
  const attempts = new Map<string, WorkerAttempt>();
  const accepted: string[] = [];
  const waiting: number[] = [];
  const writes: number[] = [];
  const grants = new Map<string, ReadonlySet<number>>([["a", new Set([1])], ["b", new Set([2])]]);
  const tracker: DeliveryTracker = { repo: queueRepo, account: async () => queueOwner, candidates: async () => [],
    read: async number => read(number), assign: async () => assert.fail("已认领工单无需写入负责人"),
    delivery: { checkout: async () => assert.fail("由测试 prepare 提供固定源码"),
      find: async (_branch, head, number) => [...issues.values()].flatMap(issue => issue.pulls)
        .find(pull => pull.head === head && (number === undefined || pull.number === number)),
      publish: async prepared => {
        writes.push(prepared.issue);
        const pull: IssuePull = { number: prepared.issue + 10, url: `https://github.com/${queueRepo}/pull/${prepared.issue + 10}`,
          head: prepared.head, state: "OPEN", baseName: "main" };
        issues.set(prepared.issue, { ...read(prepared.issue), pulls: [pull] });
        return pull;
      } } };
  function work(number: number, executionRevision = baseRevision, upstream: string[] = []): CodeWork {
    return { repo: queueRepo, issue: number, issueRevision: issueRevision(read(number)), revision: executionRevision, upstream,
      plan: { flowId: flow.id, version: planVersion, flowDigest: binding.flowDigest, batchDigest: binding.batchDigest },
      files: [{ path: fileFor(number), sha256: contentDigest(fileText), bytes: Buffer.byteLength(fileText) }],
      instructions: `开发 ${number}`, context: JSON.stringify({ editableFiles: [{ path: fileFor(number), text: fileText }], readOnlySources: {} }) };
  }
  function open(options: { query?: boolean; delivery?: Partial<IssueDeliveryOptions>; beforeExecute?: (issue: number) => Promise<void>;
    beforeOffer?: (issue: number) => Promise<void>; retainedArtifactOnDeferral?: string; rejectCleanupAudit?: boolean;
    checkout?: (request: QueuePrepare) => Promise<string> } = {}) {
    const workers = createCodeWorkerPool({ load: memory(attempts).load, save(key, row) {
      if (row.state === "accepted") accepted.push(row.id);
      return memory(attempts).save(key, row);
    } }, new Set(grants.keys()), undefined, Date.now, undefined,
    (device, repo, number, flowId) => repo === queueRepo && flowId === flow.id && grants.get(device)?.has(number) === true);
    const prepares: number[] = [];
    const starts: string[] = [];
    const cleanupFailures: { subject: string | undefined; artifact: string | undefined }[] = [];
    const dispatch = createIssueDispatch(tracker, { load: memory(claims).load, save(key, row, event) {
      if ((event?.details as { action?: string } | undefined)?.action === "waiting-device") waiting.push(row.number);
      return memory(claims).save(key, row);
    } }, async () => assert.fail("已认领工单走交付流程"), event => {
      const details = event.details as { action?: string; artifact?: string } | undefined;
      if (details?.action === "device-wait-cleanup-failed") {
        cleanupFailures.push({ subject: event.subject, artifact: details.artifact });
        return !options.rejectCleanupAudit;
      }
      return true;
    }, 1, new Map(), {
      specs: new Map(), executionMode: "device", pollMs: 60_000, conversation: true, requireQuality: true,
      hasWorkerAttempt: workers.hasAttempt, hasAnyWorkerAttempt: workers.hasAnyAttempt,
      async prepare(request, connected, signal) {
        const { number, spec, branch, upstream, workerProof, workerOffered, deferIfNoDevice, revalidateWorker } = request;
        prepares.push(number);
        await options.beforeExecute?.(number);
        const executionRevision = options.checkout ? await options.checkout(request) : baseRevision;
        assert.ok(workerProof && revalidateWorker);
        const codeWork = { ...work(number, executionRevision, upstream), ...workerProof, instructions: spec.instructions };
        const result = await workers.execute(codeWork, signal, workerTimeout, thread => {
          connected(thread);
          starts.push(thread);
        }, async currentSignal => {
          await revalidateWorker(currentSignal);
          await options.beforeOffer?.(number);
        }, undefined, workerOffered, deferIfNoDevice).catch((error: unknown) => {
          if (error instanceof IssueDeviceUnavailable && options.retainedArtifactOnDeferral) {
            throw new IssueDeviceUnavailable(error.requiredFileBytes, options.retainedArtifactOnDeferral);
          }
          throw error;
        });
        assert.equal(result.phase, "tested");
        return { workspace: "fixture", branch, base: "main", head: revision, executionRevision };
      }, ...options.delivery,
    }, false, options.query === false ? undefined : workers.hasAvailableDevice);
    return { workers, dispatch, prepares, starts, cleanupFailures, async close() { workers.close(); await dispatch.close(); } };
  }
  return { flow, claim, claims, issues, attempts, accepted, waiting, writes, grants, work, open };
}

async function occupyWorker(workers: CodeWorkerPool, device: QueueDevice, work: CodeWork) {
  const signal = AbortSignal.timeout(workerTimeout);
  const poll = workers.poll(device, signal);
  const result = workers.execute(work, signal, workerTimeout, () => undefined, async () => undefined).catch(() => undefined);
  const offer = await nextOffer(poll);
  assert.equal(await acceptOffer(workers, device, offer), 200);
  return { offer, result };
}

test("AC-1、AC-2 单执行位跳过等待中的 A，重启及回执重放保留 A 的一次派发", async t => {
  for (const numbers of [[2], [1, 2]]) {
    await t.test(numbers.length === 1 ? "仅有 B" : "A 排在 B 前面", async () => {
      const fixture = await queueFixture(numbers);
      const a = queueDevice("a"), b = queueDevice("b");
      const original = fixture.claims.get("1");
      let session = fixture.open();
      try {
        const poll = session.workers.poll(b, AbortSignal.timeout(workerTimeout));
        await session.dispatch.refresh();
        const offer = await nextOffer(poll);
        assert.deepEqual(session.prepares, [2]);
        assert.deepEqual(offer.work, fixture.work(2));
        assert.equal(fixture.attempts.get(offer.id)?.device, b.id);
        assert.equal(fixture.attempts.size, 1);
        assert.deepEqual(fixture.writes, []);
        const saved = fixture.claims.get("1");
        if (original) {
          assert.ok(saved?.deviceWait);
          assert.equal(saved.phase, "waitingDevice");
          assert.deepEqual(saved.deviceWait, { version: 1, binding: deviceWaitBinding(queueRepo, original) });
          await session.dispatch.refresh();
          await session.dispatch.refresh();
          assert.deepEqual(session.prepares, [2]);
          assert.deepEqual(fixture.waiting, [1]);
        }
        assert.equal(await acceptOffer(session.workers, b, offer), 200);
        finishOffer(session.workers, b, offer);
        await setImmediate();
        assert.deepEqual(fixture.writes, [2]);
        if (!original || !saved) return;

        await session.close();
        session = fixture.open();
        await session.dispatch.refresh();
        const restored = fixture.claims.get("1");
        assert.ok(restored);
        assert.equal(restored.phase, "waitingDevice");
        assert.equal(restored.account, original.account);
        assert.equal(restored.claimedBy, original.claimedBy);
        assert.deepEqual(restored.approval, original.approval);
        assert.deepEqual(restored.delivery, original.delivery);
        assert.deepEqual(restored.deviceWait, saved.deviceWait);
        assert.deepEqual(session.prepares, []);

        const laterPoll = session.workers.poll(a, AbortSignal.timeout(workerTimeout));
        await session.dispatch.refresh();
        const laterOffer = await nextOffer(laterPoll);
        assert.deepEqual(laterOffer.work, fixture.work(1));
        assert.deepEqual(session.prepares, [1]);
        assert.equal(fixture.claims.get("1")?.deviceWait?.offered, laterOffer.id);
        const replay = await nextOffer(session.workers.poll(a, AbortSignal.timeout(workerTimeout)));
        assert.deepEqual(replay, laterOffer);
        assert.equal(await acceptOffer(session.workers, a, replay), 200);
        assert.equal(await acceptOffer(session.workers, a, replay), 200);
        const repeat = new AbortController();
        const repeatedPoll = session.workers.poll(a, repeat.signal);
        await session.dispatch.refresh();
        repeat.abort();
        assert.deepEqual(await repeatedPoll, { status: 200, offer: null });

        await session.close();
        session = fixture.open();
        const afterRestart = new AbortController();
        const restartedPoll = session.workers.poll(a, afterRestart.signal);
        await session.dispatch.refresh();
        afterRestart.abort();
        assert.deepEqual(await restartedPoll, { status: 200, offer: null });
        assert.equal(await acceptOffer(session.workers, a, replay), 410);
        assert.deepEqual([...fixture.attempts.values()].filter(row => row.issue === 1).map(row => row.id), [laterOffer.id]);
        assert.deepEqual(fixture.accepted, [offer.id, laterOffer.id]);
        assert.deepEqual(session.prepares, []);
        assert.deepEqual(fixture.writes, [2]);
      } finally { await session.close(); }
    });
  }
});

test("AC-3 预检、最终选机和受理各自核对当前设备资格", async t => {
  for (const scenario of ["not-ready", "wrong-repo", "not-permitted", "full", "slot-taken", "file-too-large", "device-revoked", "issue-reassigned"]) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([1]);
      const a = queueDevice(scenario === "not-permitted" ? "b" : "a", {
        ready: scenario !== "not-ready", repo: scenario === "wrong-repo" ? "a/other" : queueRepo,
        ...(scenario === "file-too-large" ? { editFileBytes: 1 } : {}),
      });
      if (scenario === "full" || scenario === "slot-taken") fixture.grants.set(a.id, new Set([1, 2]));
      let release = () => {};
      const hold = new Promise<void>(resolve => { release = resolve; });
      const session = fixture.open(scenario === "slot-taken" ? { beforeExecute: () => hold } : {});
      const { workers, dispatch, prepares, starts } = session;
      const polling = new AbortController();
      try {
        if (scenario === "slot-taken") {
          const firstPoll = workers.poll(a, polling.signal);
          await dispatch.refresh();
          await setImmediate();
          assert.deepEqual(prepares, [1]);
          polling.abort();
          assert.deepEqual(await firstPoll, { status: 200, offer: null });
        }
        const busy = scenario === "full" || scenario === "slot-taken" ? await occupyWorker(workers, a, fixture.work(2)) : undefined;
        const secondPoll = new AbortController();
        const poll = workers.poll(a, secondPoll.signal);
        try {
          release();
          await dispatch.refresh();
          await setImmediate();
          if (scenario === "device-revoked" || scenario === "issue-reassigned") {
            const offer = await nextOffer(poll);
            if (scenario === "device-revoked") fixture.grants.delete(a.id);
            else {
              const issue = fixture.issues.get(1);
              assert.ok(issue);
              fixture.issues.set(1, { ...issue, assignees: ["other"] });
            }
            assert.equal(await acceptOffer(workers, a, offer), 403);
            assert.equal(fixture.attempts.get(offer.id)?.state, "offered");
            assert.deepEqual(fixture.accepted, []);
            assert.deepEqual(starts, []);
          } else {
            assert.deepEqual(prepares, scenario === "slot-taken" || scenario === "file-too-large" ? [1] : []);
            assert.equal(fixture.claims.get("1")?.phase, "waitingDevice");
            assert.equal([...fixture.attempts.values()].filter(row => row.issue === 1).length, 0);
            secondPoll.abort();
            assert.deepEqual(await poll, { status: 200, offer: null });
          }
        } finally { secondPoll.abort(); }
        if (busy) {
          finishOffer(workers, a, busy.offer);
          assert.equal((await busy.result)?.phase, "tested");
        }
        assert.deepEqual(fixture.writes, []);
      } finally { polling.abort(); release(); await session.close(); }
    });
  }
});

test("AC-1、AC-3 最终选机时空位消失或文件超限会让 B 先开工", async t => {
  for (const scenario of ["slot-taken", "revalidation-slot-lost", "file-too-large", "cleanup-failed"] as const) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([1, 2]);
      const a = queueDevice("a", scenario === "file-too-large" ? { editFileBytes: 1 } : {});
      const b = queueDevice("b");
      const original = fixture.claims.get("1");
      assert.ok(original);
      let release = () => {};
      const hold = new Promise<void>(resolve => { release = resolve; });
      let offerCheckStarted = false;
      const session = fixture.open(scenario === "revalidation-slot-lost" ? {
        async beforeOffer(issue) {
          if (issue !== 1) return;
          offerCheckStarted = true;
          await hold;
        },
      } : { beforeExecute: async issue => { if (issue === 1) await hold; },
        ...(scenario === "cleanup-failed" ? { retainedArtifactOnDeferral: "issue-1-retained" } : {}) });
      const { workers, dispatch, prepares } = session;
      const stop = new AbortController();
      try {
        const initialPoll = new AbortController();
        const pollA = workers.poll(a, AbortSignal.any([stop.signal, initialPoll.signal]));
        const pollB = workers.poll(b, AbortSignal.any([stop.signal, AbortSignal.timeout(workerTimeout)]));
        await dispatch.refresh();
        await setImmediate();
        assert.deepEqual(prepares, [1]);
        let occupied: Awaited<ReturnType<typeof occupyWorker>> | undefined;
        if (scenario !== "file-too-large") {
          assert.equal(offerCheckStarted, scenario === "revalidation-slot-lost");
          initialPoll.abort();
          assert.deepEqual(await pollA, { status: 200, offer: null });
        }
        if (scenario === "slot-taken") {
          fixture.grants.set("a", new Set([1, 3]));
          const other = fixture.work(1);
          occupied = await occupyWorker(workers, a, { ...other, issue: 3,
            files: [{ path: fileFor(3), sha256: contentDigest(fileText), bytes: Buffer.byteLength(fileText) }],
            context: JSON.stringify({ editableFiles: [{ path: fileFor(3), text: fileText }], readOnlySources: {} }) });
        }
        release();
        await setImmediate();
        await dispatch.refresh();
        const offerB = await nextOffer(pollB);
        assert.equal(offerB.work.issue, 2);
        assert.deepEqual(prepares, [1, 2]);
        const waiting = fixture.claims.get("1");
        assert.equal(waiting?.phase, "waitingDevice");
        assert.deepEqual(waiting?.approval, original.approval);
        assert.equal(waiting?.deviceWait?.offered, undefined);
        assert.equal([...fixture.attempts.values()].filter(attempt => attempt.issue === 1).length, 0);
        assert.deepEqual(session.cleanupFailures, scenario === "cleanup-failed"
          ? [{ subject: `${queueRepo}#1`, artifact: "issue-1-retained" }] : []);
        assert.equal(await acceptOffer(workers, b, offerB), 200);
        finishOffer(workers, b, offerB);
        await setImmediate();
        if (scenario === "file-too-large") {
          await dispatch.refresh();
          await setImmediate();
          assert.deepEqual(prepares, [1, 2]);
          initialPoll.abort();
          assert.deepEqual(await pollA, { status: 200, offer: null });
        }
        if (occupied) {
          finishOffer(workers, a, occupied.offer);
          assert.equal((await occupied.result)?.phase, "tested");
        }
        const recovered = queueDevice("a");
        const nextA = workers.poll(recovered, AbortSignal.any([stop.signal, AbortSignal.timeout(workerTimeout)]));
        await dispatch.refresh();
        const offerA = await nextOffer(nextA);
        assert.deepEqual(offerA.work, fixture.work(1));
        assert.deepEqual(prepares, [1, 2, 1]);
        assert.equal(await acceptOffer(workers, recovered, offerA), 200);
        finishOffer(workers, recovered, offerA);
        await setImmediate();
        assert.deepEqual([...fixture.attempts.values()].filter(attempt => attempt.issue === 1).map(attempt => attempt.id), [offerA.id]);
        assert.deepEqual(fixture.writes, [2, 1]);
      } finally {
        stop.abort();
        release();
        await session.close();
      }
    });
  }
});

test("AC-1 两张工单依次让出同一执行位，持续就绪的 C 先派发", async () => {
  const fixture = await queueFixture([1, 2, 3]);
  fixture.grants.set("c", new Set([3]));
  const stop = new AbortController();
  const firstPolls = new Map([[1, new AbortController()], [2, new AbortController()]]);
  const session = fixture.open({ async beforeExecute(issue) {
    firstPolls.get(issue)?.abort();
    firstPolls.delete(issue);
  } });
  const { workers, dispatch, prepares } = session;
  const a = queueDevice("a"), b = queueDevice("b"), c = queueDevice("c");
  const poll = (device: QueueDevice, signal = stop.signal) =>
    workers.poll(device, AbortSignal.any([signal, stop.signal, AbortSignal.timeout(workerTimeout)]));
  const initialA = poll(a, firstPolls.get(1)?.signal);
  const initialB = poll(b, firstPolls.get(2)?.signal);
  const pollC = poll(c);
  try {
    await dispatch.refresh();
    await setImmediate();
    assert.deepEqual(prepares, [1]);
    assert.deepEqual(await initialA, { status: 200, offer: null });
    const pollA = poll(a);
    await dispatch.refresh();
    await setImmediate();
    assert.deepEqual(prepares, [1, 2]);
    assert.deepEqual(await initialB, { status: 200, offer: null });
    const pollB = poll(b);
    await dispatch.refresh();
    await setImmediate();
    assert.deepEqual(prepares, [1, 2, 3]);
    assert.deepEqual([...fixture.attempts.values()].map(attempt => attempt.issue), [3]);
    assert.equal(fixture.claims.get("1")?.phase, "waitingDevice");
    assert.equal(fixture.claims.get("2")?.phase, "waitingDevice");
    for (const [number, device, pending] of [[3, c, pollC], [1, a, pollA], [2, b, pollB]] as const) {
      const offer = await nextOffer(pending);
      assert.deepEqual(offer.work, fixture.work(number));
      assert.equal(await acceptOffer(workers, device, offer), 200);
      finishOffer(workers, device, offer);
      await setImmediate();
      await dispatch.refresh();
    }
    assert.deepEqual(prepares, [1, 2, 3, 1, 2]);
    assert.deepEqual(fixture.writes, [3, 1, 2]);
  } finally {
    stop.abort();
    await session.close();
  }
});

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

test("AC-4 就绪设备仍须等待上游 PR 合并且源码来自默认分支历史", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-queue-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Queue Fixture", "-c", "user.email=queue@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (message: string) => {
    git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-b", "main");
    const parentPath = fileFor(1);
    const changedText = fileText.replace("false", "true");
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, parentPath), fileText);
    git("add", parentPath);
    const original = commit("approved base");
    git("switch", "--detach", original);
    await writeFile(join(workspace, parentPath), changedText);
    git("add", parentPath);
    const outside = commit("outside default branch");
    git("switch", "main");
    const merged = commit("inside default branch");
    for (const scenario of ["open-pull", "local-patch-approved", "outside-history", "merged"] as const) {
      await t.test(scenario === "local-patch-approved" ? "AC-4 上游本地补丁通过审批，下游仍无派单" : scenario, async () => {
        git("switch", "--detach", merged);
        const fixture = await queueFixture([2], original);
        const parent = fixture.claim(1), child = fixture.claims.get("2");
        assert.ok(child?.delivery);
        fixture.claims.set("2", { ...child, delivery: { ...child.delivery, dependsOn: [1] } });
        const mergeCommit = scenario === "outside-history" ? outside : merged;
        if (scenario === "local-patch-approved") {
          fixture.claims.set("1", { ...parent, phase: "done", checked: { head: outside, passingTests: ["AC-4 fixture"] } });
        } else {
          const pull: IssuePull = { number: 11, url: `https://github.com/${queueRepo}/pull/11`, head: outside, baseName: "main",
            ...(scenario === "open-pull" ? { state: "OPEN" } : { state: "MERGED", mergeCommit }) };
          fixture.claims.set("1", { ...parent, phase: "submitted", target: { branch: "feat/parent", head: outside }, pull, pulls: [pull] });
          const issue = fixture.issues.get(1);
          assert.ok(issue);
          fixture.issues.set(1, { ...issue, pulls: [pull] });
        }
        const session = fixture.open({ async checkout(request) {
          await checkoutReviewedIssueBase(async args => git(...args), request.spec, request.upstream);
          return git("rev-parse", "HEAD");
        } });
        const device = queueDevice("b");
        const polling = new AbortController();
        const poll = session.workers.poll(device, polling.signal);
        try {
          await session.dispatch.refresh();
          await setImmediate();
          if (scenario === "local-patch-approved") {
            assert.deepEqual(session.prepares, []);
            assert.equal(fixture.claims.get("2")?.phase, "waiting");
            assert.equal(fixture.attempts.size, 0);
            assert.equal(session.workers.hasAvailableDevice(queueRepo, 2, fixture.flow.id), true);
            const plan = currentDevelopmentPlan(fixture.flow);
            assert.ok(plan);
            const patch = git("diff", original, outside, "--", parentPath) + "\n";
            const patchPath = join(workspace, "local-review.patch");
            await writeFile(patchPath, patch);
            const patchSha256 = contentDigest(patch);
            const job = { title: "本机补丁", instructions: "更新测试文件", sources: [], criteria: ["AC-4"] };
            const run: Run = { id: id(10), flowId: fixture.flow.id, plan, status: "paused", kind: "code", revision: original, jobs: [
              { ...job, id: "T1", status: "ready", dependsOn: [], patchPath,
                artifact: { id: id(11), patchSha256, upstream: [], changes: [{ path: parentPath,
                  before: contentDigest(fileText), after: contentDigest(changedText), mode: 0o100644 }] } },
              { ...job, id: "T2", status: "queued", dependsOn: ["T1"] },
            ] };
            const checkpoint = memory(new Map([[run.id, run]]));
            const audit: unknown[] = [];
            const local = createLocalDispatch(workspace, 1, { store: { ...checkpoint, save(key, value, event) {
              if (event?.kind === "dispatch.reviewed") audit.push(event.details);
              return checkpoint.save(key, value);
            } } });
            try {
              assert.equal(await local.review(id(11), { review: codeReviewOptions[0] }, [fixture.flow], queueOwner), 200);
              assert.equal(checkpoint.load()[0]?.jobs[0]?.artifact?.review, "accepted");
              assert.deepEqual(audit, [{ jobId: "T1", artifactId: id(11), patchSha256, plan, revision: original,
                decision: "accepted", actor: queueOwner }]);
              assert.deepEqual(fixture.issues.get(1)?.pulls, []);
              await session.dispatch.refresh();
              await setImmediate();
              assert.equal(session.workers.hasAvailableDevice(queueRepo, 2, fixture.flow.id), true);
            } finally { await local.close(); }
          }
          if (scenario === "merged") {
            const offer = await nextOffer(poll);
            assert.deepEqual(offer.work, fixture.work(2, merged, [merged]));
            assert.equal(await acceptOffer(session.workers, device, offer), 200);
            finishOffer(session.workers, device, offer);
            await setImmediate();
            assert.deepEqual(fixture.accepted, [offer.id]);
            assert.deepEqual(fixture.writes, [2]);
            assert.equal(fixture.attempts.size, 1);
          } else {
            assert.deepEqual(session.prepares, scenario === "outside-history" ? [2] : []);
            assert.equal(fixture.claims.get("2")?.phase, scenario === "outside-history" ? "deliveryFailed" : "waiting");
            assert.equal(fixture.attempts.size, 0);
            assert.deepEqual(fixture.writes, []);
            polling.abort();
            assert.deepEqual(await poll, { status: 200, offer: null });
          }
        } finally { polling.abort(); await session.close(); }
      });
    }
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("AC-4 本机、旧调用方、普通重试和待发布工单沿用原入口", async t => {
  for (const scenario of ["local", "missing-query", "retry", "prepared"] as const) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([2]);
      const claim = fixture.claims.get("2");
      assert.ok(claim);
      if (scenario === "retry") {
        fixture.claims.set("2", { ...claim, phase: "deliveryFailed", failure: { stage: "tests", reason: "check-failed" } });
      }
      if (scenario === "prepared") {
        fixture.claims.set("2", { ...claim, phase: "readyToPublish", prepared: {
          workspace: "saved-workspace", branch: "feat/saved", head: revision, base: "main", executionRevision: base,
        } });
      }
      const session = fixture.open({ query: scenario !== "missing-query",
        ...(scenario === "prepared" ? { delivery: { prepare: async () => assert.fail("待发布工单复用原产物") } } : {}),
        ...(scenario === "local" ? { delivery: { executionMode: "local" as const, async prepare(request: QueuePrepare) {
          assert.equal(request.requireDevice, undefined);
          return { workspace: "local-workspace", branch: request.branch, head: revision, base: "main", executionRevision: base };
        } } } : {}),
      });
      try {
        await session.dispatch.refresh();
        await setImmediate();
        if (scenario === "missing-query" || scenario === "retry") {
          assert.deepEqual(session.prepares, [2]);
          assert.equal(fixture.claims.get("2")?.phase, scenario === "retry" ? "developing" : "waitingDevice");
          if (scenario === "retry") assert.equal(fixture.claims.get("2")?.retryCount, 1);
          assert.equal(fixture.attempts.size, 0);
          const device = queueDevice("b");
          const offer = await nextOffer(session.workers.poll(device, AbortSignal.timeout(workerTimeout)));
          assert.deepEqual(offer.work, fixture.work(2));
          assert.equal(await acceptOffer(session.workers, device, offer), 200);
          finishOffer(session.workers, device, offer);
          await setImmediate();
          assert.equal(fixture.attempts.size, 1);
        } else {
          assert.equal(fixture.attempts.size, 0);
          if (scenario === "prepared") assert.deepEqual(fixture.claims.get("2")?.target, { branch: "feat/saved", head: revision, base: "main" });
        }
        assert.deepEqual(fixture.writes, [2]);
        assert.deepEqual(fixture.waiting, []);
      } finally { await session.close(); }
    });
  }
});
