import { isDeepStrictEqual } from "node:util";
import { isListOf, isPositiveInteger, isRecord, isText } from "../audit/checkpoint-validation.mts";
import type { BusinessEvent, Checkpoint, CheckpointRow } from "../audit/contracts.mts";
import { issuePublisher, issueRevision, type IssueDetail, type IssueTracker } from "../connections/issue-tracker.mts";
import { canWaitForDevice, deviceWaitBinding } from "../delivery/device-wait.mts";
import type { DeliveryFailure } from "../delivery/execution-contracts.mts";
import { restoreIssueClaim } from "../delivery/issue-recovery.mts";
import { issuePhases, type Claim, type RemoteIssueState } from "../delivery/issue-state.mts";
import type { DeliverySpec } from "../delivery/plan.mts";
import { IssueVerificationUncertain, type VerifyIssue } from "../execution/issue-verification.mts";
import type { PatchIssue } from "../execution/local-code-changes.mts";
import { workerCommit, workerDigest } from "../execution/code-worker-protocol.mts";
import { qualityBindingCurrent } from "../planning/dispatch-quality.mts";
import { matchesSourceRefresh } from "./approved-source-refresh.mts";
import { matchesLocalCandidate } from "./approved-local-candidate.mts";
import { readRepairDecision, repairDecisionCard, repairFromReceipt } from "./delivery-review-repair.mts";
import { createIssueDevelopment } from "./issue-development.mts";
import type { ClaimedIssueNumbers } from "./discovered-issue-planning.mts";
import type { IssueDeliveryOptions } from "./issue-dispatch-contracts.mts";
import { issueDispatchSnapshot } from "./issue-dispatch-view.mts";
import { createIssueReviewRepairs } from "./issue-review-repairs.mts";
import { hasPublicationMarker } from "./planned-issue-publication.mts";
import { activePrePrAmendment, amendedSpec } from "./pre-pr-amendment.mts";
import { createPrePrAmendmentAuthorization } from "./pre-pr-amendment-authorization.mts";
import { acceptRepairDelivery, canManageRepairIssues, closeAcceptedRepairIssues, managedRepairRound,
  repairAcceptanceTarget, reusableRepair, sameAcceptedPull, type RepairRound } from "./repair-issue-lifecycle.mts";
import { queueWorkerRecovery, workerScope } from "./worker-recovery.mts";

export type { Claim } from "../delivery/issue-state.mts";
export type { IssueDeliveryOptions } from "./issue-dispatch-contracts.mts";

function retryable(failure: DeliveryFailure | undefined) {
  return failure?.stage === "tests" && failure.reason === "check-failed"
    || failure?.stage === "patch" && !failure.patchIssue && ["format", "match", "size", "empty"].includes(failure.reason);
}
export class IssueActionError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
function remoteIssue(item: Omit<IssueDetail, "body">): RemoteIssueState {
  const { number, title, url, state, assignees, pulls } = item;
  return { number, title, url, state, assignees, pulls, syncedAt: Date.now() };
}

function isStoredPull(value: unknown) {
  return isRecord(value) && isPositiveInteger(value.number) && isText(value.state) && isText(value.url);
}

function storedClaimField(value: unknown, { id }: CheckpointRow): string | undefined {
  if (!isRecord(value)) return "claim";
  if (!isPositiveInteger(value.number) || String(value.number) !== id) return "number";
  for (const field of ["requestId", "claimedBy", "account", "title", "url", "state"] as const) {
    if (!isText(value[field])) return field;
  }
  if (!isText(value.phase) || !Object.hasOwn(issuePhases, value.phase)) return "phase";
  if (typeof value.syncedAt !== "number" || !Number.isFinite(value.syncedAt)) return "syncedAt";
  if (!isListOf(value.assignees, isText)) return "assignees";
  if (!isListOf(value.pulls, isStoredPull)) return "pulls";
  if (value.pull !== undefined && !isStoredPull(value.pull)) return "pull";
  const approval = value.approval;
  if (approval !== undefined && (!isRecord(approval) || !isText(approval.flowId) || !approval.flowId
    || !isText(approval.planId) || !approval.planId || !isPositiveInteger(approval.version) || !isText(approval.issueRevision))) return "approval";
  const delivery = value.delivery;
  if (delivery !== undefined && (!isRecord(delivery) || !isText(delivery.instructions) || !isListOf(delivery.files, isText)
    || !isListOf(delivery.dependsOn, isPositiveInteger) || (delivery.sourcePaths !== undefined && !isListOf(delivery.sourcePaths, isText))
    || (delivery.sourceFrom !== undefined && !isListOf(delivery.sourceFrom, source => isRecord(source)
      && isText(source.path) && isPositiveInteger(source.issue))))) return "delivery";
  for (const field of ["prePrAmendments", "reviewRepairs", "deliveryReviews"] as const) {
    if (value[field] !== undefined && !isListOf(value[field], isRecord)) return field;
  }
  if (value.sourceHandoff !== undefined && (!isRecord(value.sourceHandoff) || !isRecord(value.sourceHandoff.finding))) return "sourceHandoff";
  const local = value.localCandidateRecovery;
  if (local !== undefined && (!isRecord(local) || !isText(local.revision) || !workerCommit.test(local.revision)
    || !isText(local.sha256) || !workerDigest.test(local.sha256))) return "localCandidateRecovery";
  return undefined;
}

