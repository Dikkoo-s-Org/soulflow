import { isUnfinishedWorkerAttempt, workerFailureEvidence, type WorkerAttempt, type WorkerFailureScope } from "./attempt.mts";
export type { WorkerAttempt, WorkerFailureScope } from "./attempt.mts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Checkpoint, RecordEvents } from "../../audit/contracts.mts";
import type { RemoteCodeEvent } from "../remote/events.mts";
import { legacyCodeEditFileBytes, readCodeWorkerConfig } from "../../config/runtime.mts";
import { IssueDeviceUnavailable, IssueVerificationUncertain, type ModelStartGuard } from "../../delivery/execution-contracts.mts";
import { contentDigest, type CodeOffer, type CodeReceipt, type CodeWork, type CodeWorkerDevice, type CodexInterval, type CodexTiming,
  readCodexInterval, readCodexTiming, validCodeWork, workerProtocolVersion, workerDigest, modelStartRequest, type ModelStartReceipt } from "./protocol.mts";
import { describePatchDiagnostics } from "../patch-diagnostics.mts";
import { validIsolationDiagnostics } from "../isolation-evidence.mts";
import { projectCodeWorkerSnapshot } from "./snapshot.mts";
import type { Excerpt } from "../codex/attempt.mts";

type Ready = { device: CodeWorkerDevice; send: (offer?: CodeOffer) => void };
type WorkTarget = Pick<CodeWork, "repo" | "issue"> & { plan: Pick<CodeWork["plan"], "flowId"> };
type Running = { offer: CodeOffer; settled: (receipt: CodeReceipt) => void; started: (thread: string) => void; startedReceipt?: string; interrupt: () => void;
  revalidate: () => Promise<void>;
  startGuard?: ModelStartGuard;
  excerpt?: Excerpt;
  excerptRound?: number;
  verifyCandidate?: (receipt: Extract<CodeReceipt, { phase: "failed" }>) => boolean };
const largestFileBytes = (work: CodeWork) => Math.max(0, ...work.files.map(file => file.bytes ?? 0));
const supportsFileBytes = (device: CodeWorkerDevice, bytes: number) => bytes <= (device.editFileBytes ?? legacyCodeEditFileBytes);

