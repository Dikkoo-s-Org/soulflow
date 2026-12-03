import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Checkpoint, RecordBusiness } from "../audit/contracts.mts";
import { legacyCodeEditFileBytes, readCodeWorkerConfig } from "../config/runtime.mts";
import { IssueDeviceUnavailable } from "../delivery/execution-contracts.mts";
import { contentDigest, type CandidateFile, type CodeOffer, type CodeReceipt, type CodeWork, type CodexInterval, type CodexTiming,
  readCodexInterval, readCodexTiming, type WorkerFailureStage, validCodeWork, workerProtocolVersion } from "./code-worker-protocol.mts";
import type { IsolationEvidence } from "./isolation-evidence.mts";
import { IssueVerificationUncertain } from "./issue-verification.mts";
import { describePatchDiagnostics, type PatchDiagnostic } from "./patch-diagnostics.mts";

type State = "offered" | CodeReceipt["phase"] | "cancelled";
export type WorkerFailureScope = Pick<CodeWork, "repo" | "issue" | "issueRevision" | "plan">;
export type WorkerAttempt = {
  id: string; device: string; name: string; instance: string; repo: string; issue: number; revision: string;
  flowId: string; digest: string; issueRevision: string; state: State; assignedAt: number; updatedAt: number;
  plan: CodeWork["plan"]; weight: number; slots: number; assignedLoad: number; files: CodeWork["files"];
  receipt?: { digest: string; at: number; thread?: string; patch?: string; failureStage?: WorkerFailureStage;
    failureReason?: Extract<CodeReceipt, { phase: "failed" }>["failureReason"];
    patchDiagnostics?: PatchDiagnostic[];
    codexTiming?: CodexTiming;
    codexInterval?: CodexInterval;
    isolation?: IsolationEvidence; candidateDigest?: string; candidateFiles?: CandidateFile[]; candidatePatch?: string; candidatePatchDigest?: string };
};

type CodexSession = { device: string; thread: string; interval: CodexInterval };
type CodexComparison = { overlapMs: number } | { reason: "different-devices" | "different-processes" | "same-session" };
type CodexUnavailableReason = "not-started" | "missing-endpoint" | "legacy-receipt";

function compareCodexSessions(first: CodexSession, second: CodexSession): CodexComparison {
  if (first.device !== second.device) return { reason: "different-devices" };
  if (first.thread === second.thread) return { reason: "same-session" };
  if (first.interval.processId !== second.interval.processId) return { reason: "different-processes" };
  const start = Math.max(first.interval.startedMs, second.interval.startedMs);
  const finish = Math.min(first.interval.finishedMs, second.interval.finishedMs);
  return { overlapMs: Math.max(0, finish - start) };
}

function projectCodexComparisons(attempts: readonly WorkerAttempt[]) {
  const unavailable: Record<string, CodexUnavailableReason> = {};
  const sessions = new Map<string, CodexSession>();
  for (const { id, device, state, receipt } of attempts) {
    if (!receipt?.thread) unavailable[id] = "not-started";
    else if (state !== "tested") unavailable[id] = "missing-endpoint";
    else if (!receipt.codexInterval) unavailable[id] = "legacy-receipt";
    else sessions.set(id, { device, thread: receipt.thread, interval: receipt.codexInterval });
  }
  const pairs: Record<string, CodexComparison> = {};
  const entries = [...sessions];
  for (const [index, [firstId, first]] of entries.entries()) {
    for (const [secondId, second] of entries.slice(index)) {
      pairs[`${firstId}/${secondId}`] = compareCodexSessions(first, second);
    }
  }
  return { unavailable, pairs };
}
type Device = { id: string; name: string; instance: string; repo: string; slots: number; ready: boolean; local?: boolean; editFileBytes?: number };
type Ready = { device: Device; send: (offer?: CodeOffer) => void };
type WorkTarget = Pick<CodeWork, "repo" | "issue"> & { plan: Pick<CodeWork["plan"], "flowId"> };
type Running = { offer: CodeOffer; settled: (receipt: CodeReceipt) => void; started: (thread: string) => void; startedReceipt?: string; interrupt: () => void;
  revalidate: () => Promise<void>;
  verifyCandidate?: (receipt: Extract<CodeReceipt, { phase: "failed" }>) => boolean };
