import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, type IssueDetail, type IssuePull } from "../../src/connections/issue-tracker.mts";
import { IssueDeliveryFailed, IssueDeviceUnavailable } from "../../src/delivery/execution-contracts.mts";
import type { GitHubIssueEvent } from "../../src/delivery/issue/events.mts";
import { workerDeliveryFailure } from "../../src/execution/code-worker/attempt.mts";
import { createCodeWorkerPool, type CodeWorkerPool, type WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest, type CodeOffer, type CodeWork } from "../../src/execution/code-worker/protocol.mts";
import { currentDevelopmentPlan } from "../../src/planning/conversation/flow.mts";
import { qualityPacket, reviewQuality, type QualityTicket } from "../../src/planning/tickets/quality.mts";
import { createIssueDispatch, type Claim, type IssueDeliveryOptions } from "../../src/workbench/issue/dispatch.mts";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export const base = "a".repeat(40), mergedHead = "b".repeat(40), revision = "c".repeat(40);

export function memory<T extends object>(rows = new Map<string, T>()): Checkpoint<T> {
  return { load: () => structuredClone([...rows.values()]), save(key, value) { rows.set(key, structuredClone(value)); return true; } };
}

export const queueRepo = "a/b";

export const queueOwner = "member";

export const workerTimeout = 5_000;

export const fileFor = (number: number) => `src/queue-${number}.mts`;

export const fileText = "export const ready = false;\n";

export type QueueDevice = Parameters<CodeWorkerPool["poll"]>[0];

export type QueuePrepare = Parameters<IssueDeliveryOptions["prepare"]>[0];

export function queueDevice(id: string, overrides: Partial<QueueDevice> = {}): QueueDevice {
  return { id, instance: id, name: id, repo: queueRepo, slots: 1, ready: true, ...overrides };
}

export async function nextOffer(poll: ReturnType<CodeWorkerPool["poll"]>) {
  const response = await poll;
  assert.ok(response.status === 200 && response.offer, "设备应收到工单");
  return response.offer;
}

export async function acceptOffer(workers: CodeWorkerPool, device: QueueDevice, offer: CodeOffer) {
  const receipt = { id: offer.id, digest: offer.digest, at: 1, phase: "accepted" } as const;
  const status = await workers.revalidateAcceptance(device, receipt);
  return status === 200 ? workers.receipt(device, receipt) : status;
}

export function startOffer(workers: CodeWorkerPool, device: QueueDevice, offer: CodeOffer) {
  const thread = `thread-${offer.id}`;
  assert.equal(workers.receipt(device, { id: offer.id, digest: offer.digest, at: 2, phase: "started", thread }), 200);
  return thread;
}

export function submitTestedOffer(workers: CodeWorkerPool, device: QueueDevice, offer: CodeOffer,
  edits?: readonly { path: string; before: string; after: string }[]) {
  const receipt = { id: offer.id, digest: offer.digest };
  const [file] = offer.work.files;
  assert.ok(file);
  const result = { report: "测试候选补丁", edits: edits ?? [{ path: file.path, before: "false", after: "true" }] };
  const output = JSON.stringify(result);
  assert.equal(workers.receipt(device, { ...receipt, at: 3, phase: "tested", patch: contentDigest(output), output }), 200);
  return result;
}

export function finishOffer(workers: CodeWorkerPool, device: QueueDevice, offer: CodeOffer) {
  startOffer(workers, device, offer);
  submitTestedOffer(workers, device, offer);
}

type QueueSource = { path: string; text: string };