export function createCodeWorkerPool(store: Checkpoint<WorkerAttempt, RemoteCodeEvent>, allowed: ReadonlySet<string>,
  config = readCodeWorkerConfig(), now = Date.now, record?: RecordEvents<RemoteCodeEvent>,
  authorize?: (device: string, repo: string, issue: number, flowId: string) => boolean) {
  const permitsWork = (device: string, { repo, issue, plan }: WorkTarget) =>
    authorize?.(device, repo, issue, plan.flowId) ?? true;
  const attempts = new Map(store.load().map(attempt => [attempt.id, attempt]));
  const waiters = new Map<string, Ready>();
  const revalidatingDevices = new Set<string>();
  const online = new Map<string, { device: CodeWorkerDevice; at: number }>();
  const running = new Map<string, Running>();
  const requesting = new Map<string, Promise<number>>();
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

  function disconnectAttempt(entry: WorkerAttempt) {
    const previous = entry.state;
    return save({ ...entry, state: "interrupted", updatedAt: now(),
      ...(previous === "accepted" || previous === "started" ? { awaitingOutcome: previous } : {}) });
  }
  for (const entry of attempts.values()) {
    // 旧版断线只保存传输状态。从原回执摘要区分设备明确中断与主机单方面断线。
    if (entry.state === "interrupted" && entry.receipt && !entry.awaitingOutcome && !entry.lateOutcome) {
      const identity = { id: entry.id, digest: entry.digest, at: entry.receipt.at };
      const known = (["accepted", "started"] as const).find(phase => entry.receipt?.digest === contentDigest(JSON.stringify({
        ...identity, phase, ...(phase === "started" ? { thread: entry.receipt?.thread } : {}),
      })));
      if (known) attempts.set(entry.id, { ...entry, awaitingOutcome: known });
    }
    if (isUnfinishedWorkerAttempt(entry.state) && !disconnectAttempt(entry)) {
      throw Error("无法恢复双机代码派发记录。");
    }
  }

  function capacity(device: Pick<CodeWorkerDevice, "id">) {
    const assigned = [...attempts.values()].filter(row => row.device === device.id && isUnfinishedWorkerAttempt(row.state));
    return { load: assigned.reduce((sum, row) => sum + row.weight, 0), count: assigned.length };
  }

  function availableTargets(work: WorkTarget, requiredFileBytes: number, guarded = false) {
    const repo = work.repo.toLowerCase();
    return [...waiters.values()]
      .filter(({ device }) => allowed.has(device.id) && device.ready && device.repo === repo
        && (!guarded || device.modelStart === true) && supportsFileBytes(device, requiredFileBytes) && permitsWork(device.id, work))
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

  async function modelStartReceipt(device: { id: string; instance: string }, receipt: ModelStartReceipt,
    connected: () => boolean = () => true): Promise<number> {
    const attempt = attempts.get(receipt.id);
    if (!allowed.has(device.id) || !attempt || attempt.device !== device.id || attempt.instance !== device.instance
      || attempt.digest !== receipt.digest || attempt.startVersion !== receipt.version
      || receipt.round > 2 || (attempt.startProcess && attempt.startProcess !== receipt.process)
      || modelStartRequest(device.id, device.instance, receipt) !== receipt.request) return 409;
    const previous = attempt.modelStarts?.find(start => start.id === receipt.request);
    const active = running.get(attempt.id);
    if (receipt.phase === "start-confirmed") {
      if (!previous || previous.version !== receipt.version || (previous.thread && previous.thread !== receipt.thread)) return 409;
      if (previous.thread) return 200;
      // 恢复后仍接收原设备的确证；没有运行闭包时由上层按这些持久化事实对账。
      try { active?.startGuard?.confirm(receipt.request, receipt.thread); } catch { return 503; }
      return save({ ...attempt, modelStarts: (attempt.modelStarts ?? []).map(start => start.id === receipt.request
        ? { ...start, thread: receipt.thread } : start), updatedAt: now() }, true) ? 200 : 503;
    }
    // 已落库的许可仅能由原运行闭包重取。重启、断线、超时均不能复活未知启动。
    if (!active?.startGuard || !["accepted", "started"].includes(attempt.state)) return 410;
    const guard = active.startGuard;
    if (previous) return previous.thread ? 409 : 200;
    if (attempt.modelStarts?.some(start => !start.thread)
      || receipt.round !== (attempt.modelStarts?.length ?? 0) + 1) return 409;
    const key = `${attempt.id}:${receipt.request}`;
    const pending = requesting.get(key);
    if (pending) return pending;
    const request = (async () => {
      try {
        await active.revalidate();
        const current = attempts.get(attempt.id);
        if (!current || running.get(attempt.id) !== active || !allowed.has(device.id)
          || !permitsWork(device.id, current) || !["accepted", "started"].includes(current.state)) return 410;
        if (!connected()) return 403;
        if (current.modelStarts?.some(start => !start.thread)
          || receipt.round !== (current.modelStarts?.length ?? 0) + 1) return 409;
        try { guard.reserve(receipt.request); } catch { return 403; }
        // 占位与本地记录之间失败时保留业务占位，绝不凭超时解锁。
        return save({ ...current, startProcess: receipt.process, updatedAt: now(), modelStarts: [...(current.modelStarts ?? []),
          { id: receipt.request, version: receipt.version }] }, true) ? 200 : 503;
      } catch (error) { return error instanceof IssueVerificationUncertain ? 403 : 503; }
    })();
    requesting.set(key, request);
    try { return await request; } finally { requesting.delete(key); }
  }

  return {
    config,
    modelStartReceipt,
    offersExcerpt: (id: string) => !!running.get(id)?.excerpt,
    async sendExcerpt(device: { id: string; instance: string }, job: { id: string; digest: string; round: number },
      signal: AbortSignal, connected: () => boolean, send: (text: string) => void) {
      const active = running.get(job.id);
      if (!active?.excerpt || (active.excerptRound ?? 0) >= job.round) return;
      const current = () => {
        const row = attempts.get(job.id);
        return !signal.aborted && running.get(job.id) === active && allowed.has(device.id)
          && row?.device === device.id && row.instance === device.instance && row.digest === job.digest
          && ((job.round === 1 && row.state === "accepted") || (job.round === 2 && row.state === "started"))
          // 普通工单的受理只证明首轮。再次生成必须有本轮尚未确认的启动许可。
          && (row.startVersion ? row.modelStarts?.length === job.round && !row.modelStarts.at(-1)?.thread : job.round === 1)
          && permitsWork(device.id, row) && connected();
      };
      if (!current()) return;
      // 只在运行闭包里保留轮次。主机恢复、设备重放都不能重新获取正文。
      active.excerptRound = job.round;
      await active.excerpt(signal, text => { if (current()) send(text); });
    },
    permits: (id: string) => allowed.has(id),
    hasAvailableDevice: (repo: string, issue: number, flowId: string, requiredFileBytes = 0) =>
      !closed && availableTargets({ repo, issue, plan: { flowId } }, requiredFileBytes).length > 0,
    attemptsForIssue: (repo: string, issue: number) => [...attempts.values()].filter(row =>
      row.repo.toLowerCase() === repo.toLowerCase() && row.issue === issue),
    hasAnyAttempt: (repo: string, issue: number) => [...attempts.values()].some(row =>
      row.repo.toLowerCase() === repo.toLowerCase() && row.issue === issue),
    hasAttempt: (repo: string, issue: number) => [...attempts.values()].some(row => row.state !== "cancelled"
      && row.repo.toLowerCase() === repo.toLowerCase() && row.issue === issue),
    failedAttempt(scope: WorkerFailureScope) {
      // 按持久化派发顺序检查最后一次。同一工单有更新的尝试时，不能凭旧回执再次派发。
      const latest = latestForScope(scope);
      if (latest?.state === "failed" && latest.receipt) return { id: latest.id, revision: latest.revision,
        ...(latest.receipt.failureFrom ? { failureFrom: latest.receipt.failureFrom } : {}),
        ...workerFailureEvidence(latest.receipt) };
    },
    confirmedInterruption(scope: WorkerFailureScope) {
      const latest = latestForScope(scope);
      if (latest?.state !== "interrupted" || !latest.receipt) return;
      // 主机超时也会标记中断，但保留上一次回执的摘要。
      const receipt = { id: latest.id, digest: latest.digest, at: latest.receipt.at, phase: "interrupted" };
      if (latest.receipt.digest === contentDigest(JSON.stringify(receipt))) {
        return { id: latest.id, revision: latest.revision };
      }
    },
    testedPatch(scope: WorkerFailureScope) {
      const latest = latestForScope(scope);
      if (latest?.state === "tested" && latest.receipt?.patch) {
        return { id: latest.id, patch: latest.receipt.patch, revision: latest.revision };
      }
    },
    async poll(device: CodeWorkerDevice, signal: AbortSignal) {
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
        && (!replay.offer.startVersion || device.modelStart === true)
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
      if (receipt.phase === "start-request" || receipt.phase === "start-confirmed") return 422;
      const attempt = attempts.get(receipt.id);
      if (!allowed.has(device.id) || !attempt || attempt.device !== device.id ||
          attempt.instance !== device.instance || attempt.digest !== receipt.digest) return 409;
      const { tokenTurns, ...receiptWithoutUsage } = receipt as CodeReceipt & Pick<NonNullable<WorkerAttempt["receipt"]>, "tokenTurns">;
      if (attempt.state === "interrupted") {
        const prior = attempt.receipt;
        // 迟到结果只对账原尝试，不采纳补丁，不唤醒执行器，也不替代缺失的启动确证。
        if (prior && receipt.at >= prior.at) {
          if (tokenTurns && prior.tokenTurns && !isDeepStrictEqual(prior.tokenTurns, tokenTurns)) return 409;
          let reconciled = attempt;
          if (receipt.phase === "tested" || receipt.phase === "failed" || receipt.phase === "interrupted" || receipt.phase === "declined") {
            const digest = contentDigest(JSON.stringify(receiptWithoutUsage));
            if (attempt.lateOutcome && attempt.lateOutcome.digest !== digest) {
              // 设备丢失首次响应后会在重启时用新的时间清账，保留原终态。
              return receipt.phase === "interrupted" ? 410 : 409;
            }
            if (attempt.awaitingOutcome) {
              const { awaitingOutcome: _pending, ...previous } = attempt;
              reconciled = { ...previous, lateOutcome: { at: receipt.at, phase: receipt.phase, digest } };
            }
          }
          if (tokenTurns && !prior.tokenTurns) reconciled = { ...reconciled, receipt: { ...prior, tokenTurns } };
          if (reconciled !== attempt) {
            if (!store.save(attempt.id, reconciled)) return 503;
            attempts.set(attempt.id, reconciled);
          }
        }
        return 410;
      }
      if ((!isUnfinishedWorkerAttempt(attempt.state) && receipt.phase === "interrupted")
          || (isUnfinishedWorkerAttempt(attempt.state) && !running.has(attempt.id))) return 410;
      if (receipt.phase === "accepted" && !permitsWork(device.id, attempt)) {
        record?.({ kind: "remote.code", subject: attempt.id, flowId: attempt.flowId, attemptId: attempt.id,
          details: { action: "acceptance-denied", direction: "from-device", device: device.id,
            repo: attempt.repo, issue: attempt.issue, at: now() } });
        return 403;
      }
      // 旧主机会省略附加证据，重放摘要沿用原协议字段。
      let receiptIdentity: CodeReceipt = receiptWithoutUsage;
      let codexInterval: CodexInterval | undefined;
      if (receipt.phase === "failed" && receipt.failureReason) {
        receiptIdentity = { id: receipt.id, digest: receipt.digest, at: receipt.at, phase: receipt.phase };
      } else if (receipt.phase === "tested") {
        const { codexTiming, codexInterval: interval } = receipt;
        const { codexTiming: _timing, codexInterval: _interval, tokenTurns: _usage, ...tested } = receipt;
        codexInterval = readCodexInterval(interval);
        if (interval !== undefined && (!codexInterval || !codexTiming)) return 422;
        receiptIdentity = tested;
      }
      const digest = contentDigest(JSON.stringify(receiptIdentity));
      const active = running.get(attempt.id);
      if (attempt.startVersion && receipt.phase === "started"
        && !attempt.modelStarts?.some(start => start.thread === receipt.thread)) return 409;
      const notifyStarted = () => {
        if (receipt.phase !== "started" || !active || active.startedReceipt === digest) return;
        // 业务回调可能写库失败；成功返回后才确认，重放仍可补齐尚未成功的开工通知。
        active.started(receipt.thread);
        active.startedReceipt = digest;
      };
      if (attempt.receipt?.digest === digest) {
        // 失败原因不参与原协议摘要，缺失与存在也属于冲突，不能覆盖首次证据。
        if (receipt.phase === "failed" && receipt.failureReason !== attempt.receipt.failureReason) return 409;
        if (receipt.phase === "tested" && receipt.codexTiming && attempt.receipt.codexTiming
          && !isDeepStrictEqual(receipt.codexTiming, attempt.receipt.codexTiming)) return 409;
        if (tokenTurns && !isDeepStrictEqual(tokenTurns, attempt.receipt.tokenTurns)) return 409;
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
      if (receipt.phase === "failed" && receipt.isolation
        && !validIsolationDiagnostics(receipt.isolation, (attempt.files ?? []).map(file => file.path))) return 422;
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
        ...(tokenTurns ? { tokenTurns } : {}),
        ...(codexTiming ? { codexTiming } : {}),
        ...(codexInterval ? { codexInterval } : {}),
        ...(receipt.phase === "tested" && receipt.patchDiagnostics ? { patchDiagnostics: receipt.patchDiagnostics } : {}),
        ...(receipt.phase === "failed" && (attempt.state === "accepted" || attempt.state === "started")
          ? { failureFrom: attempt.state, ...workerFailureEvidence(receipt) } : {}) } }, true)) return 503;
      const current = online.get(device.id);
      if (current) current.at = now();
      notifyStarted();
      if (!isUnfinishedWorkerAttempt(receipt.phase)) active?.settled(receipt);
      changed();
      return 200;
    },
    async execute(work: CodeWork, signal: AbortSignal, timeoutMs: number, started: (thread: string) => void,
      revalidate: (signal: AbortSignal) => Promise<void>,
      verifyCandidate?: (receipt: Extract<CodeReceipt, { phase: "failed" }>) => boolean,
      offered?: (attemptId: string) => void, deferIfNoDevice = false, startGuard?: ModelStartGuard, optionalContext?: string,
      excerpt?: Excerpt) {
      if (!validCodeWork(work, config)) throw Error("已批准的远端工单上下文无效。");
      if (startGuard && !workerDigest.test(startGuard.version)) throw Error("模型启动证据版本无效。");
      if ([...attempts.values()].some(row => row.repo.toLowerCase() === work.repo.toLowerCase() && row.issue === work.issue
        && (row.awaitingOutcome || row.modelStarts?.some(start => !start.thread)))) throw new IssueVerificationUncertain("needs-reconciliation");
      const availabilityDeadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const weight = work.files.length;
      const requiredFileBytes = largestFileBytes(work);
      const pickTarget = () => availableTargets(work, requiredFileBytes, !!startGuard)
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
        const buildOffer = (payload: CodeWork) => ({ id, digest: contentDigest(JSON.stringify(payload)),
          version: workerProtocolVersion, work: payload, ...(startGuard ? { startVersion: startGuard.version } : {}) });
        // 可选资料放不下时仍派发原任务。占位前确定唯一载荷，回执和重连都核对这份摘要。
        const supplemented = optionalContext && Buffer.byteLength(optionalContext) <= (device.maxContextBytes ?? 0)
          ? { ...work, context: optionalContext } : undefined;
        let offer = buildOffer(supplemented && validCodeWork(supplemented, config) ? supplemented : work);
        const budget = Math.min(config.messageBytes, device.messageBytes ?? 0);
        if (offer.work !== work && Buffer.byteLength(JSON.stringify({ offer })) > budget) offer = buildOffer(work);
        const { digest } = offer;
        if (Buffer.byteLength(JSON.stringify({ offer })) > config.messageBytes) throw Error("工单上下文超过设备接收上限。");
        const assignedAt = now();
        const attempt: WorkerAttempt = { id, device: device.id, name: device.name, instance: device.instance, repo: work.repo, issue: work.issue,
          revision: work.revision, digest, issueRevision: work.issueRevision,
          flowId: work.plan.flowId, state: "offered", assignedAt, updatedAt: assignedAt,
          plan: work.plan, slots: device.slots, assignedLoad: target.load, weight, files: work.files,
          ...(startGuard ? { startVersion: startGuard.version } : {}) };
        if (!save(attempt)) throw Error("无法保存设备派发记录。");
        try { offered?.(id); }
        catch (error) {
          // 记录派发的业务状态失败时，撤销尚未发出的 offer，避免设备执行位永久占用。
          const pending = attempts.get(id);
          if (pending && isUnfinishedWorkerAttempt(pending.state)) {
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
            if (current && isUnfinishedWorkerAttempt(current.state)) disconnectAttempt(current);
            settle();
          };
          running.set(id, { offer, settled: settle, started, interrupt: interrupted,
            ...(excerpt ? { excerpt } : {}),
            ...(startGuard ? { startGuard } : {}),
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
    snapshot(privateFlows?: ReadonlySet<string>) {
      const at = now();
      const devices = [...online.values()].map(({ device, at: lastSeen }) => ({ ...device, ...capacity(device), lastSeen }));
      const visible = [...attempts.values()].filter(attempt => !privateFlows?.has(attempt.flowId));
      return projectCodeWorkerSnapshot(visible, devices, at, config);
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