export function createIssueDispatch(tracker: IssueTracker, store: Checkpoint<Claim>, verify: VerifyIssue,
  log: (event: BusinessEvent) => boolean, maxActive: number, memberTrackers: ReadonlyMap<string, IssueTracker> = new Map(),
  delivery?: IssueDeliveryOptions, candidateDiscovery = false,
  hasAvailableDevice?: (repo: string, issue: number, flowId: string, requiredFileBytes?: number) => boolean) {
  // 持久化工作台独占数据库。进程内的认领门位于首个异步查询之前，已启动工单永久按仓库与编号去重。
  const claims = new Map<number, Claim>();
  const abort = new AbortController();
  // 常规开发和 PR 续修共用配额，关闭时等待两条流程写完最后的记录。
  const jobs = new Set<Promise<void>>();
  const deliveries = new Set<number>();
  const deviceFileNeeds = new Map<number, { binding: string; bytes: number }>();
  let deviceQueueCursor: number | undefined;
  const reviewJobs = new Map<number, Promise<void>>();
  const reviewUnavailable = new Map<number, string>();
  let pending: { id: string; actor: string; task: Promise<void> } | undefined;
  let refreshing: Promise<void> | undefined;
  let scanning: Promise<void> | undefined;
  let reconciling: Promise<void> | undefined;
  let autoScanning: Promise<void> | undefined;
  let planCandidates: ((claims: ClaimedIssueNumbers, signal: AbortSignal) => Promise<void>) | undefined;
  let startedSourceRefresh = false;
  let candidates: RemoteIssueState[] = [];
  const allowedIssues = delivery && new Set(delivery.specs.keys());
  const connectionFor = (actor: string) => memberTrackers.get(actor) ?? tracker;
  const subject = (number: number) => `${tracker.repo}#${number}`;
  function save(c: Claim, event?: string, patchCheck?: PatchIssue) {
    let failure: Omit<DeliveryFailure, "candidatePatch"> | undefined;
    if (c.failure) {
      const { candidatePatch: _candidatePatch, ...safeFailure } = c.failure;
      failure = safeFailure;
    }
    if (!store.save(String(c.number), c, event ? { kind: "github.issue", subject: subject(c.number),
      ...(c.approval ? { flowId: c.approval.flowId } : {}), details: {
      action: event, ...c.approval, ...(c.target ? { branch: c.target.branch, head: c.target.head } : {}),
      ...(failure ? { failure } : {}), ...(c.retryCount ? { retryCount: c.retryCount } : {}),
      ...(patchCheck ? { patchCheck } : {}),
      ...(c.reviewFix ? { reviewFix: c.reviewFix } : {}),
      ...(c.repairContinuation ? { repairContinuation: c.repairContinuation } : {}),
      ...(c.deviceWait ? { deviceWait: c.deviceWait } : {}),
      ...(event?.startsWith("review-repair-") ? { repair: c.reviewRepairs?.at(-1) } : {}),
      ...(event?.startsWith("repair-acceptance-") ? { acceptance: c.repairAcceptance } : {}),
      ...(event === "account-assigned" ? { codexAccount: c.accountAssignment } : {}),
      ...(event === "worker-retry-queued" || event === "worker-test-recovery-queued" ? { workerAttempt: c.pendingWorkerAttempt ?? c.retriedWorkerAttempt } : {}),
      ...(event === "worker-redispatched" ? { recoveredAttempt: c.retriedWorkerAttempt, workerAttempt: c.recoveryDispatchAttempt } : {}),
      ...(event?.startsWith("dependency-source-") ? { sourceHandoff: c.sourceHandoff } : {}),
      ...(event === "approved-source-refresh" ? { sourceRefresh: c.sourceRefresh, original: c.delivery?.baseRevision } : {}),
      ...(event === "pre-pr-amendment-authorized" ? { amendment: activePrePrAmendment(c) } : {}),
      ...(event === "local-candidate-recheck" ? { localCandidate: c.localCandidateRecovery } : {}),
      ...(activePrePrAmendment(c) ? { amendmentId: activePrePrAmendment(c)?.id } : {}),
      ...(c.pull ? { pull: c.pull.number, ci: c.pull.ci, merge: c.pull.mergeCommit, state: c.pull.state } : {}), actor: c.claimedBy, githubAccount: c.account, phase: c.phase, session: c.sessionId,
    } } : undefined)) throw new IssueActionError(503, "无法保存 GitHub 工单状态。");
    claims.set(c.number, c);
  }
  const reviewVersion = (c: Claim) => {
    const verification = delivery?.review?.version?.(c);
    return JSON.stringify([c.pull?.number, c.pull?.head, c.pull?.baseName, c.approval, c.observedIssueRevision,
      c.observedReviewLink, c.checked?.head === c.pull?.head ? c.checked : undefined, ...(verification ? [verification] : [])]);
  };
  const lastReview = (c: Claim, observed: string) => [...(c.deliveryReviews ?? [])].reverse().find(row => row.observed === observed);
  const activeReviewScope = (c: Claim) => c.observedIssueRevision === c.approval?.issueRevision && c.observedReviewLink === true
    && (delivery?.reviewScopeCurrent?.(c) ?? true);
  const repairTarget = (c: Claim) => activeReviewScope(c) && canManageRepairIssues(c, connectionFor(c.claimedBy))
    ? repairAcceptanceTarget(c, lastReview(c, reviewVersion(c))?.receipt) : undefined;
  function repairProposal(c: Claim) {
    if (!delivery?.publishRepair || !activeReviewScope(c) || !permits(c.claimedBy)) return;
    const connection = connectionFor(c.claimedBy);
    const remote = issuePublisher(connection);
    if (!connection.creation || !remote?.checkoutPublished || !remote.updatePublished) return;
    const observed = reviewVersion(c);
    const receipt = lastReview(c, observed)?.receipt;
    return receipt && repairFromReceipt(connection.repo, c, receipt);
  }
  function currentRepair(c: Claim) {
    const proposal = repairProposal(c);
    return proposal && "fix" in proposal ? proposal : undefined;
  }
  const { dispatchReviewFix, confirmReviewFix } = createIssueReviewRepairs({
    delivery, claims, jobs, maxActive, signal: abort.signal, repo: tracker.repo, connectionFor,
    save, subject, permits, stillAssignee, activeReviewScope, currentRepair,
  });
  function repairDecisions(actor: string) {
    return [...claims.values()].flatMap(c => {
      if (c.claimedBy !== actor || c.reviewFix?.from === c.pull?.head) return [];
      const repair = currentRepair(c);
      if (!repair || c.reviewRepairs?.some(entry => entry.head === repair.fix.head)) return [];
      const managed = canManageRepairIssues(c, connectionFor(c.claimedBy));
      return [{ repair, claim: c, managed, existing: managed ? reusableRepair(c, repair) : undefined }];
    });
  }
  function markRepairClosed(claim: Claim, number: number) {
    const latest = claims.get(claim.number);
    const acceptance = latest?.repairAcceptance;
    if (!latest?.pull || !acceptance || acceptance.packetId !== claim.repairAcceptance?.packetId
      || !sameAcceptedPull(acceptance, latest.pull) || acceptance.closedIssues.includes(number)) return;
    const next = { ...acceptance, closedIssues: [...acceptance.closedIssues, number] };
    save({ ...latest, repairAcceptance: next }, "repair-acceptance-closed-issue");
  }
  function queueReview(c: Claim, connection: IssueTracker, remote: NonNullable<ReturnType<typeof issuePublisher>>, retry: boolean) {
    const review = delivery?.review;
    if (!review || !remote.reviewChanges || !c.approval?.quality || !c.pull?.head || reviewJobs.size >= maxActive || reviewJobs.has(c.number)) return;
    if (!activeReviewScope(c)) return;
    const observed = reviewVersion(c);
    const prior = lastReview(c, observed)?.receipt;
    if (prior && (!retry || prior.implementation && prior.requirements)) return;
    if (reviewUnavailable.get(c.number) === observed && !retry) return;
    reviewUnavailable.delete(c.number);
    const unavailable = () => {
      const latest = claims.get(c.number);
      if (!latest || abort.signal.aborted || reviewVersion(latest) !== observed || !activeReviewScope(latest)) return;
      reviewUnavailable.set(c.number, observed);
      log({ kind: "github.issue", subject: subject(c.number), flowId: c.approval?.flowId, details: {
        action: "delivery-review-unavailable", pull: c.pull?.number, head: c.pull?.head,
      } });
    };
    const job = review(c, connection, remote, abort.signal).then(receipt => {
      const latest = claims.get(c.number);
      if (!latest || abort.signal.aborted || reviewVersion(latest) !== observed || !activeReviewScope(latest)) return;
      if (!receipt) { unavailable(); return; }
      save({ ...latest, deliveryReviews: [...(latest.deliveryReviews ?? []), { observed, receipt, recordedAt: Date.now() }] },
        `delivery-review-${receipt.status}`);
    }).catch(unavailable).finally(() => { reviewJobs.delete(c.number); });
    reviewJobs.set(c.number, job);
  }
  function queueRetry(c: Claim) {
    // 进入远端发布后的尝试只能核对回执。重试沿用原工单的持久化授权和源码版本。
    if (!delivery?.conversation || c.sourceRefresh || c.localCandidateRecovery || c.phase !== "deliveryFailed" || c.target || c.pull || c.pulls.length
      || !c.delivery?.baseRevision || !qualityBindingCurrent(c.approval?.quality)) return;
    // 远端设备一旦接过工单，主机复验失败不能隐式重新启动另一轮 Codex。
    if (delivery.hasWorkerAttempt?.(tracker.repo, c.number)) return;
    const selected = delivery.recoverFailedIssue === c.number;
    // 旧版的一次重试可能已耗尽，但当时尚未引入补丁接收与纠正。只恢复显式选中的旧记录一次。
    const oldFormat = selected && c.retryCount === 1 && c.failure?.stage === "patch" && c.failure.reason === "format" && !c.failure.patchIssue;
    if (!oldFormat && (c.retryCount || !(selected && !c.failure) && !retryable(c.failure))) return;
    save({ ...c, phase: "waiting", retryCount: oldFormat ? 2 : 1, failure: c.failure ?? { stage: "legacy", reason: "unavailable" } },
      oldFormat ? "patch-recovery-queued" : "retry-queued");
  }
  const queueWorkerRetry = (c: Claim) => queueWorkerRecovery(c, { delivery, repo: tracker.repo, save });
  for (const claim of store.load(storedClaimField)) {
    const recovery = restoreIssueClaim(tracker.repo, claim, delivery);
    if (recovery) save(recovery.claim, recovery.action);
    else {
      claims.set(claim.number, claim);
      queueRetry(claim);
    }
  }
  async function refreshClaim(prev: Claim, onlyChanges = false) {
    const observed = remoteIssue(await tracker.read(prev.number));
    const current = claims.get(prev.number);
    if (!abort.signal.aborted && current && current.phase !== "claiming" && current.syncedAt <= prev.syncedAt) {
      if (onlyChanges && current.state === observed.state && current.title === observed.title && current.url === observed.url
        && isDeepStrictEqual(current.assignees, observed.assignees) && isDeepStrictEqual(current.pulls, observed.pulls)) return;
      save({ ...current, ...observed });
    }
  }
  async function reconcileClaims() {
    // 旧记录可能没有发布目标。外部状态可同步，但关联 PR 不能代替经批准的发布回执。
    for (const claim of [...claims.values()]) {
      if (abort.signal.aborted) return;
      if (!claim.target && claim.phase !== "claiming" && !deliveries.has(claim.number)) {
        await refreshClaim(claim, true).catch(() => undefined);
      }
    }
  }
  async function refresh() {
    const entries = [...claims.values()];
    const available = delivery?.conversation ? undefined : await tracker.candidates(new Set(claims.keys()), allowedIssues);
    for (const prev of entries) await refreshClaim(prev);
    if (available) {
      candidates = available.filter(c => !delivery || delivery.specs.has(c.number)).map(c => ({ ...c, pulls: [], syncedAt: Date.now() }));
    }
  }
  async function scanCandidates() {
    const available = await tracker.candidates(new Set(claims.keys()));
    if (abort.signal.aborted) return;
    candidates = available.map(item => remoteIssue({ ...item, pulls: [] }));
  }
  async function execute(c: Claim, item: IssueDetail) {
    const current = () => claims.get(c.number) ?? c;
    let report: string | undefined;
    try {
      report = await verify(item, id => save({ ...current(), sessionId: id }, "connected"), abort.signal,
        accountAssignment => save({ ...current(), accountAssignment }, "account-assigned"));
      save({ ...current(), phase: "done", report }, "completed");
    } catch (error) {
      const uncertain = abort.signal.aborted || error instanceof IssueVerificationUncertain || report !== undefined;
      const stopped: Claim = { ...current(), ...(report === undefined ? {} : { report }), phase: uncertain ? "uncertain" : "failed" };
      try { save(stopped, uncertain ? "reconcile" : "failed"); }
      catch { claims.set(c.number, { ...stopped, phase: "uncertain" }); }
    }
  }
  async function acquire(id: string, actor: string, connection: IssueTracker, account: string,
    issue: IssueDetail, spec?: DeliverySpec, approval?: Claim["approval"]) {
    if (claims.has(issue.number)) throw new IssueActionError(409, "Issue 已在工作台处理。");
    if (issue.state !== "OPEN" || issue.assignees.length) throw new IssueActionError(409, "Issue 已关闭或已有人负责，请刷新。");
    abort.signal.throwIfAborted();
    if (spec && !issuePublisher(connection)) throw new IssueActionError(503, "连接不支持工单交付。");
    let c: Claim = { ...remoteIssue(issue), requestId: id, claimedBy: actor, account, phase: "claiming",
      ...(spec ? { delivery: spec } : {}), ...(approval ? { approval } : {}) };
    save(c, "reserved");
    try {
      await connection.assign(c.number, account);
      const observed = await connection.read(c.number);
      c = { ...c, ...remoteIssue(observed) };
      if (!stillAssignee(c, observed)) {
        save({ ...c, phase: "conflict" }, "conflict");
        throw new IssueActionError(409, "回读负责人冲突或 Issue 已关闭，已停止派发。");
      }
      abort.signal.throwIfAborted();
      if (spec) {
        save({ ...c, phase: "waiting" }, "queued");
        return;
      }
      c = { ...c, phase: "running" };
      save(c, "dispatched");
      const job = execute(c, observed);
      jobs.add(job);
      void job.finally(() => jobs.delete(job));
    } catch (error) {
      if (claims.get(c.number)?.phase === "conflict") throw error;
      save({ ...c, phase: "uncertain", claimUncertain: true }, "reconcile");
      throw new IssueActionError(503, "认领结果待核对，请刷新 GitHub 状态。");
    }
  }
  function stillAssignee(c: Claim, issue: IssueDetail) {
    return issue.state === "OPEN" && (!c.approval || c.approval.issueRevision === issueRevision(issue)) && issue.assignees.length === 1
      && issue.assignees[0]?.toLowerCase() === c.account.toLowerCase();
  }
  const develop = createIssueDevelopment({ delivery, claims, abortSignal: abort.signal, connectionFor,
    save, permits, stillAssignee, queueRetry,
    recordDeferredCleanup(c, artifact) {
      const issue = subject(c.number);
      const action = "device-wait-cleanup-failed";
      if (!log({ kind: "github.issue", subject: issue, flowId: c.approval?.flowId, details: { action, artifact } })) {
        console.warn(action, issue, artifact);
      }
    },
  });
  function dispatchReady(retryRepairs = false) {
    if (!delivery || abort.signal.aborted) return;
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
      if (!c.delivery || c.requestId === pending?.id) continue;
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
  }
  let polling: Promise<void> | undefined;
  async function pollDelivery(retryReviews = false) {
    if (abort.signal.aborted) return;
    let unavailable = false;
    for (const prior of [...claims.values()]) {
      if (!prior.target || (prior.phase !== "uncertain" && prior.phase !== "submitted")) continue;
      if (prior.reviewFix?.state === "running") continue;
      const connection = connectionFor(prior.claimedBy);
      const remote = issuePublisher(connection);
      if (!remote) continue;
      const checkIssue = delivery?.review && remote.reviewChanges && prior.approval?.quality;
      // 已合并的工单可能仍在等复核执行位，继续回读其关联。
      if (!checkIssue && prior.pull?.state === "MERGED" && prior.state === "CLOSED"
        && ["SUCCESS", "FAILURE", "ERROR"].includes(prior.pull.ci ?? "")) continue;
      const pulled = await remote.find(prior.target.branch, prior.target.head, prior.pull?.number)
        .then(pull => ({ pull, failed: false }), () => ({ pull: undefined, failed: true }));
      unavailable ||= pulled.failed;
      const { pull } = pulled;
      if (!pull) continue;
      const issue = checkIssue || (pull.state === "MERGED" && prior.state !== "CLOSED")
        ? await connection.read(prior.number).catch(() => undefined) : undefined;
      const c = claims.get(prior.number);
      if (!c || c.target !== prior.target || abort.signal.aborted) continue;
      if (c.reviewFix?.state === "publishing") {
        confirmReviewFix(c, pull, prior.target);
        continue;
      }
      const changed = JSON.stringify(c.pull) !== JSON.stringify(pull);
      const observedIssueRevision = issue && checkIssue ? issueRevision(issue) : c.observedIssueRevision;
      const observedReviewLink = issue && checkIssue ? issue.pulls.some(other => other.number === pull.number) : c.observedReviewLink;
      if (changed || c.phase !== "submitted" || (issue && issue.state !== c.state) || observedIssueRevision !== c.observedIssueRevision
        || observedReviewLink !== c.observedReviewLink) {
        save({ ...c, ...(issue ? remoteIssue(issue) : {}), pull, phase: "submitted", syncedAt: Date.now(),
          ...(observedIssueRevision ? { observedIssueRevision } : {}), ...(observedReviewLink === undefined ? {} : { observedReviewLink }) },
          changed ? "pull-sync" : undefined);
      }
      const latest = claims.get(c.number);
      if (latest?.phase === "submitted" && issue) {
        queueReview(latest, connection, remote, retryReviews);
        await closeAcceptedRepairIssues(latest, pull, connection, abort.signal, number => markRepairClosed(latest, number))
          .catch(() => { unavailable = true; });
      }
    }
    dispatchReady(retryReviews);
    if (unavailable) throw Error("部分 GitHub PR 暂时无法读取。");
  }
  function syncDelivery(retryReviews = false): Promise<void> {
    if (retryReviews && polling) return polling.catch(() => undefined).then(() => syncDelivery(true));
    polling ??= pollDelivery(retryReviews).finally(() => { polling = undefined; });
    return polling;
  }
  const timer = delivery && setInterval(() => {
    void syncDelivery().catch(() => undefined);
    if (delivery.conversation) {
      reconciling ??= reconcileClaims().finally(() => { reconciling = undefined; });
    }
    if (candidateDiscovery && delivery.conversation) {
      scanning ??= scanCandidates().catch(() => undefined).finally(() => { scanning = undefined; });
      autoScanning ??= planCandidates?.(claims, abort.signal)
        .catch(() => undefined).finally(() => { autoScanning = undefined; });
    }
  }, delivery.pollMs);
  timer?.unref();
  function permits(actor: string) {
    return !memberTrackers.size || memberTrackers.has(actor);
  }
  const amendments = createPrePrAmendmentAuthorization({ claim: number => claims.get(number), save,
    connection: connectionFor, delivery, permits, busy: number => deliveries.has(number), dispatch: dispatchReady,
    latestFailure(c) { const scope = workerScope(tracker.repo, c); return scope && delivery?.failedWorkerAttempt?.(scope); } });
  return {
    snapshot: (canClaim: boolean, actor?: string) => issueDispatchSnapshot(tracker.repo, claims, candidates, canClaim, delivery, actor),
    enableCandidatePlanning(plan: NonNullable<typeof planCandidates>) { planCandidates = plan; },
    permits,
    amendmentClaim(number: number) { const c = claims.get(number); return c && structuredClone(c); },
    amendmentCandidate: amendments.candidate, authorizeAmendment: amendments.authorize,
    repairCards(actor: string) {
      return repairDecisions(actor).map(({ repair, claim, existing }) => repairDecisionCard(repair, claim.syncedAt, existing?.issue));
    },
    hasRepair(id: string) {
      return [...claims.values()].some(claim => claim.reviewRepairs?.some(item => item.id === id) || currentRepair(claim)?.id === id);
    },
    answerRepair(id: string, actor: string, input: unknown) {
      const selected = repairDecisions(actor).find(({ repair }) => repair.id === id);
      if (!selected) return 409;
      const { claim, repair, existing, managed } = selected;
      const answer = readRepairDecision(input, existing?.issue);
      if (!answer) return 422;
      const decision = answer === "declined" ? "declined" : "approved";
      const record: RepairRound = { id, head: repair.fix.head, decision, at: Date.now(),
        ...(decision === "approved" && managed ? { publication: managedRepairRound(repair, answer === "approved" ? existing : undefined) } : {}) };
      try {
        save({ ...claim, reviewRepairs: [...(claim.reviewRepairs ?? []), record] }, `review-repair-${decision}`);
      } catch { return 503; }
      if (decision === "approved") void syncDelivery().catch(() => undefined);
      return 200;
    },
    async acceptRepairs(number: number, actor: string, input: unknown) {
      const current = () => claims.get(number);
      const status = await acceptRepairDelivery(actor, input, current, repairTarget, async (claim, target) => {
        const connection = memberTrackers.get(claim.claimedBy) ?? tracker;
        if (!claim.approval || !claim.target) return false;
        const [issue, pull] = await Promise.all([connection.read(number),
          issuePublisher(connection)?.find(claim.target.branch, target.head, target.pull)]);
        return !!pull && sameAcceptedPull(target, pull) && issueRevision(issue) === claim.approval.issueRevision
          && issue.pulls.some(item => item.number === target.pull);
      }, save);
      if (status === 200) void syncDelivery().catch(() => undefined);
      return status;
    },
    reviewStatus(flowId: string, actor: string, sharedReviewer = false) {
      return [...claims.values()].filter(c => c.approval?.flowId === flowId && (sharedReviewer || c.claimedBy === actor) && c.pull?.head)
        .map(c => {
          const observed = reviewVersion(c);
          const current = activeReviewScope(c);
          const proposedRepair = repairProposal(c);
          const repairs = c.reviewRepairs?.filter(item => item.decision === "approved").map(({ head, issue, id, completedHead }) =>
            ({ head, issue, completedHead, state: c.reviewFix?.repairId === id ? c.reviewFix.state : completedHead ? "complete" : issue ? "linked" : "queued",
              ...(issue ? { url: `https://github.com/${tracker.repo}/issues/${issue}` } : {}) }));
          const latestReview = lastReview(c, observed);
          const acceptance = sharedReviewer && !c.repairAcceptance ? repairTarget(c) : undefined;
          return { number: c.number, pull: c.pull?.number, head: c.pull?.head, running: reviewJobs.has(c.number),
            ...(acceptance ? { acceptRepairs: acceptance } : {}),
            ...(c.repairAcceptance ? { acceptedRepairs: c.repairAcceptance.closedIssues.length } : {}),
            ...(repairs?.length ? { repairs } : {}),
            ...(proposedRepair && "reason" in proposedRepair ? { repairUnavailable: proposedRepair.reason } : {}),
            unavailable: reviewUnavailable.get(c.number) === observed
              || !!c.observedIssueRevision && !current, reviews: (c.deliveryReviews ?? [])
              .map(row => ({ ...row.receipt, ...(row.recordedAt ? { recordedAt: row.recordedAt } : {}), current: current && row === latestReview })) };
        });
    },
    async suggest(number?: number) {
      if (!delivery?.conversation) return [];
      const rows = (await tracker.candidates(new Set(claims.keys()), number === undefined ? undefined : new Set([number])))
        .filter(row => number === undefined || row.number === number);
      const available: IssueDetail[] = [];
      const limit = 8;
      let offset = 0;
      while (offset < rows.length && available.length < limit) {
        const batch = rows.slice(offset, offset + limit - available.length);
        const issues = await Promise.all(batch.map(row => tracker.read(row.number)));
        available.push(...issues.filter(issue => issue.state === "OPEN" && !issue.assignees.length && !issue.pulls.length
          && !claims.has(issue.number) && !hasPublicationMarker(issue.body)));
        offset += batch.length;
      }
      return available;
    },
    async claimApproved(id: string, actor: string, specs: ReadonlyMap<number, DeliverySpec & { issueRevision: string }>,
      approval: Omit<NonNullable<Claim["approval"]>, "issueRevision">, recovering = false) {
      if (!delivery?.conversation || !permits(actor)) throw new IssueActionError(403, "当前成员未获交付权限。");
      if (delivery.requireQuality && !qualityBindingCurrent(approval.quality)) throw new IssueActionError(409, "工单缺少当前质量校验。");
      if (pending) throw new IssueActionError(409, "已有成员正在认领，请重试。");
      const task = (async () => {
        const connection = memberTrackers.get(actor) ?? tracker;
        const account = await connection.account();
        const issues = await Promise.all([...specs.keys()].map(number => connection.read(number)));
        const ready = issues.map(issue => {
          const spec = specs.get(issue.number);
          if (!spec || issueRevision(issue) !== spec.issueRevision) throw new IssueActionError(409, "工单内容已变化，请重新规划。");
          const { issueRevision: revision, ...deliverySpec } = spec;
          const authorization = { ...approval, issueRevision: revision };
          const prior = claims.get(issue.number);
          if (prior && recovering && prior.requestId === id && prior.claimedBy === actor
            && prior.account.toLowerCase() === account.toLowerCase()
            && isDeepStrictEqual(prior.delivery, deliverySpec) && isDeepStrictEqual(prior.approval, authorization)) {
            if (prior.phase === "uncertain" && prior.claimUncertain && stillAssignee(prior, issue)) {
              return { issue, resume: prior, deliverySpec, authorization };
            }
            if (prior.phase === "submitted") return undefined;
            if (["waiting", "waitingDevice", "deviceOffered", "checkingSources", "developing", "readyToPublish", "publishing", "deliveryFailed"].includes(prior.phase)
              && stillAssignee(prior, issue)) return undefined;
          }
          if (prior || issue.state !== "OPEN" || issue.assignees.length || issue.pulls.length) {
            throw new IssueActionError(409, "工单状态已变化，请重新规划。");
          }
          return { issue, deliverySpec, authorization };
        });
        for (const entry of ready) {
          if (!entry) continue;
          if (entry.resume) save({ ...entry.resume, ...remoteIssue(entry.issue), phase: "waiting", claimUncertain: false }, "claim-recovered");
          else await acquire(id, actor, connection, account, entry.issue, entry.deliverySpec, entry.authorization);
        }
      })().finally(() => { pending = undefined; });
      pending = { id, actor, task };
      await task;
      dispatchReady();
    },
    refresh() {
      refreshing ??= (async () => { await refresh(); await syncDelivery(true); })().finally(() => { refreshing = undefined; });
      return refreshing;
    },
    async claim(id: string, actor: string) {
      if (delivery?.conversation) throw new IssueActionError(403, "请从对话的待决策授权本轮工单。");
      if (!permits(actor)) throw new IssueActionError(403, "这位成员还未连接 GitHub 执行账号。");
      function audit(action: string) {
        if (!log({ kind: "github.issue", details: { action, actor, requestId: id } })) throw new IssueActionError(503, "无法记录认领请求。");
      }
      const prior = pending?.id === id ? pending.actor : [...claims.values()].find(c => c.requestId === id)?.claimedBy;
      if (prior) {
        if (prior !== actor) {
          audit("conflict");
          throw new IssueActionError(409, "该请求属于另一位成员。");
        }
        audit("replay");
        return pending?.id === id ? pending.task : undefined;
      }
      if (pending || jobs.size >= maxActive) {
        audit("busy");
        throw new IssueActionError(409, pending ? "已有成员正在认领，请刷新工单。" : "执行中的 GitHub 工单达到并发上限。");
      }
      audit("request");
      const task = (async () => {
        const connection = memberTrackers.get(actor) ?? tracker;
        const account = await connection.account();
        const rows = await connection.candidates(new Set(claims.keys()), allowedIssues);
        const next = rows.find(row => !claims.has(row.number) && (!delivery || delivery.specs.has(row.number)));
        if (!next) throw new IssueActionError(409, "当前没有可领取的无人负责 Issue。");
        await acquire(id, actor, connection, account, await connection.read(next.number), delivery?.specs.get(next.number));
        dispatchReady();
      })().finally(() => { pending = undefined; });
      pending = { id, actor, task };
      return task;
    },
    async close() {
      abort.abort();
      clearInterval(timer);
      await Promise.allSettled([pending?.task, refreshing, polling, scanning, reconciling, autoScanning, ...jobs, ...reviewJobs.values(), amendments.close()]);
    },
  };
}
