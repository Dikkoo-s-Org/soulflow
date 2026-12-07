import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { DeliveryTracker, } from "../../../src/connections/issue-tracker.mts";
import type { openActivityStore } from "../../../src/audit/store.mts";
import type { BusinessEvent } from "../../../src/workbench/business-events.mts";
import { readCodeWorkerConfig } from "../../../src/config/runtime.mts";
import type { PrepareIssue } from "../../../src/delivery/execution-contracts.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../../../src/execution/code-worker/pool.mts";
import { contentDigest } from "../../../src/execution/code-worker/protocol.mts";
import { applyLocalCodeChanges, readEditableFile } from "../../../src/execution/local-code-changes.mts";
import { codeReviewOptions, createLocalDispatch, type Run } from "../../../src/execution/local-dispatch/batch.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../../../src/execution/remote/handoff.mts";
import { currentDevelopmentPlan, type Flow } from "../../../src/planning/conversation/flow.mts";
import { readGitHubSelection } from "../../../src/planning/github-selection.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import type { Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, } from "../../fixtures/planning-quality.mts";
import { makeIssue, available, readable, up, down } from "./batch.mts";
import type { openPublicationWorkbench } from "./environment.mts";

type Dispatcher = ReturnType<typeof createIssueDispatch>;
type PublicationWorkbench = Awaited<ReturnType<typeof openPublicationWorkbench>>;
type Checkpoint<T extends object> = {
  load: () => T[];
  save: (id: string, value: T, event?: BusinessEvent) => boolean;
};
type DeviceDispatch = {
  pool: ReturnType<typeof createCodeWorkerPool>;
  blocker: number;
  execute: (input: Parameters<PrepareIssue>[0], connected: (id: string) => void, signal: AbortSignal) => Promise<void>;
  reviewScopeCurrent: (claim: Claim) => boolean;
};

