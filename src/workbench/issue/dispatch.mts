import { isDeepStrictEqual } from "node:util";
import type { Checkpoint } from "../../audit/contracts.mts";
import type { GitHubIssueEvent } from "../../delivery/issue/events.mts";
import type { IssueDetail, IssueTracker } from "../../connections/issue-tracker.mts";
import { IssueDeliverySourcesChanged, type ModelStartGuard, type TaskEvidenceControl } from "../../delivery/execution-contracts.mts";
import type { DeliveryFailure, VerifyIssue } from "../../delivery/execution-contracts.mts";
import { restoreIssueClaim } from "../../delivery/issue/recovery.mts";
import { observeRemoteIssue, type Claim, type RemoteIssueState, type StoredClaim } from "../../delivery/issue/state.mts";
import type { PatchIssue } from "../../execution/local-code-changes.mts";
import { qualityBindingCurrent } from "../../planning/tickets/quality/policy.mts";
import { activePrePrAmendment } from "./amendment/record.mts";
import { createIssueClaims, stillAssignee } from "./claims.mts";
import { createIssueDevelopment } from "./development.mts";
import type { ClaimedIssueNumbers } from "./discovery.mts";
import { IssueActionError, type IssueDeliveryOptions } from "./contracts.mts";
import { storedClaimField } from "./checkpoint.mts";
import { createIssueDeliveryPoll } from "./poll.mts";
import { createIssueReadyQueue } from "./ready-queue.mts";
import { issueDispatchSnapshot } from "./view.mts";
import type { IssueUsage } from "./usage.mts";
import { createIssueReviewRepairs } from "./repair/dispatch.mts";
import { issuePublicationKeys } from "./publication.mts";
import { createPrePrAmendmentAuthorization } from "./amendment/authorization.mts";
import { createIssueDeliveryReviews } from "./reviews.mts";
import { queueWorkerRecovery, workerScope } from "./recovery/worker.mts";
import { createIssueAutoMerge, type AutoMergeDispatchOptions } from "./auto-merge.mts";
import { projectExperienceDraft } from "../../planning/delivery-review.mts";

export class GitHubCandidateReadError extends Error {
  constructor(stage: "list" | "body") {
    super(stage === "list" ? "查询 GitHub 候选工单清单失败，可以重试。" : "读取 GitHub 候选工单正文失败，可以重试。");
  }
}

export type { Claim } from "../../delivery/issue/state.mts";
export { IssueActionError, type IssueDeliveryOptions } from "./contracts.mts";