const unfinished = (state: State) => state === "offered" || state === "accepted" || state === "started";
const largestFileBytes = (work: CodeWork) => Math.max(0, ...work.files.map(file => file.bytes ?? 0));
const supportsFileBytes = (device: Device, bytes: number) => bytes <= (device.editFileBytes ?? legacyCodeEditFileBytes);

export function createCodeWorkerPool(store: Checkpoint<WorkerAttempt>, allowed: ReadonlySet<string>,
  config = readCodeWorkerConfig(), now = Date.now, record?: RecordBusiness,
  authorize?: (device: string, repo: string, issue: number, flowId: string) => boolean) {
  const permitsWork = (device: string, { repo, issue, plan }: WorkTarget) =>
    authorize?.(device, repo, issue, plan.flowId) ?? true;
  const attempts = new Map(store.load().map(attempt => [attempt.id, attempt]));
  const waiters = new Map<string, Ready>();
  const revalidatingDevices = new Set<string>();
  const online = new Map<string, { device: Device; at: number }>();
  const running = new Map<string, Running>();
  const wakeups = new Set<() => void>();
  let closed = false;
  const changed = () => { for (const wake of wakeups) wake(); };

  function save(attempt: WorkerAttempt, fromDevice = false) {
    const { id, repo, issue, revision, state, device, digest, assignedLoad, slots, receipt } = attempt;
    if (!store.save(id, attempt, { kind: "remote.code", subject: id, flowId: attempt.flowId, attemptId: id,
      details: { action: state, repo, issue, revision, device, digest, assignedLoad, slots, at: now(),
        issueRevision: attempt.issueRevision, planVersion: attempt.plan.version, batchDigest: attempt.plan.batchDigest,
        direction: state === "offered" ? "to-device" : fromDevice ? "from-device" : "host",
        ...(fromDevice && receipt ? { deviceAt: receipt.at, thread: receipt.thread, patch: receipt.patch,
          failureStage: receipt.failureStage, failureReason: receipt.failureReason, isolation: receipt.isolation, candidateDigest: receipt.candidateDigest,
          patchDiagnostics: receipt.patchDiagnostics,
          ...(receipt.patchDiagnostics ? { patchDiagnosticSummary: describePatchDiagnostics(receipt.patchDiagnostics) } : {}),
          candidateFiles: receipt.candidateFiles, candidatePatchDigest: receipt.candidatePatchDigest } : {}) } })) return false;
    attempts.set(id, attempt);
    return true;
  }

  for (const entry of attempts.values()) {
    if (unfinished(entry.state) && !save({ ...entry, state: "interrupted", updatedAt: now() })) {
      throw Error("无法恢复双机代码派发记录。");
    }
  }

  function capacity(device: Pick<Device, "id">) {
    const assigned = [...attempts.values()].filter(row => row.device === device.id && unfinished(row.state));
    return { load: assigned.reduce((sum, row) => sum + row.weight, 0), count: assigned.length };
  }

  function availableTargets(work: WorkTarget, requiredFileBytes: number) {
    const repo = work.repo.toLowerCase();
    return [...waiters.values()]
      .filter(({ device }) => allowed.has(device.id) && device.ready && device.repo === repo
        && supportsFileBytes(device, requiredFileBytes) && permitsWork(device.id, work))
      .map(entry => ({ ...entry, ...capacity(entry.device) }))
      .filter(entry => entry.count < entry.device.slots);
  }

  async function wait(signal: AbortSignal) {
    if (signal.aborted || closed) return;
    await new Promise<void>(resolve => {
      const wake = () => {
        wakeups.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      wakeups.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  function latestForScope(scope: WorkerFailureScope) {
    const latest = [...attempts.values()].reverse().find(row => row.state !== "cancelled" &&
      row.repo.toLowerCase() === scope.repo.toLowerCase() && row.issue === scope.issue);
    if (latest?.receipt && latest.issueRevision === scope.issueRevision
      && latest.plan.flowId === scope.plan.flowId && latest.plan.version === scope.plan.version
      && latest.plan.flowDigest === scope.plan.flowDigest && latest.plan.batchDigest === scope.plan.batchDigest) return latest;
  }

  return {
    config,
    permits: (id: string) => allowed.has(id),
    hasAvailableDevice: (repo: string, issue: number, flowId: string, requiredFileBytes = 0) =>
      !closed && availableTargets({ repo, issue, plan: { flowId } }, requiredFileBytes).length > 0,
    hasAnyAttempt: (repo: string, issue: number) => [...attempts.values()].some(row =>
      row.repo.toLowerCase() === repo.toLowerCase() && row.issue === issue),
    hasAttempt: (repo: string, issue: number) => [...attempts.values()].some(row => row.state !== "cancelled"
      && row.repo.toLowerCase() === repo.toLowerCase() && row.issue === issue),
    failedAttempt(scope: WorkerFailureScope) {
      // 按持久化派发顺序检查最后一次。同一工单有更新的尝试时，不能凭旧回执再次派发。
      const latest = latestForScope(scope);
      if (latest?.state === "failed" && latest.receipt) return { id: latest.id,
        ...(latest.receipt.failureStage ? { failureStage: latest.receipt.failureStage } : {}),
        ...(latest.receipt.failureReason ? { failureReason: latest.receipt.failureReason } : {}),
        ...(latest.receipt.patchDiagnostics ? { patchDiagnostics: latest.receipt.patchDiagnostics } : {}),
        ...(latest.receipt.isolation ? { isolation: latest.receipt.isolation } : {}),
        ...(latest.receipt.candidateDigest ? { candidateDigest: latest.receipt.candidateDigest } : {}),
        ...(latest.receipt.candidateFiles ? { candidateFiles: latest.receipt.candidateFiles } : {}),
        ...(latest.receipt.candidatePatch ? { candidatePatch: latest.receipt.candidatePatch,
          candidatePatchDigest: latest.receipt.candidatePatchDigest } : {}) };
    },
    testedPatch(scope: WorkerFailureScope) {
      const latest = latestForScope(scope);
      if (latest?.state === "tested" && latest.receipt?.patch) {
        return { id: latest.id, patch: latest.receipt.patch, revision: latest.revision };
      }
    },
    async poll(device: Device, signal: AbortSignal) {
      if (!allowed.has(device.id) || closed || signal.aborted) return { status: 403 } as const;
      if (waiters.has(device.id) || revalidatingDevices.has(device.id)) return { status: 409 } as const;
      const at = now();
      const previous = online.get(device.id);
      online.set(device.id, { device, at });
      if (!previous || at - previous.at > config.offlineMs) record?.({
        kind: "remote.code", subject: device.id, details: {
          action: previous ? "reconnected" : "connected", direction: "from-device", device: device.id, repo: device.repo, slots: device.slots,
        },
      });
      const offered = [...attempts.values()].find(row => row.device === device.id && row.instance === device.instance
        && row.repo === device.repo && row.state === "offered");
      const replay = offered && running.get(offered.id);
      if (offered && replay && device.ready && supportsFileBytes(device, largestFileBytes(replay.offer.work))
        && permitsWork(device.id, replay.offer.work)) {
        // 重发会返回完整工单，先回读 GitHub 归属。复核失败时沿用普通长轮询。
        revalidatingDevices.add(device.id);
        try {
          const verified = await replay.revalidate().then(() => true, () => false);
          if (!allowed.has(device.id) || closed || signal.aborted) return { status: 403 } as const;
          if (running.get(offered.id) !== replay || attempts.get(offered.id)?.state !== "offered") {
            return { status: 200, offer: null } as const;
          }
          if (verified && permitsWork(device.id, replay.offer.work)) return { status: 200, offer: replay.offer } as const;
        } finally {
          revalidatingDevices.delete(device.id);
        }
      }
      const offer = await new Promise<CodeOffer | undefined>(resolve => {
        const settle = (offer?: CodeOffer) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", abort);
          waiters.delete(device.id);
          resolve(offer);
        };
        const abort = () => settle();
        const timer = setTimeout(abort, config.waitMs);
        signal.addEventListener("abort", abort, { once: true });
        waiters.set(device.id, { device, send: settle });
        changed();
      });
      return { status: 200, offer: offer ?? null } as const;
    },
    receipt(device: { id: string; instance: string }, receipt: CodeReceipt) {
      const attempt = attempts.get(receipt.id);
      if (!allowed.has(device.id) || !attempt || attempt.device !== device.id ||
          attempt.instance !== device.instance || attempt.digest !== receipt.digest) return 409;
      if (attempt.state === "interrupted" || (!unfinished(attempt.state) && receipt.phase === "interrupted")
          || (unfinished(attempt.state) && !running.has(attempt.id))) return 410;
      if (receipt.phase === "accepted" && !permitsWork(device.id, attempt)) {
        record?.({ kind: "remote.code", subject: attempt.id, flowId: attempt.flowId, attemptId: attempt.id,
          details: { action: "acceptance-denied", direction: "from-device", device: device.id,
            repo: attempt.repo, issue: attempt.issue, at: now() } });
        return 403;
      }
      // 旧主机会省略附加证据，重放摘要沿用原协议字段。
      let receiptIdentity = receipt;
      let codexInterval: CodexInterval | undefined;
      if (receipt.phase === "failed" && receipt.failureReason) {
        receiptIdentity = { id: receipt.id, digest: receipt.digest, at: receipt.at, phase: receipt.phase };
      } else if (receipt.phase === "tested") {
        const { codexTiming, codexInterval: interval, ...tested } = receipt;
        codexInterval = readCodexInterval(interval);
        if (interval !== undefined && (!codexInterval || !codexTiming)) return 422;
        receiptIdentity = tested;
      }
      const digest = contentDigest(JSON.stringify(receiptIdentity));
      const active = running.get(attempt.id);
      const notifyStarted = () => {
        if (receipt.phase !== "started" || !active || active.startedReceipt === digest) return;
        // 业务回调可能写库失败；成功返回后才确认，重放仍可补齐尚未成功的开工通知。
        active.started(receipt.thread);
        active.startedReceipt = digest;
      };
      if (attempt.receipt?.digest === digest) {
        if (receipt.phase === "tested" && receipt.codexTiming && attempt.receipt.codexTiming
          && !isDeepStrictEqual(receipt.codexTiming, attempt.receipt.codexTiming)) return 409;
        if (codexInterval && attempt.receipt.codexInterval
          && !isDeepStrictEqual(codexInterval, attempt.receipt.codexInterval)) return 409;
        notifyStarted();
        return 200;
      }
      const permitted = attempt.state === "offered" ? ["accepted", "declined", "interrupted"]
        : attempt.state === "accepted" ? ["started", "declined", "failed", "interrupted"]
          : attempt.state === "started" ? ["tested", "failed", "interrupted"] : [];
      if (!permitted.includes(receipt.phase) || (attempt.receipt && receipt.at < attempt.receipt.at)) return 409;
      let codexTiming: CodexTiming | undefined;
      if (receipt.phase === "tested" && receipt.codexTiming !== undefined) {
        // 开始时间必须与同一派发已确认的开工回执一致，两者均使用设备时钟。
        codexTiming = readCodexTiming(receipt.codexTiming, attempt.id, receipt.at);
        if (!codexTiming || codexTiming.thread !== attempt.receipt?.thread
          || codexTiming.startedAt !== attempt.receipt?.at) return 422;
      }
      if (receipt.phase === "failed" && receipt.candidateFiles) {
        const approved = new Map((attempt.files ?? []).map(file => [file.path, file.sha256]));
        if (receipt.candidateFiles.some(file => approved.get(file.path) !== file.before)) return 422;
      }
      if (receipt.phase === "failed" && receipt.candidatePatch
        && !active?.verifyCandidate?.(receipt)) return 422;
      if (!save({ ...attempt, state: receipt.phase, updatedAt: now(), receipt: { digest, at: receipt.at,
        ...("thread" in receipt ? { thread: receipt.thread } : attempt.receipt?.thread
          ? { thread: attempt.receipt.thread } : {}),
        ...("patch" in receipt ? { patch: receipt.patch } : {}),
        ...(codexTiming ? { codexTiming } : {}),
        ...(codexInterval ? { codexInterval } : {}),
        ...("patchDiagnostics" in receipt && receipt.patchDiagnostics ? { patchDiagnostics: receipt.patchDiagnostics } : {}),
        ...(receipt.phase === "failed" && receipt.failureStage ? { failureStage: receipt.failureStage } : {}),
        ...(receipt.phase === "failed" && receipt.failureReason ? { failureReason: receipt.failureReason } : {}),
        ...(receipt.phase === "failed" && receipt.isolation ? { isolation: receipt.isolation } : {}),
        ...(receipt.phase === "failed" && receipt.candidateDigest ? { candidateDigest: receipt.candidateDigest,
          candidateFiles: receipt.candidateFiles } : {}),
        ...(receipt.phase === "failed" && receipt.candidatePatch ? { candidatePatch: receipt.candidatePatch,
          candidatePatchDigest: receipt.candidatePatchDigest } : {}) } }, true)) return 503;
      const current = online.get(device.id);
      if (current) current.at = now();
      notifyStarted();
      if (!unfinished(receipt.phase)) active?.settled(receipt);
      changed();
      return 200;
    },
    async execute(work: CodeWork, signal: AbortSignal, timeoutMs: number, started: (thread: string) => void,
      revalidate: (signal: AbortSignal) => Promise<void>,
      verifyCandidate?: (receipt: Extract<CodeReceipt, { phase: "failed" }>) => boolean,
      offered?: (attemptId: string) => void, deferIfNoDevice = false) {
      if (!validCodeWork(work, config)) throw Error("已批准的远端工单上下文无效。");
      const availabilityDeadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const weight = work.files.length;
      const requiredFileBytes = largestFileBytes(work);
      const pickTarget = () => availableTargets(work, requiredFileBytes)
        .sort((a, b) => (a.load + weight) / a.device.slots - (b.load + weight) / b.device.slots
          || a.count - b.count || a.device.id.localeCompare(b.device.id))[0];
      // 等待设备可能跨过 Issue 改派或正文修改。只在准备发出时回读，再用最新连接分配。
      while (!availabilityDeadline.aborted && !closed) {
        if (!pickTarget()) {
          if (deferIfNoDevice) throw new IssueDeviceUnavailable(requiredFileBytes);
          await wait(availabilityDeadline);
          continue;
        }
        await revalidate(availabilityDeadline);
        if (availabilityDeadline.aborted || closed) break;
        const target = pickTarget();
        if (!target) {
          if (deferIfNoDevice) throw new IssueDeviceUnavailable(requiredFileBytes);
          continue;
        }
        const { device } = target;
        // 等待设备只消耗可用性预算；设备收到工单后重新计时，留出执行时间和回执宽限。
        const executionDeadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs + config.receiptGraceMs)]);
        const id = randomUUID();
        const digest = contentDigest(JSON.stringify(work));
        const offer = { id, digest, version: workerProtocolVersion, work };
        if (Buffer.byteLength(JSON.stringify({ offer })) > config.messageBytes) throw Error("工单上下文超过设备接收上限。");
        const assignedAt = now();
        const attempt: WorkerAttempt = { id, device: device.id, name: device.name, instance: device.instance, repo: work.repo, issue: work.issue,
          revision: work.revision, digest, issueRevision: work.issueRevision,
          flowId: work.plan.flowId, state: "offered", assignedAt, updatedAt: assignedAt,
          plan: work.plan, slots: device.slots, assignedLoad: target.load, weight, files: work.files };
        if (!save(attempt)) throw Error("无法保存设备派发记录。");
        try { offered?.(id); }
        catch (error) {
          // 记录派发的业务状态失败时，撤销尚未发出的 offer，避免设备执行位永久占用。
          const pending = attempts.get(id);
          if (pending && unfinished(pending.state)) {
            const cancelled: WorkerAttempt = { ...pending, state: "cancelled", updatedAt: now() };
            // SQLite 短时不可写时仍先释放本进程容量；若进程同时退出，持久化的 offered 会恢复为 uncertain。
            if (!save(cancelled)) attempts.set(id, cancelled);
          }
          throw error;
        }
        const result = await new Promise<CodeReceipt | undefined>(resolve => {
          const settle = (receipt?: CodeReceipt) => {
            executionDeadline.removeEventListener("abort", interrupted);
            running.delete(id);
            resolve(receipt);
          };
          const interrupted = () => {
            const current = attempts.get(id);
            if (current && unfinished(current.state)) save({ ...current, state: "interrupted", updatedAt: now() });
            settle();
          };
          running.set(id, { offer, settled: settle, started, interrupt: interrupted,
            revalidate: () => revalidate(executionDeadline),
            ...(verifyCandidate ? { verifyCandidate } : {}) });
          executionDeadline.addEventListener("abort", interrupted, { once: true });
          target.send(offer);
        });
        if (!result || result.phase === "interrupted") throw new IssueVerificationUncertain("needs-reconciliation");
        return result;
      }
      throw new IssueVerificationUncertain("interrupted");
    },
    async revalidateAcceptance(device: { id: string; instance: string }, receipt: Extract<CodeReceipt, { phase: "accepted" }>) {
      const attempt = attempts.get(receipt.id);
      if (!attempt || attempt.device !== device.id || attempt.instance !== device.instance || attempt.digest !== receipt.digest) return 409;
      const active = running.get(attempt.id);
      if (!active) return 410;
      if (attempt.state !== "offered" && attempt.state !== "accepted") return 409;
      try {
        // 发出工单后的 GitHub 改派可能尚未被工作台轮询看到，受理时重新核对源头。
        await active.revalidate();
        return 200;
      } catch (error) {
        if (!(error instanceof IssueVerificationUncertain)) return 503;
        if (running.get(attempt.id) !== active) return 410;
        record?.({ kind: "remote.code", subject: attempt.id, flowId: attempt.flowId, attemptId: attempt.id,
          details: { action: "acceptance-assignment-denied", direction: "from-device", device: device.id,
            repo: attempt.repo, issue: attempt.issue, at: now() } });
        return 403;
      }
    },
    snapshot() {
      const at = now();
      const rows = [...attempts.values()];
      const visible = rows.filter((attempt, index) => unfinished(attempt.state) || index >= rows.length - config.recentAttempts);
      return {
        activityMs: config.activityMs,
        devices: [...online.values()].map(({ device: { instance: _instance, ...device }, at: seen }) => ({
          ...device, ...capacity(device), lastSeen: seen, online: at - seen <= config.offlineMs,
        })),
        codexComparisons: projectCodexComparisons(visible),
        attempts: visible.map(({ instance: _instance, ...attempt }) => {
            if (!attempt.receipt) return { ...attempt, patchDiagnosticSummary: undefined };
            const { candidatePatch: _candidatePatch, codexTiming: storedTiming, codexInterval: _codexInterval, ...receipt } = attempt.receipt;
            const timing = attempt.state === "tested" ? readCodexTiming(storedTiming, attempt.id, receipt.at) : undefined;
            return { ...attempt, receipt: {
              ...receipt, ...(timing && timing.thread === receipt.thread ? { codexTiming: timing } : {}),
            },
              ...(receipt.patchDiagnostics ? { patchDiagnosticSummary: describePatchDiagnostics(receipt.patchDiagnostics) } : {}) };
          }),
      };
    },
    disconnect(id: string) {
      waiters.get(id)?.send();
      online.delete(id);
      for (const [attempt, active] of running) {
        if (attempts.get(attempt)?.device === id) active.interrupt();
      }
      changed();
    },
    close() {
      closed = true;
      for (const entry of waiters.values()) entry.send();
      for (const active of running.values()) active.interrupt();
      changed();
    },
  };
}

export type CodeWorkerPool = ReturnType<typeof createCodeWorkerPool>;