export async function exercisePublicationDeviceDispatch(t: TestContext, {
  directory, flow, revision, merge, head, sourceText, tracker, claims, writes, starts, activity,
  issuePlanning, store, makeDispatcher, openDispatchWorkbench, markUpstreamMerged, wake, checkBlockedStart,
}: {
  directory: string | undefined;
  flow: Flow;
  revision: string;
  merge: string;
  head: string;
  sourceText: string;
  tracker: DeliveryTracker;
  claims: Map<string, Claim>;
  writes: readonly string[];
  starts: readonly { issue: number }[];
  activity: ReturnType<typeof openActivityStore> | undefined;
  issuePlanning: ReturnType<typeof createConversationDelivery>;
  store: <T extends object>(rows: Map<string, T>, name: string) => Checkpoint<T>;
  makeDispatcher: (store: Checkpoint<Claim>, currentFlow: () => typeof flow, tracker: DeliveryTracker,
    claim: (id: string) => Claim | undefined, device: DeviceDispatch) => Dispatcher;
  openDispatchWorkbench: (dispatcher: Dispatcher) => Promise<PublicationWorkbench>;
  markUpstreamMerged: () => void;
  wake: (workbench: PublicationWorkbench) => Promise<void>;
  checkBlockedStart: (condition: string, preparation: number[]) => void;
}) {
  const flowId = flow.id;
  async function approveLocalPatch() {
    const plan = currentDevelopmentPlan(flow);
    const path = up.files[0];
    assert.ok(directory && plan && path);
    const target = join(directory, "local-approval");
    const source = join(target, "source");
    await mkdir(dirname(join(source, path)), { recursive: true });
    await writeFile(join(source, path), "冻结的源码\n");
    const editable = new Map([[path, await readEditableFile(source, path)]]);
    const { patchPath, files: _files, ...patch } = await applyLocalCodeChanges(target, source, editable,
      [{ path, before: "冻结的源码", after: sourceText }]);
    const artifact = { ...patch, id: randomUUID(), upstream: [] };
    let run: Run = {
      id: randomUUID(), flowId, plan: { id: plan.id, version: plan.version }, revision, kind: "code", status: "paused",
      jobs: [
        { id: "T1", title: "本地上游补丁", instructions: "确认本地改动", criteria: up.criteria,
          dependsOn: [], sources: [], editPaths: up.files, status: "ready", artifact, patchPath },
        { id: "T2", title: "本地后续工单", instructions: "沿用本地补丁", criteria: down.criteria,
          dependsOn: ["T1"], sources: [], editPaths: down.files, status: "queued" },
      ],
    };
    const local = createLocalDispatch(source, 1, { store: {
      load: () => [structuredClone(run)], save(_id, next) { run = structuredClone(next); return true; },
    } });
    try {
      assert.equal(local.reviews()[0]?.artifact.id, artifact.id);
      assert.equal(await local.review(artifact.id, { review: codeReviewOptions[0] }, [flow], "member"), 200);
      assert.equal(run.jobs[0]?.artifact?.review, "accepted");
    } finally { await local.close(); }
  }

  const blocker = makeIssue(90);
  const blockerFlow = await readyQualityFlow("占用隔离调度执行位");
  blockerFlow.project = { repository: { revision, commits: [] }, plan: { status: "read" },
    github: { status: "read", repo: tracker.repo }, issueCandidates: snapshotIssueCandidates([blocker]) };
  const connection: DeliveryTracker = { ...tracker,
    candidates: async () => [structuredClone(blocker)],
    read: async number => number === blocker.number ? structuredClone(blocker) : tracker.read(number),
    async assign(number, account) {
      if (number === blocker.number) blocker.assignees = [account];
      else await tracker.assign(number, account);
    },
    delivery: { ...tracker.delivery, async publish(input, signal) {
      if (input.issue !== blocker.number) return tracker.delivery.publish(input, signal);
      const pull = { number: 190, url: "https://github.com/a/b/pull/190", state: "OPEN", head, baseName: "main" };
      blocker.pulls.push(pull);
      return pull;
    } },
  };
  const deviceState = new Map<string, RemoteDevice>();
  const devices = createRemoteHandoff(store(deviceState, "test-devices"), {
    load: (): RemoteJob[] => [], save: () => true,
  }, 1000);
  const pairing = devices.startPairing("隔离设备", "member");
  assert.equal(pairing.status, 201);
  const enrolled = devices.confirmPairing(pairing.code, "member");
  assert.equal(enrolled.status, 201);
  const deviceId = enrolled.bundle.id;
  const grants = new Map([[flowId, 11], [blockerFlow.id, blocker.number]]);
  const workerAttempts = store(new Map<string, WorkerAttempt>(), "worker-attempts");
  const pool = createCodeWorkerPool(workerAttempts, new Set([deviceId]), { ...readCodeWorkerConfig(), waitMs: 60_000 }, Date.now, undefined,
    (device, repo, issue, requestedFlow) => repo === tracker.repo && grants.get(requestedFlow) === issue
      && devices.ownsDevice(device, claims.get(String(issue))?.claimedBy ?? ""));
  const connectionInfo = { id: deviceId, instance: randomUUID(), name: "隔离设备", repo: tracker.repo, slots: 1, ready: true };
  const pollSignal = new AbortController();
  const takeOffer = () => pool.poll(connectionInfo, pollSignal.signal);
  let polling = takeOffer();
  function checkpointReached() {
    let resolve = () => {};
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const blockerStarted = checkpointReached();
  const occupied = checkpointReached();
  const blockerPublished = checkpointReached();
  const downstreamPublished = checkpointReached();
  const claimStore = store(claims, "claims");
  async function executeDevice(input: Parameters<PrepareIssue>[0], connected: (id: string) => void, signal: AbortSignal) {
    const { number, spec, workerProof, workerOffered, revalidateWorker } = input;
    assert.ok(input.requireDevice && workerProof && workerOffered && revalidateWorker);
    const execution = pool.execute({ ...workerProof, issue: number, upstream: input.upstream,
      revision: number === 11 ? merge : revision, files: spec.files.map(path => ({ path, sha256: contentDigest(sourceText) })),
      instructions: spec.instructions, context: JSON.stringify({ editableFiles: [] }),
    }, signal, 5000, connected, revalidateWorker, undefined, workerOffered, input.deferIfNoDevice);
    // 测试设备只模拟传输和实际代码执行。offer、受理和回执都进生产设备池。
    const consumed = await polling;
    assert.equal(consumed.status, 200);
    assert.ok(consumed.offer);
    assert.equal(consumed.offer.work.issue, number);
    const binding = { id: consumed.offer.id, digest: consumed.offer.digest };
    const accepted = { ...binding, at: Date.now(), phase: "accepted" as const };
    assert.equal(await pool.revalidateAcceptance(connectionInfo, accepted), 200);
    assert.equal(pool.receipt(connectionInfo, accepted), 200);
    assert.equal(pool.receipt(connectionInfo, { ...binding, at: Date.now(), phase: "started", thread: `fixture-thread-${number}` }), 200);
    polling = takeOffer();
    if (number === blocker.number) {
      blockerStarted.resolve();
      await occupied.promise;
    }
    const output = "隔离测试通过";
    const tested = { ...binding, at: Date.now(), phase: "tested" as const, output, patch: contentDigest(output) };
    assert.equal(pool.receipt(connectionInfo, tested), 200);
    assert.equal(pool.receipt(connectionInfo, tested), 200);
    assert.equal((await execution).phase, "tested");
  }
  let blockerPlanning: ReturnType<typeof createConversationDelivery> | undefined;
  try {
    const github = makeDispatcher({
      ...claimStore,
      save(id, value, event) {
        if (!claimStore.save(id, value, event)) return false;
        if (value.phase === "submitted" && value.number === blocker.number) blockerPublished.resolve();
        if (value.phase === "submitted" && value.number === 11) downstreamPublished.resolve();
        return true;
      },
    }, () => flow, connection, id => claims.get(id), {
      pool, blocker: blocker.number, execute: executeDevice,
      reviewScopeCurrent: claim => claim.number === blocker.number ? !!blockerPlanning?.reviewScope(claim, blockerFlow)
        : !!issuePlanning.reviewScope(claim, flow),
    });
    const dispatchHttp = await openDispatchWorkbench(github);
    const availableToDownstream = () => pool.hasAvailableDevice(tracker.repo, 11, flowId);
    await t.test("本地补丁获批且设备可用时，原 GitHub 下游仍等待上游 PR", async () => {
      assert.equal(availableToDownstream(), true);
      const before = [...writes];
      await approveLocalPatch();
      await wake(dispatchHttp);
      assert.equal(claims.get("10")?.pull?.state, "OPEN");
      assert.equal(claims.get("11")?.phase, "waiting");
      assert.deepEqual(writes, before);
      checkBlockedStart("仅批准本地补丁", [10, 11]);
    });

    markUpstreamMerged();
    grants.delete(flowId);
    await t.test("上游已合并，设备缺少本工单许可时保持等待", async () => {
      assert.equal(availableToDownstream(), false);
      assert.equal(pool.snapshot().devices[0]?.count, 0);
      assert.equal(devices.ownsDevice(deviceId, "member"), true);
      await wake(dispatchHttp);
      assert.equal(claims.get("10")?.pull?.mergeCommit, merge);
      assert.equal(claims.get("11")?.phase, "waitingDevice");
      assert.equal(claims.get("11")?.deviceWait?.offered, undefined);
      checkBlockedStart("设备未许可", [10, 11]);
    });

    await t.test("设备许可恢复但唯一设备执行位已被占用时，下游不启动", async () => {
      const blockerRows = new Map<string, IssueProposal>();
      const planning = createConversationDelivery(github, {
        load: () => [...blockerRows.values()], save(id, value) { blockerRows.set(id, structuredClone(value)); return true; },
      }, async (_flow, _plan, candidates) => readGitHubSelection(
        JSON.stringify({ issues: [{ ...up, number: blocker.number }] }), candidates, available, up.criteria, readable),
      passingQualityReview, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, `固定源码 ${path}`])));
      blockerPlanning = planning;
      assert.equal(planning.begin(blockerFlow, "占用执行位"), true);
      await setImmediate();
      const card = planning.cards([blockerFlow], "member")[0];
      const choice = card?.questions[0]?.options[0]?.label;
      assert.ok(card && choice);
      assert.equal(await planning.answer(card.id, "member", { authorization: choice }, [blockerFlow]), 200);
      await blockerStarted.promise;
      assert.equal(claims.get(String(blocker.number))?.phase, "developing");
      assert.equal(claims.get(String(blocker.number))?.sessionId, "fixture-thread-90");
      grants.set(flowId, 11);
      assert.equal(pool.snapshot().devices[0]?.count, 1);
      assert.equal(availableToDownstream(), false);
      await wake(dispatchHttp);
      assert.equal(claims.get(String(blocker.number))?.phase, "developing");
      assert.equal(claims.get("11")?.phase, "waitingDevice");
      assert.equal(claims.get("11")?.deviceWait?.offered, undefined);
      checkBlockedStart("调度执行位已占用", [10, 11]);
    });

    occupied.resolve();
    await blockerPublished.promise;
    assert.equal(claims.get(String(blocker.number))?.phase, "submitted");
    await Promise.all([wake(dispatchHttp), wake(dispatchHttp)]);
    await downstreamPublished.promise;
    assert.ok(claims.get("11")?.deviceWait?.offered);
    assert.equal(claims.get("11")?.sessionId, "fixture-thread-11");
    assert.equal(claims.get("11")?.pull?.number, 111);
    assert.equal(starts.filter(item => item.issue === 11).length, 1);
    const attempts = workerAttempts.load().filter(attempt => attempt.issue === 11);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0]?.id, claims.get("11")?.deviceWait?.offered);
    assert.equal(attempts[0]?.flowId, flowId);
    assert.equal(attempts[0]?.state, "tested");
    assert.ok(attempts[0]?.receipt?.digest);
    assert.ok(activity);
    const history = activity.readFlowHistory(flowId).filter(event => event.kind === "remote.code" && event.attemptId === attempts[0]?.id);
    assert.deepEqual(history.map(event => (event.details as { action?: string }).action), ["offered", "accepted", "started", "tested"]);
  } finally {
    occupied.resolve();
    pollSignal.abort();
    pool.close();
    await Promise.all([polling, blockerPlanning?.close()]);
  }
}