export async function queueFixture(numbers: number[], baseRevision = base,
  files: ReadonlyMap<number, QueueSource & { additional?: readonly QueueSource[] }> = new Map()) {
  const sourcesFor = (number: number): QueueSource[] => {
    const source = files.get(number);
    return source ? [{ path: source.path, text: source.text }, ...(source.additional ?? [])] : [{ path: fileFor(number), text: fileText }];
  };
  const issueNumbers = [...new Set([1, 2, 3, ...numbers])];
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: baseRevision, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const planVersion = plan.version;
  const drafts: QualityTicket[] = issueNumbers.map(number => ({ id: `T${number}`, title: `工单 ${number}`, instructions: `开发 ${number}`,
    paths: sourcesFor(number).map(file => file.path), criteria: ["AC-1"], dependsOn: [], validation }));
  const quality = await reviewQuality(qualityPacket(flow, baseRevision, id(1), drafts),
    { id: id(1), base: baseRevision, items: drafts }, passingQualityReview, new AbortController().signal);
  const binding = { policy: quality.policy, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest };
  const issues = new Map<number, IssueDetail>(issueNumbers.map(number => [number, {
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
    delivery: { baseRevision, files: sourcesFor(number).map(file => file.path), dependsOn: [], instructions: `开发 ${number}` } });
  const claims = new Map(numbers.map(number => [String(number), claim(number)]));
  const attempts = new Map<string, WorkerAttempt>();
  const accepted: string[] = [];
  const tested: string[] = [];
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
    const editableFiles = sourcesFor(number);
    return { repo: queueRepo, issue: number, issueRevision: issueRevision(read(number)), revision: executionRevision, upstream,
      plan: { flowId: flow.id, version: planVersion, flowDigest: binding.flowDigest, batchDigest: binding.batchDigest },
      files: editableFiles.map(({ path, text }) => ({ path, sha256: contentDigest(text), bytes: Buffer.byteLength(text) })),
      instructions: `开发 ${number}`, context: JSON.stringify({ editableFiles, readOnlySources: {} }) };
  }
  function open(options: { query?: boolean; delivery?: Partial<IssueDeliveryOptions>; beforeExecute?: (issue: number) => Promise<void>;
    beforeOffer?: (issue: number) => Promise<void>; retainedArtifactOnDeferral?: string; rejectCleanupAudit?: boolean;
    checkout?: (request: QueuePrepare) => Promise<string>; maxActive?: number; headFor?: (issue: number) => string } = {}) {
    const events = new EventEmitter();
    const workers = createCodeWorkerPool({ load: memory(attempts).load, save(key, row) {
      const saved = memory(attempts).save(key, row);
      if (saved && row.state === "accepted") accepted.push(row.id);
      if (saved && row.state === "tested") tested.push(row.id);
      return saved;
    } }, new Set(grants.keys()), undefined, Date.now, undefined,
    (device, repo, number, flowId) => repo === queueRepo && flowId === flow.id && grants.get(device)?.has(number) === true);
    const prepares: number[] = [];
    const starts: string[] = [];
    const cleanupFailures: { subject: string | undefined; artifact: string | undefined }[] = [];
    const audit: GitHubIssueEvent[] = [];
    const dispatch = createIssueDispatch(tracker, { load: memory(claims).load, save(key, row, event) {
      if ((event?.details as { action?: string } | undefined)?.action === "waiting-device") waiting.push(row.number);
      const saved = memory(claims).save(key, row);
      if (saved && event) audit.push(structuredClone(event));
      if (saved && row.pull) events.emit(`published:${row.number}`);
      return saved;
    } }, async () => assert.fail("已认领工单走交付流程"), event => {
      const details = event.details as { action?: string; artifact?: string } | undefined;
      if (details?.action === "device-wait-cleanup-failed") {
        cleanupFailures.push({ subject: event.subject, artifact: details.artifact });
        return !options.rejectCleanupAudit;
      }
      return true;
    }, options.maxActive ?? 1, new Map(), {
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
          events.emit(`started:${thread}`);
        }, async currentSignal => {
          await revalidateWorker(currentSignal);
          await options.beforeOffer?.(number);
        }, undefined, workerOffered, deferIfNoDevice).catch((error: unknown) => {
          if (error instanceof IssueDeviceUnavailable && options.retainedArtifactOnDeferral) {
            throw new IssueDeviceUnavailable(error.requiredFileBytes, options.retainedArtifactOnDeferral);
          }
          throw error;
        });
        if (result.phase === "failed") throw new IssueDeliveryFailed(workerDeliveryFailure(result));
        assert.equal(result.phase, "tested");
        return { workspace: "fixture", branch, base: "main", head: options.headFor?.(number) ?? revision, executionRevision };
      }, ...options.delivery,
    }, false, options.query === false ? undefined : workers.hasAvailableDevice);
    return { workers, dispatch, prepares, starts, cleanupFailures, audit,
      async waitForStart(thread: string, signal: AbortSignal) {
        if (!starts.includes(thread)) await once(events, `started:${thread}`, { signal });
      },
      async waitForDelivery(number: number, signal: AbortSignal) {
        if (!claims.get(String(number))?.pull) await once(events, `published:${number}`, { signal });
        // 发布回执写入后让出事件循环，让交付任务完成收尾并归还执行位。
        await setImmediate(undefined, { signal });
      },
      async close() { workers.close(); await dispatch.close(); },
    };
  }
  return { flow, claim, claims, issues, attempts, accepted, tested, waiting, writes, grants, work, open };
}
