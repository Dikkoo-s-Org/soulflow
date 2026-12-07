import { isDeepStrictEqual } from "node:util";
import type { IssueTracker } from "../connections/issue-tracker.mts";
import type { Claim } from "../delivery/issue-state.mts";
import type { createIssueDevelopment } from "./issue-development.mts";
import type { IssueDeliveryOptions } from "./issue-dispatch-contracts.mts";
import { workerScope } from "./worker-recovery.mts";
import { canWaitForDevice, deviceWaitBinding } from "../delivery/device-wait.mts";
import { qualityBindingCurrent } from "../planning/dispatch-quality.mts";
import { matchesSourceRefresh } from "./approved-source-refresh.mts";
import { matchesLocalCandidate } from "./approved-local-candidate.mts";
import { activePrePrAmendment, amendedSpec } from "./pre-pr-amendment.mts";

type Options = {
  tracker: IssueTracker;
  delivery: IssueDeliveryOptions | undefined;
  claims: ReadonlyMap<number, Claim>;
  signal: AbortSignal;
  maxActive: number;
  jobs: Set<Promise<void>>;
  deliveries: Set<number>;
  pendingRequest: () => string | undefined;
  dispatchReviewFix: (retry: boolean) => void;
  queueWorkerRetry: (claim: Claim) => Claim;
  connectionFor: (actor: string) => IssueTracker;
  save: (claim: Claim, event: string) => void;
  permits: (actor: string) => boolean;
  hasAvailableDevice: ((repo: string, issue: number, flowId: string, requiredFileBytes?: number) => boolean) | undefined;
  develop: ReturnType<typeof createIssueDevelopment>;
};

