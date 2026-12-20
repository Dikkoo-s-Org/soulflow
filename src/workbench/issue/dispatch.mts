import { isDeepStrictEqual } from "node:util";
import type { Checkpoint } from "../../audit/contracts.mts";
import type { GitHubIssueEvent } from "../../delivery/issue/events.mts";
import { issuePublisher, issueRevision, samePullRevision, type IssueDetail, type IssuePull, type IssueTracker } from "../../connections/issue-tracker.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import type { TakeoverRecord, TakeoverVerification } from "../../delivery/issue/repair.mts";
import { IssueDeliverySourcesChanged, type ModelStartGuard, type TaskEvidenceControl } from "../../delivery/execution-contracts.mts";
import type { DeliveryFailure, VerifyIssue, WorkerProof } from "../../delivery/execution-contracts.mts";
import { restoreIssueClaim } from "../../delivery/issue/recovery.mts";
import { observeRemoteIssue, type Claim, type RemoteIssueState, type StoredClaim } from "../../delivery/issue/state.mts";
import type { PatchIssue } from "../../execution/local-code-changes.mts";
import { qualityBindingCurrent } from "../../planning/tickets/quality/policy.mts";
import { activePrePrAmendment } from "./amendment/record.mts";
import { createIssueClaims, stillAssignee } from "./claims.mts";
import { createIssueDevelopment } from "./development.mts";
import { deliveryFacts } from "./experience.mts";
import type { ClaimedIssueNumbers } from "./discovery.mts";
import { IssueActionError, readTakeoverRequest, type IssueDeliveryOptions } from "./contracts.mts";
import { storedClaimField } from "./checkpoint.mts";
import { createIssueDeliveryPoll } from "./poll.mts";
import { createIssueReadyQueue } from "./ready-queue.mts";
import { issueDispatchSnapshot, resolutionEvidence } from "./view.mts";
import type { IssueUsage } from "./usage.mts";
import { createIssueReviewRepairs } from "./repair/dispatch.mts";
import type { AutomaticRepair } from "./repair/proposal.mts";
import { issuePublicationKeys } from "./publication.mts";
import { createPrePrAmendmentAuthorization } from "./amendment/authorization.mts";
import { createIssueDeliveryReviews } from "./reviews.mts";
import { queueWorkerRecovery, workerScope } from "./recovery/worker.mts";
import { createWorkerRepairConfirmation } from "./recovery/confirmation.mts";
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
  function save(c: StoredClaim, event?: string, patchCheck?: PatchIssue, takeover?: TakeoverRecord, automatic?: AutomaticRepair) {
    const existing = claims.get(c.number);
    // 异步交付可能持有旧快照，登记事务独立更新同一认领的接手历史。
    if (!takeover && existing?.requestId === c.requestId && existing.takeovers && c.takeovers !== existing.takeovers) {
      c = { ...c, takeovers: existing.takeovers };
    }
    let failure: Omit<DeliveryFailure, "candidatePatch"> | undefined;
    if (c.failure && !takeover) {
      const { candidatePatch: _candidatePatch, ...safeFailure } = c.failure;
      failure = safeFailure;
    }
    // 原交付目标用于恢复，换头后的轮询和复核事件应记录当次实际观察到的提交。
    const observedHead = event === "pull-sync" || event?.startsWith("delivery-review-");
    const eventHead = takeover
      ? takeover.ended ? takeover.ended.verification.head === "verified" && takeover.ended.head
        : takeover.started.verification.from === "verified" && takeover.from
      : observedHead ? c.pull?.head : c.target?.head;
    if (!store.save(String(c.number), c, event ? { kind: "github.issue", subject: subject(c.number),
      ...(c.approval ? { flowId: c.approval.flowId } : {}), details: {
      action: event, requestId: c.requestId, ...c.approval,
      ...(c.reviewFix?.roundId && (event.startsWith("review-fix-")
        || (c.reviewFix.state === "running" && (event === "patch-repair" || event === "account-assigned")))
        ? { roundId: c.reviewFix.roundId } : {}),
      ...(c.target ? { branch: c.target.branch } : {}), ...(eventHead ? { head: eventHead } : {}),
      ...(failure ? { failure } : {}), ...(c.retryCount ? { retryCount: c.retryCount } : {}),
      ...(patchCheck ? { patchCheck } : {}),
      ...(automatic ? { automaticReview: { permit: automatic.fix.once, files: automatic.fix.files, ...automatic.evidence } } : {}),
      ...(event === "review-fix-checked" && c.checked?.reviewRunReceipt && c.checked.validation ? {
        reviewCheck: { tree: c.checked.reviewRunReceipt.tree, commands: c.checked.validation.commands.map(({ step, exitCode }) => ({ step, exitCode })),
          passed: c.checked.validation.passed.length, skipped: c.checked.validation.skipped.length },
      } : {}),
      ...(!takeover && c.reviewFix ? { reviewFix: c.reviewFix } : {}),
      ...(!takeover && c.repairContinuation ? { repairContinuation: c.repairContinuation } : {}),
      ...(c.deviceWait ? { deviceWait: c.deviceWait } : {}),
      ...(event.startsWith("worker-repair-") ? { workerRepairDecision: c.workerRepairDecision } : {}),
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
      if (latest === previous || latest === stopped) claims.set(owner.number, { ...stopped, phase: "uncertain",
        ...(latest?.takeovers ? { takeovers: latest.takeovers } : {}) });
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
        // 一次性启动限制和原工单的资料许可分别核对。不能用续修轮次替代资料版本。
        const limit = input.reviewTarget && input.startGuard;
        const startGuard = limit ? claim && guard(claim) : input.startGuard ?? (claim && guard(claim));
        if (input.reviewTarget && claim?.reviewFix && startGuard) repairs.set(claim.reviewFix, startGuard.version);
        const combined = limit && startGuard ? {
          version: startGuard.version,
          reserve(id: string) { limit.reserve(id); startGuard.reserve(id); },
          confirm(id: string, thread: string) { limit.confirm(id, thread); startGuard.confirm(id, thread); },
        } : startGuard ?? limit;
        const prepared = await prepare(combined ? { ...input, startGuard: combined } : input, ...rest);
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
  type TakeoverInput = ReturnType<typeof readTakeoverRequest>;
  const takeoverWrites = new Map<number, { key: string; pending: Promise<TakeoverRecord> }>();

  function takeoverBinding(claim: Claim) {
    if (!delivery?.conversation || !claim.approval || !claim.delivery || !permits(claim.claimedBy)
      || claim.assignees.length !== 1 || claim.assignees[0]?.toLowerCase() !== claim.account.toLowerCase()
      || !qualityBindingCurrent(claim.approval.quality) || delivery.reviewScopeCurrent?.(claim) !== true) return;
    return sha256Hex(JSON.stringify([tracker.repo.toLowerCase(), claim.number, claim.requestId, claim.claimedBy,
      claim.account.toLowerCase(), claim.approval, claim.delivery]));
  }

  function recoveryHistory(number: number) {
    const claim = claims.get(number);
    if (claim?.assignees.length !== 1 || claim.assignees[0]?.toLowerCase() !== claim.account.toLowerCase()) return;
    const binding = takeoverBinding(claim);
    const takeovers = (claim.takeovers ?? []).filter(row => row.binding === binding && row.actor === claim.claimedBy
      && row.account.toLowerCase() === claim.account.toLowerCase());
    const evidence = binding ? resolutionEvidence(tracker.repo, claim, takeovers, reviews.currentDeliveryReview(claim)) : undefined;
    const history = delivery?.issueRecoveryEvents?.(subject(number), claim)
      ?? { events: [], reviewFixCount: 0, legacyRoundsUnknown: !!claim.reviewFix };
    return { ...history, ...(binding ? { binding } : {}), takeovers, ...(evidence ? { evidence } : {}) };
  }

  function registeredTakeover(claim: Claim, input: TakeoverInput) {
    const previous = claim.takeovers?.find(row => row.id === input.id);
    if (previous && (previous.binding !== input.binding || previous.kind !== input.kind || previous.pull !== input.pull
      || previous.from !== input.from || previous.actor !== claim.claimedBy || previous.account.toLowerCase() !== claim.account.toLowerCase())) {
      throw new IssueActionError(409, "接手标识已绑定另一份登记。");
    }
    if (input.action === "end" && (!previous || (previous.ended
      && (previous.ended.outcome !== input.outcome || (input.head !== undefined && previous.ended.head !== input.head))))) {
      throw new IssueActionError(409, "接手结束与原登记不一致。");
    }
    return previous;
  }

  function takeoverTarget(claim: Claim, pull: number | undefined) {
    const branch = claim.target?.branch;
    const base = claim.pull?.baseName ?? claim.target?.base;
    if (pull !== undefined && claim.pull && claim.pull.number !== pull) throw new IssueActionError(409, "接手 PR 与交付回执不一致。");
    if (pull !== undefined && claim.pull?.number === pull && branch && base) return { pull, branch, base };
  }

  async function verifyTakeover(claim: Claim, input: TakeoverInput, target: ReturnType<typeof takeoverTarget>, previous?: TakeoverRecord) {
    const verification: TakeoverVerification = { account: "unknown", approval: "unknown", pull: "unknown",
      from: previous?.started.verification.from ?? "unknown", head: "unknown", scope: "unknown" };
    const connection = connectionFor(claim.claimedBy);
    const publisher = issuePublisher(connection);
    let head = input.action === "start" ? input.from : input.head;
    let files: string[] | undefined;
    if (input.action === "start" && head && target && head !== claim.pull?.head) {
      throw new IssueActionError(409, "起始提交与交付回执不一致。");
    }
    const validPull = (row: IssuePull) => row.number === target?.pull && row.baseName === target?.base
      && (!head || row.head === head) && (row.state === "OPEN" || (input.action === "end" && row.state === "MERGED"));
    async function readFacts() {
      abort.signal.throwIfAborted();
      const lookup = head ?? claim.target?.head;
      const [account, issue, observed] = await Promise.all([
        connection.account().catch(() => undefined), connection.read(claim.number).catch(() => undefined),
        target && lookup ? publisher?.find(target.branch, lookup, target.pull).catch(() => undefined) : undefined,
      ]);
      if (account !== undefined && account.toLowerCase() !== claim.account.toLowerCase()) throw new IssueActionError(409, "GitHub 执行账号已变化。");
      const linked = issue?.pulls.find(row => row.number === target?.pull);
      // 合并可同时关闭原单。只允许结束已登记的接手，不改变普通认领规则。
      const closing = input.action === "end" && issue?.state === "CLOSED" && previous !== undefined
        && (!previous.pull || (observed?.state === "MERGED" && linked?.state === "MERGED")) && issue.assignees.length === 1
        && issue.assignees[0]?.toLowerCase() === claim.account.toLowerCase();
      if (issue && (issue.number !== claim.number || (!closing && !stillAssignee(claim, issue))
        || issueRevision(issue) !== claim.approval?.issueRevision)) {
        throw new IssueActionError(409, "GitHub 认领或审批对应的原工单已变化。");
      }
      if ((observed && !validPull(observed)) || (linked && !validPull(linked))
        || (observed && linked && (!samePullRevision(observed, linked) || observed.mergeCommit !== linked.mergeCommit))) {
        throw new IssueActionError(409, "GitHub PR 的提交、目标分支或状态已变化。");
      }
      // 接手时还不知道终点。仅从两份一致的远端记录固定结束提交，再按该提交复查。
      if (input.action === "end" && !head && observed && linked && observed.head && gitSha1Pattern.test(observed.head)
        && observed.head !== input.from) head = observed.head;
      return { account: account !== undefined && issue !== undefined, approval: issue !== undefined, pull: !!(observed && linked) };
    }
    let facts = await readFacts();
    if (input.action === "end" && facts.pull && verification.from === "verified" && target && input.from && head
      && publisher?.takeoverPaths) {
      const paths = await publisher.takeoverPaths({ ...target, from: input.from, head }, abort.signal).catch(() => undefined);
      const approved = new Set([...(claim.delivery?.files ?? []), ...(claim.delivery?.createFiles ?? [])]);
      if (paths === null || paths?.some(path => !approved.has(path))) throw new IssueActionError(409, "接手提交区间已变化或涉及未批准文件。");
      facts = await readFacts();
      if (paths?.length && head !== input.from && facts.account && facts.approval && facts.pull) {
        verification.scope = "verified";
        files = [...new Set(paths)].sort();
      }
    }
    if (facts.account) verification.account = "verified";
    if (facts.approval) verification.approval = "verified";
    if (facts.pull) {
      verification.pull = "verified";
      if (head) verification[input.action === "start" ? "from" : "head"] = "verified";
    }
    return { verification, head, files };
  }

  function recordTakeover(raw: unknown, actor: string): Promise<TakeoverRecord> {
    const input = readTakeoverRequest(raw, tracker.repo);
    const claim = claims.get(input.issue);
    if (!claim || claim.claimedBy !== actor || !permits(actor)) throw new IssueActionError(403, "只有当前认领人可登记接手。");
    if (input.binding !== takeoverBinding(claim) || abort.signal.aborted) throw new IssueActionError(409, "原认领或审批绑定已变化。");
    const previous = registeredTakeover(claim, input);
    if (previous && (input.action === "start" || previous.ended)) return Promise.resolve(previous);
    const target = takeoverTarget(claim, input.pull);
    // 起始时没有 PR 的接手按原声明收尾，不能把后来出现的 PR 归到该会话。
    const beforePull = !input.pull && !input.from && (previous !== undefined || (!claim.pull && !claim.pulls.length));
    if (!beforePull && (!target || !input.from)) throw new IssueActionError(409, "接手须绑定原交付 PR 和起始提交。");
    if (input.action === "start" && (!claim.failure && claim.reviewFix?.state !== "failed"
      && reviews.currentDeliveryReview(claim)?.status !== "block")) {
      throw new IssueActionError(409, "原工单没有可接手的失败或复核拦截。");
    }
    if (previous?.branch && (target?.branch !== previous.branch || target.base !== previous.base)) {
      throw new IssueActionError(409, "接手 PR 的分支绑定已变化。");
    }
    const key = JSON.stringify(input);
    const running = takeoverWrites.get(claim.number);
    if (running) {
      if (running.key === key) return running.pending;
      throw new IssueActionError(409, "原工单已有接手登记正在核对。");
    }
    const pending = verifyTakeover(claim, input, target, previous).then(({ verification, head, files }) => {
      const current = claims.get(claim.number);
      if (!current || abort.signal.aborted || input.binding !== takeoverBinding(current)
        || current.state !== claim.state || !isDeepStrictEqual(current.target, claim.target)
        || !isDeepStrictEqual(current.pull, claim.pull) || !isDeepStrictEqual(current.assignees, claim.assignees)
        || registeredTakeover(current, input) !== previous) {
        throw new IssueActionError(409, "核实期间原认领、审批或 PR 绑定已变化。");
      }
      const at = Math.max(Date.now(), previous?.started.at ?? 0);
      const row: TakeoverRecord = previous && input.action === "end"
        ? { ...previous, ended: { at, outcome: input.outcome, verification, ...(head ? { head } : {}), ...(files ? { files } : {}) } }
        : { id: input.id, kind: input.kind, binding: input.binding, actor, account: current.account,
          ...(input.pull === undefined ? {} : { pull: input.pull }), ...(input.from ? { from: input.from } : {}),
          ...(target ? { branch: target.branch, base: target.base } : {}), started: { at, verification } };
      const rows = current.takeovers ?? [];
      save({ ...current, takeovers: previous ? rows.map(item => item.id === row.id ? row : item) : [...rows, row] },
        input.action === "start" ? "takeover-started" : "takeover-ended", undefined, row);
      return row;
    }).finally(() => { takeoverWrites.delete(claim.number); });
    takeoverWrites.set(claim.number, { key, pending });
    return pending;
  }

  const { dispatchReviewFix, confirmReviewFix } = createIssueReviewRepairs({
    delivery, claims, jobs, maxActive, signal: abort.signal, repo: tracker.repo, connectionFor,
    save, subject, permits, stillAssignee, activeReviewScope, currentRepair,
    oncePolicy: { evaluate: reviews.automaticRepair, pause: reviews.noteAutomaticPause,
      start: (claim, automatic) => save(claim, "review-fix-started", undefined, undefined, automatic) },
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
    const issue = await tracker.read(prev.number);
    const observed = observeRemoteIssue(issue);
    const current = claims.get(prev.number);
    if (!abort.signal.aborted && current && current.phase !== "claiming" && current.syncedAt <= prev.syncedAt) {
      // 正文变化不会反映在摘要中。已批准工单的先例和失败确认卡都需核对本次读取。
      const checkRevision = (current.claimedBy === "personal" && current.approval)
        || (current.phase === "deliveryFailed" && current.failure?.workerStage === "tests"
          && delivery?.automaticWorkerRepair?.confirmationBinding);
      const revision = checkRevision ? issueRevision(issue) : current.observedIssueRevision;
      if (onlyChanges && current.observedIssueRevision === revision
        && current.state === observed.state && current.title === observed.title && current.url === observed.url
        && isDeepStrictEqual(current.assignees, observed.assignees) && isDeepStrictEqual(current.pulls, observed.pulls)) return;
      save({ ...current, ...observed, ...(revision ? { observedIssueRevision: revision } : {}) });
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
  const confirmations = createWorkerRepairConfirmation({ repo: tracker.repo, claims, delivery, connectionFor, save,
    available: c => !abort.signal.aborted && permits(c.claimedBy) && !deliveries.has(c.number)
      && !takeoverWrites.has(c.number) && version(c) !== false,
    dispatch: () => { void syncDelivery().catch(() => undefined); },
  });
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
    snapshot: (canClaim: boolean, actor?: string) =>
      issueDispatchSnapshot(tracker.repo, claims, candidates, canClaim, delivery, actor, usage, recoveryHistory),
    recordTakeover,
    enableCandidatePlanning(plan: NonNullable<typeof planCandidates>) { planCandidates = plan; },
    permits,
    deviceRepair: delivery?.executionMode === "device" && !!delivery.automaticWorkerRepair,
    amendmentClaim(number: number) { const c = claims.get(number); return c && structuredClone(c); },
    amendmentCandidate: amendments.candidate, authorizeAmendment: amendments.authorize,
    repairCards: (actor: string) => [...reviews.repairCards(actor), ...confirmations.cards(actor)],
    hasRepair: (id: string) => confirmations.has(id) || reviews.hasRepair(id),
    answerRepair: (id: string, actor: string, value: unknown) => confirmations.has(id)
      ? confirmations.answer(id, actor, value) : reviews.answerRepair(id, actor, value),
    acceptRepairs: reviews.acceptRepairs, reviewStatus: reviews.reviewStatus,
    developmentPrecedents(issue: number, proof: WorkerProof) {
      const claim = claims.get(issue);
      if (claim?.claimedBy !== "personal" || (claim.phase !== "developing" && claim.phase !== "waitingDevice")
        || !isDeepStrictEqual(workerScope(tracker.repo, claim), { ...proof, issue })) return [];
      return deliveryFacts(claims.values(), recoveryHistory).flatMap(({ head, merge, matches }) =>
        matches.filter(m => m.issue === issue).map(({ files }) => ({ head, merge, files })));
    },
    deliveryFacts(repo: string) {
      return tracker.repo.toLowerCase() === repo.toLowerCase() && permits("personal")
        ? deliveryFacts(claims.values(), recoveryHistory) : [];
    },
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
        autoScanning, ...jobs, ...reviews.pending(), ...[...takeoverWrites.values()].map(write => write.pending), amendments.close(), confirmations.close()]);
    },
  };
}