function retryable(failure: DeliveryFailure | undefined) {
  return failure?.stage === "tests" && failure.reason === "check-failed"
    || failure?.stage === "patch" && !failure.patchIssue && ["format", "match", "size", "empty"].includes(failure.reason);
}
export function createIssueDispatch(tracker: IssueTracker, store: Checkpoint<StoredClaim, GitHubIssueEvent>, verify: VerifyIssue,
  log: (event: GitHubIssueEvent) => boolean, maxActive: number, memberTrackers: ReadonlyMap<string, IssueTracker> = new Map(),
  delivery?: IssueDeliveryOptions, candidateDiscovery = false,
  hasAvailableDevice?: (repo: string, issue: number, flowId: string, requiredFileBytes?: number) => boolean, usage?: IssueUsage,
  mergeOptions?: AutoMergeDispatchOptions) {
  // 持久化工作台独占数据库，已启动工单按仓库与编号去重。
  const claims = new Map<number, StoredClaim>();
  const abort = new AbortController();
  // 常规开发和 PR 续修共用配额，关闭时等待两条流程写完最后的记录。
  const jobs = new Set<Promise<void>>();
  const deliveries = new Set<number>();
  let refreshing: Promise<void> | undefined;
  let scanning: Promise<void> | undefined;
  let reconciling: Promise<void> | undefined;
  let autoScanning: Promise<void> | undefined;
  let planCandidates: ((claims: ClaimedIssueNumbers, signal: AbortSignal) => Promise<void>) | undefined;
  let candidates: RemoteIssueState[] = [];
  const allowedIssues = delivery && new Set(delivery.specs.keys());
  const connectionFor = (actor: string) => memberTrackers.get(actor) ?? tracker;
  const subject = (number: number) => `${tracker.repo}#${number}`;
  function save(c: StoredClaim, event?: string, patchCheck?: PatchIssue) {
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
  function saveStopped(owner: Claim, stopped: Claim, event: string, retryDevelopment = false) {
    const previous = claims.get(owner.number);
    if (!previous || stopped.number !== owner.number || previous.requestId !== owner.requestId
      || previous.claimedBy !== owner.claimedBy || previous.account !== owner.account) return false;
    try {
      save(stopped, event);
      if (retryDevelopment) queueRetry(stopped);
      return true;
    } catch {
      // 重试入队也可能写失败。只替换本次补偿前的记录或刚保存的停止记录。
      const latest = claims.get(owner.number);
      if (latest === previous || latest === stopped) claims.set(owner.number, { ...stopped, phase: "uncertain" });
      return false;
    }
  }
  let evidence: TaskEvidenceControl | undefined;
  const version = (claim: Claim) => evidence?.version(claim.requestId, claim.number);
  function guard(owner: Claim): ModelStartGuard | undefined {
    const control = evidence;
    const expected = version(owner);
    if (expected === false) throw new IssueDeliverySourcesChanged();
    if (!control || !expected) return;
    const { number, requestId } = owner;
    return {
      version: expected,
      reserve(id) {
        const claim = claims.get(number);
        if (!claim || claim.requestId !== requestId || !permits(claim.claimedBy)
          || !isDeepStrictEqual(claim.approval, owner.approval) || !isDeepStrictEqual(claim.delivery, owner.delivery)
          || delivery?.reviewScopeCurrent?.(claim) === false || abort.signal.aborted) throw new IssueDeliverySourcesChanged();
        control.reserve(requestId, number, expected, id);
      },
      confirm(id, thread) {
        if (!control.confirm(requestId, number, expected, id, thread)) throw new IssueDeliverySourcesChanged();
      },
    };
  }
  function reconcileStarts() {
    const workers = delivery?.automaticWorkerRepair;
    if (!workers || !evidence) return;
    for (const claim of claims.values()) {
      for (const attempt of workers.attemptsForIssue(tracker.repo, claim.number)) {
        for (const start of attempt.modelStarts ?? []) {
          if (start.thread) evidence.confirm(claim.requestId, claim.number, start.version, start.id, start.thread);
        }
      }
    }
  }
  // PR 续修直接调用 prepare，也要从原认领绑定逐轮许可。
  if (delivery?.conversation) {
    const { prepare, reviewScopeCurrent } = delivery;
    const repairs = new WeakMap<object, string>();
    delivery = { ...delivery,
      ...(reviewScopeCurrent ? { reviewScopeCurrent(claim: Claim) {
        const expected = claim.reviewFix && repairs.get(claim.reviewFix);
        return (!expected || expected === version(claim)) && reviewScopeCurrent(claim);
      } } : {}),
      async prepare(input, ...rest) {
        const claim = claims.get(input.number);
        const startGuard = input.startGuard ?? (claim && guard(claim));
        if (input.reviewTarget && claim?.reviewFix && startGuard) repairs.set(claim.reviewFix, startGuard.version);
        const prepared = await prepare(startGuard ? { ...input, startGuard } : input, ...rest);
        if (claim && startGuard && version(claim) !== startGuard.version) throw new IssueDeliverySourcesChanged();
        return prepared;
      },
    };
  }
  const reviews = createIssueDeliveryReviews({ claims, delivery, repo: tracker.repo, signal: abort.signal, maxActive,
    connectionFor, save, log, permits, syncDelivery: () => syncDelivery() });
  const autoMerge = mergeOptions && delivery
    && createIssueAutoMerge(mergeOptions, tracker.repo, claims, reviews.currentDeliveryReview, abort.signal, log);
  const { activeReviewScope, currentRepair, queueReview, markRepairClosed } = reviews;
  const { dispatchReviewFix, confirmReviewFix } = createIssueReviewRepairs({
    delivery, claims, jobs, maxActive, signal: abort.signal, repo: tracker.repo, connectionFor,
    save, subject, permits, stillAssignee, activeReviewScope, currentRepair,
  });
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
    const observed = observeRemoteIssue(await tracker.read(prev.number));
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
    candidates = available.map(item => observeRemoteIssue({ ...item, pulls: [] }));
  }
  const issueDevelopment = (options = delivery) => createIssueDevelopment({ delivery: options, claims, guard, version, abortSignal: abort.signal, connectionFor,
    save, permits, stillAssignee,
    refusedBeforeStart(claim, expected) {
      const id = claim.deviceWait?.offered;
      if (!id) return true;
      const attempt = delivery?.automaticWorkerRepair?.attemptsForIssue(tracker.repo, claim.number).find(row => row.id === id);
      return attempt?.state === "failed" && attempt.startVersion === expected && !attempt.modelStarts?.length
        && attempt.receipt?.failureFrom === "accepted" && attempt.receipt.failureStage === "codex";
    },
    saveStoppedAndRetry: (owner, stopped, event) => saveStopped(owner, stopped, event, true),
    recordDeferredCleanup(c, artifact) {
      const issue = subject(c.number);
      const action = "device-wait-cleanup-failed";
      if (!log({ kind: "github.issue", subject: issue, flowId: c.approval?.flowId, details: { action, artifact } })) {
        console.warn(action, issue, artifact);
      }
    },
  });
  const develop = issueDevelopment();
  const claiming = createIssueClaims({ claims, jobs, maxActive, delivery, allowedIssues, signal: abort.signal,
    evidenceVersion: (id, number) => evidence?.version(id, number),
    connectionFor, permits, save, saveStopped, log, verify, dispatchReady: () => dispatchReady() });
  const dispatchReady = createIssueReadyQueue({
    tracker, delivery, claims, signal: abort.signal, maxActive, jobs, deliveries, pendingRequest: claiming.pendingRequest,
    evidenceReady: claim => version(claim) !== false
      && (!claim.prepared && !claim.issueCandidates?.length && !claim.localCandidateRecovery
        || evidence?.hasCurrentStart(claim.requestId, claim.number) !== false),
    dispatchReviewFix, queueWorkerRetry, connectionFor, save, permits, hasAvailableDevice,
    develop: automatic => automatic ? issueDevelopment(automatic) : develop,
  });

  const polling = createIssueDeliveryPoll({ claims, delivery, signal: abort.signal, connectionFor,
    confirmReviewFix, save, queueReview, markRepairClosed, dispatchReady });
  const syncDelivery = autoMerge ? autoMerge.afterSync(polling.sync) : polling.sync;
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
  function planningEligible(issue: IssueDetail) {
    if (issue.state !== "OPEN" || issue.assignees.length || issue.pulls.length || claims.has(issue.number)) return false;
    const keys = issuePublicationKeys(issue.body);
    // 普通会话和修复工单的发布标记仍由原批准流程接管。
    const key = keys[0];
    return key === undefined || (keys.length === 1 && delivery?.isStageBackfillIssue?.(key, issue.number) === true);
  }
  const amendments = createPrePrAmendmentAuthorization({ claim: number => claims.get(number), save,
    connection: connectionFor, delivery, permits, busy: number => deliveries.has(number), dispatch: dispatchReady,
    latestFailure(c) { const scope = workerScope(tracker.repo, c); return scope && delivery?.failedWorkerAttempt?.(scope); } });
  return {
    registerTaskEvidence(control: TaskEvidenceControl) {
      if (evidence && !evidence.closed()) throw Error("本仓已注册任务证据协调器。");
      evidence = control;
      reconcileStarts();
      return reconcileStarts;
    },
    snapshot: (canClaim: boolean, actor?: string) => issueDispatchSnapshot(tracker.repo, claims, candidates, canClaim, delivery, actor, usage),
    enableCandidatePlanning(plan: NonNullable<typeof planCandidates>) { planCandidates = plan; },
    permits,
    deviceRepair: delivery?.executionMode === "device" && !!delivery.automaticWorkerRepair,
    amendmentClaim(number: number) { const c = claims.get(number); return c && structuredClone(c); },
    amendmentCandidate: amendments.candidate, authorizeAmendment: amendments.authorize,
    repairCards: reviews.repairCards, hasRepair: reviews.hasRepair, answerRepair: reviews.answerRepair,
    acceptRepairs: reviews.acceptRepairs, reviewStatus: reviews.reviewStatus,
    experienceDrafts() {
      return [...claims.values()].flatMap(claim => {
        const pull = claim.pull;
        if (claim.claimedBy !== "personal" || !pull?.head || pull.state === "CLOSED") return [];
        // 与交付共用当前范围核对，不能根据历史列表里的最后一条通过记录推断。
        const receipt = reviews.currentDeliveryReview(claim);
        const draft = projectExperienceDraft({ repo: tracker.repo, issue: claim.number, pull: pull.number, head: pull.head }, receipt);
        return draft ? [draft] : [];
      });
    },
    async planningCandidates(excluded?: ReadonlySet<number>, allowed?: ReadonlySet<number>) {
      if (!delivery?.conversation) return [];
      const rows = await tracker.candidates(excluded, allowed);
      const available: IssueDetail[] = [];
      for (const { number } of rows) {
        if (abort.signal.aborted) return [];
        if (excluded?.has(number) || (allowed && !allowed.has(number))) continue;
        const issue = await tracker.read(number).catch(() => undefined);
        if (issue?.number === number && planningEligible(issue)) available.push(issue);
      }
      return available;
    },
    async suggest(number?: number) {
      if (!delivery?.conversation) return [];
      let listed: Awaited<ReturnType<IssueTracker["candidates"]>>;
      try {
        listed = await tracker.candidates(new Set(claims.keys()), number === undefined ? undefined : new Set([number]));
      } catch {
        throw new GitHubCandidateReadError("list");
      }
      const rows = listed.filter(row => number === undefined || row.number === number);
      const available: IssueDetail[] = [];
      const limit = 8;
      let offset = 0;
      while (offset < rows.length && available.length < limit) {
        const batch = rows.slice(offset, offset + limit - available.length);
        let issues: IssueDetail[];
        try {
          issues = await Promise.all(batch.map(row => tracker.read(row.number)));
        } catch {
          // 任一正文缺失都会使本轮候选不完整，不能继续选单。
          throw new GitHubCandidateReadError("body");
        }
        available.push(...issues.filter((issue, index) => issue.number === batch[index]?.number && planningEligible(issue)));
        offset += batch.length;
      }
      return available;
    },
    claimApproved: claiming.claimApproved,
    refresh() {
      refreshing ??= (async () => { await refresh(); await syncDelivery(true); })().finally(() => { refreshing = undefined; });
      return refreshing;
    },
    claim: claiming.claim,
    async close() {
      abort.abort();
      clearInterval(timer);
      await Promise.allSettled([claiming.current(), refreshing, polling.current(), autoMerge?.current(), scanning, reconciling,
        autoScanning, ...jobs, ...reviews.pending(), amendments.close()]);
    },
  };
}