export function createIssueReadyQueue({ tracker, delivery, claims, signal, maxActive, jobs, deliveries, pendingRequest,
  dispatchReviewFix, queueWorkerRetry, connectionFor, save, permits, hasAvailableDevice, develop }: Options) {
  const deviceFileNeeds = new Map<number, { binding: string; bytes: number }>();
  let deviceQueueCursor: number | undefined;
  let startedSourceRefresh = false;

  return function dispatchReady(retryRepairs = false) {
    if (!delivery || signal.aborted) return;
    dispatchReviewFix(retryRepairs);
    if (jobs.size >= maxActive) return;
    // 最终选机落空后，后续轮询沿队列继续，避免多张工单轮流落空时挡住后面的工单。
    let queue: Iterable<Claim> = claims.values();
    if (deviceQueueCursor !== undefined) {
      const ordered = [...queue];
      const next = ordered.findIndex(item => item.number === deviceQueueCursor) + 1;
      queue = [...ordered.slice(next), ...ordered.slice(0, next)];
    }
    for (const item of queue) {
      if (jobs.size >= maxActive) break;
      if ((delivery.conversation && item.state === "CLOSED") || deliveries.has(item.number)) continue;
      const c = queueWorkerRetry(item);
      if (!c.delivery || c.requestId === pendingRequest()) continue;
      const requestedRecoveryAttempt = delivery.sourceRefresh?.attemptId;
      const claimTracker = connectionFor(c.claimedBy);
      const recoveryScope = c.pendingWorkerAttempt ? workerScope(claimTracker.repo, c) : undefined;
      const pendingRecoveryReady = !c.pendingWorkerAttempt || (!!requestedRecoveryAttempt
        && requestedRecoveryAttempt === c.pendingWorkerAttempt
        && delivery.recoverDeviceTestAttempts?.has(c.pendingWorkerAttempt)
        && recoveryScope
        && delivery.failedWorkerAttempt?.(recoveryScope)?.id === c.pendingWorkerAttempt);
      const refresh = !startedSourceRefresh && pendingRecoveryReady && delivery.sourceRefresh && matchesSourceRefresh(c, delivery.sourceRefresh)
        && delivery.reviewScopeCurrent?.(c) && delivery.reviewSourceHandoff
        && (delivery.sourceRefresh.attemptId ? c.pendingWorkerAttempt === delivery.sourceRefresh.attemptId
          : delivery.hasWorkerAttempt?.(tracker.repo, c.number) === false) ? delivery.sourceRefresh : undefined;
      // 旧版重派记录没有单独的 pending 标记。无论当前失败阶段或重试计数如何，
      // 只要旧尝试尚未确认完成源码复核后的新派发，就不能落入普通派发路径。
      const legacyRecovery = !c.recoveryDispatchAttempt && ["waiting", "uncertain"].includes(c.phase)
        && !!c.retriedWorkerAttempt;
      if ((c.pendingWorkerAttempt || legacyRecovery) && (delivery.executionMode === "local" || !refresh)) {
        if (c.phase !== "uncertain") save({ ...c, phase: "uncertain" }, "worker-recovery-configuration-required");
        continue;
      }
      const recoverCheckedHead = delivery.executionMode !== "local" && c.phase === "deliveryFailed"
        && !c.attemptedCheckedRecovery && !c.target && !c.pull && !c.pulls.length
        && c.failure?.stage === "preflight" && c.failure.reason === "unavailable" && !c.delivery.dependsOn.length
        && delivery.reviewScopeCurrent?.(c) ? delivery.recoverCheckedHeads?.[String(c.number)] : undefined;
      const requestedCandidate = delivery.localCandidates?.get(c.number);
      const localCandidate = requestedCandidate && delivery.conversation && delivery.executionMode === "local"
        && matchesLocalCandidate(claimTracker.repo, c, requestedCandidate) && permits(c.claimedBy)
        && delivery.reviewScopeCurrent?.(c) && delivery.hasAnyWorkerAttempt?.(claimTracker.repo, c.number) === false ? requestedCandidate : undefined;
      if (c.phase !== "waiting" && c.phase !== "waitingDevice" && c.phase !== "readyToPublish" && !recoverCheckedHead && !refresh && !localCandidate) continue;
      if (c.phase === "waitingDevice" && c.deviceWait && (!canWaitForDevice(claimTracker.repo, c, delivery)
        || c.deviceWait.binding !== deviceWaitBinding(claimTracker.repo, c))) continue;
      if (c.approval && !delivery.conversation) continue;
      if (delivery.requireQuality && !qualityBindingCurrent(c.approval?.quality)) {
        save({ ...c, phase: "uncertain" }, "quality-check-required");
        continue;
      }
      if (!c.approval && !isDeepStrictEqual(delivery.specs.get(c.number), c.delivery)) {
        save({ ...c, phase: "uncertain" }, "authorization-changed");
        continue;
      }
      const upstream = c.delivery.dependsOn.map(number => claims.get(number)?.pull);
      if (!upstream.every(pull => pull?.state === "MERGED" && pull.mergeCommit)) continue;
      const checkSources = !!(c.delivery.sourceFrom?.length && delivery.reviewSourceHandoff);
      const amendment = activePrePrAmendment(c);
      const canWait = canWaitForDevice(claimTracker.repo, c, delivery);
      const deviceWait = c.deviceWait ?? (canWait
        ? { version: 1 as const, binding: deviceWaitBinding(claimTracker.repo, c) } : undefined);
      // 没有设备能接单时保留原审批与等待绑定，把执行位留给后续就绪工单。
      const deferIfNoDevice = !!hasAvailableDevice && canWait && !!deviceWait && !refresh && !recoverCheckedHead
        && (c.phase === "waiting" || c.phase === "waitingDevice");
      const measured = deviceFileNeeds.get(c.number);
      const requiredFileBytes = measured && measured.binding === deviceWait?.binding ? measured.bytes : undefined;
      if (deferIfNoDevice && c.approval
        && !hasAvailableDevice?.(claimTracker.repo, c.number, c.approval.flowId, requiredFileBytes)) {
        if (c.phase !== "waitingDevice" || !c.deviceWait) save({ ...c, phase: "waitingDevice", deviceWait }, "waiting-device");
        continue;
      }
      // 新一轮核对开始时，旧基线的「无需回执」已无法解释本轮状态。
      const { handoffReleaseNotRequired: _priorReleaseRequirement, ...freshSourceCheck } = c;
      const selected: Claim = localCandidate ? { ...c, phase: "developing",
        localCandidateRecovery: { revision: localCandidate.revision, sha256: localCandidate.sha256 } }
        : recoverCheckedHead ? { ...c, attemptedCheckedRecovery: true, phase: "developing" }
        : c.phase === "readyToPublish" ? c : { ...(checkSources ? freshSourceCheck : c),
          ...(refresh ? { sourceRefresh: { ...c.sourceRefresh, revision: refresh.revision, state: "reviewing" } } : {}),
          ...(refresh && amendment ? { sourceRefresh: { ...c.sourceRefresh, revision: refresh.revision,
            state: "reviewing", amendmentId: amendment.id } } : {}),
          ...(deviceWait ? { deviceWait } : {}), phase: checkSources ? "checkingSources" : deviceWait ? "waitingDevice" : "developing" };
      if (selected !== c) save(selected, localCandidate ? "local-candidate-recheck" : refresh ? "approved-source-refresh" : recoverCheckedHead ? "checked-recovery-queued" : checkSources ? "dependency-source-checking"
        : c.retriedWorkerAttempt ? "worker-redispatched" : upstream.length ? "woken" : "dispatched");
      if (refresh) startedSourceRefresh = true;
      deliveries.add(c.number);
      if (deviceQueueCursor !== undefined) deviceQueueCursor = c.number;
      const job = develop(selected, amendedSpec(c) ?? c.delivery, upstream.map(pull => pull?.mergeCommit ?? ""), recoverCheckedHead, deferIfNoDevice, localCandidate)
        .then(bytes => {
          if (bytes === undefined || !deviceWait) {
            deviceFileNeeds.delete(c.number);
            return;
          }
          deviceFileNeeds.set(c.number, { binding: deviceWait.binding, bytes });
          deviceQueueCursor ??= c.number;
        });
      jobs.add(job);
      void job.finally(() => {
        jobs.delete(job);
        deliveries.delete(c.number);
        const pending = claims.get(c.number)?.pendingWorkerAttempt;
        const scope = workerScope(tracker.repo, c);
        if (refresh?.attemptId && pending === refresh.attemptId && scope
          && delivery.failedWorkerAttempt?.(scope)?.id === refresh.attemptId) startedSourceRefresh = false;
      });
    }
  };
}
