import { narrowClaim } from "../../../delivery/issue/phase-narrow.mts";
import { isDeepStrictEqual } from "node:util";
import { scrubAuditText } from "../../../audit/redaction.mts";
import { issuePublisher, type DeliveryTracker, type IssueDetail, type IssuePull, type IssueTracker } from "../../../connections/issue-tracker.mts";
import { IssueDeliveryFailed, type DeliveryFailure, type DeliveryTarget } from "../../../delivery/execution-contracts.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import { describeIsolationEvidence } from "../../../execution/isolation-evidence.mts";
import { qualityBindingCurrent } from "../../../planning/tickets/quality/policy.mts";
import type { ApprovedReviewFix, ReviewIntegrationRetry } from "./approval.mts";
import { selectApprovedRepairReplay } from "./replay.mts";
import { approvedRepairFiles, repairFromApproval, type ReviewRepair } from "./proposal.mts";
import type { IssueDeliveryOptions, SaveIssueClaim } from "../contracts.mts";
import { continuationBinding, createRepairContinuation, failureFingerprint, type PreparedRepairContinuation } from "./continuation.mts";
import { canManageRepairIssues, linkRepairRound, managedRepairRound, readLinkedRepair } from "./lifecycle.mts";

type RepairDispatchOptions = {
  delivery: IssueDeliveryOptions | undefined;
  claims: ReadonlyMap<number, Claim>;
  jobs: Set<Promise<void>>;
  maxActive: number;
  signal: AbortSignal;
  repo: string;
  connectionFor: (actor: string) => IssueTracker;
  save: SaveIssueClaim;
  subject: (issue: number) => string;
  permits: (actor: string) => boolean;
  stillAssignee: (claim: Claim, issue: IssueDetail) => boolean;
  activeReviewScope: (claim: Claim) => boolean;
  currentRepair: (claim: Claim) => ReviewRepair | undefined;
};

export function createIssueReviewRepairs({ delivery, claims, jobs, maxActive, signal, repo, connectionFor, save, subject,
  permits, stillAssignee, activeReviewScope, currentRepair }: RepairDispatchOptions) {
  const replayPreflights = new Set<number>();
  const continuations = createRepairContinuation({ ...(delivery?.inspectRepairCandidate ? { inspect: delivery.inspectRepairCandidate } : {}), signal,
    ...(delivery?.reviewIntegrationRetry ? { approvedIntegration: delivery.reviewIntegrationRetry } : {}),
    current: number => claims.get(number), repair: currentRepair,
    connection: c => (connectionFor(c.claimedBy)) as DeliveryTracker, save,
    track(job) { jobs.add(job); void job.then(() => jobs.delete(job), () => jobs.delete(job)); },
    start: (fix, prepared) => startReviewFix(fix, false, undefined, prepared) });
  function confirmReviewFix(c: Claim, pull: IssuePull, target: DeliveryTarget) {
    const state = c.reviewFix;
    const head = pull.head;
    if (state?.state !== "publishing" || !state.pendingHead || head !== state.pendingHead
      || !state.base || pull.baseName !== state.base || pull.number !== c.pull?.number) return;
    const reviewRepairs = state.repairId ? c.reviewRepairs?.map(item => item.id === state.repairId ? { ...item, completedHead: head } : item) : c.reviewRepairs;
    const { failure: _resolvedFailure, ...resolved } = c;
    save({ ...resolved, target: { ...target, head, base: state.base }, pull, reviewFix: { ...state, state: "complete" },
      ...(state.testFiles?.length ? { reviewTestFiles: [...new Set([...(c.reviewTestFiles ?? []), ...state.testFiles])] } : {}),
      ...(reviewRepairs ? { reviewRepairs } : {}) }, "review-fix-published");
  }
  function authorizedRepair(retry: boolean) {
    for (const claim of claims.values()) {
      if (continuations.owns(claim)) continue;
      const repair = currentRepair(claim);
      const decision = repair && claim.reviewRepairs?.find(item => item.id === repair.id && item.decision === "approved");
      if (!repair || !decision) continue;
      const started = claim.reviewFix;
      // 建单回执未知时只能续办同一次发布。执行开始后沿用原有的单次续修规则。
      const recoverable = retry && started?.repairId === repair.id && started.state === "failed" && decision.issue === undefined;
      const autoCorrection = retry && started?.repairId === repair.id && started.state === "failed" && started.testCheckFailed
        && !started.retriedTests && !!claim.failure?.candidatePatch;
      if (started?.from !== repair.fix.head || recoverable || autoCorrection) return { repair, decision };
    }
  }
  function dispatchReviewFix(retry = false) {
    if (!delivery?.conversation || jobs.size >= maxActive) return;
    const integration = delivery.reviewIntegrationRetry;
    if (integration) {
      const claim = claims.get(integration.issue);
      const previous = claim?.repairContinuation?.integrationRevision;
      const checkoutFailure = claim?.failure?.stage === "checkout" && claim.failure.reason === "unavailable" && previous
        && previous !== integration.revision && claim.reviewFix?.repairId === integration.repairId
        ? delivery.integrationCheckoutFailureSource?.(subject(claim.number), claim.reviewFix.from, integration.repairId, previous) : undefined;
      const candidateClaim = claim && (checkoutFailure ? { ...claim, failure: checkoutFailure } : claim);
      const repair = claim && currentRepair(claim);
      const early = claim && repair && earlyTestRepair(claim, repair, integration);
      if (early && integration.testFiles) {
        startReviewFix({ ...early.repair.fix, files: integration.testFiles }, false, undefined, undefined,
          { ...integration, repair: early.repair, linkedIssue: early.issue, early: true });
      }
      const bound = candidateClaim && continuationBinding(candidateClaim, repair);
      if (claim && bound?.repair.id === integration.repairId
        && claim.repairContinuation?.repairId === integration.repairId && claim.repairContinuation.stopped
        && (checkoutFailure || !previous || (previous !== integration.revision && !claim.repairContinuation.integrationPreflightRetried
          && delivery.integrationStoppedBeforeSession?.(subject(claim.number), claim.repairContinuation.head, integration.repairId, previous)))) {
        const files = candidateClaim?.failure?.candidateSnapshot?.files.map(file => file.path);
        if (files?.length && files.every(path => path.startsWith("tests/") && bound.repair.fix.files.includes(path))) {
          startReviewFix({ ...bound.repair.fix, files }, false, undefined, undefined,
            { ...integration, repair: bound.repair, linkedIssue: bound.issue, ...(checkoutFailure ? { checkoutFailure } : {}) });
        }
      }
    }
    for (const claim of claims.values()) {
      if (jobs.size >= maxActive) break;
      continuations.enqueue(claim);
    }
    if (jobs.size >= maxActive) return;
    const authorized = authorizedRepair(retry);
    if (authorized) startReviewFix(authorized.repair.fix, retry, authorized);
    const configured = delivery.reviewFixes ?? (delivery.reviewFix ? [delivery.reviewFix] : []);
    for (const fix of configured) {
      if (jobs.size >= maxActive) break;
      startReviewFix(fix, retry);
    }
  }
  function earlyTestRepair(c: Claim, repair: NonNullable<ReturnType<typeof currentRepair>>, integration: ReviewIntegrationRetry) {
    const decision = c.reviewRepairs?.find(row => row.id === repair.id && row.decision === "approved");
    if (c.reviewFix?.state !== "failed" || c.reviewFix.repairId !== integration.repairId
      || c.reviewFix.from !== repair.fix.head || c.failure || repair.id !== integration.repairId
      || !decision?.issue || decision.head !== repair.fix.head || decision.completedHead
      || c.repairContinuation?.repairId === repair.id || !integration.testFiles?.length
      || !integration.testFiles.every(path => path.startsWith("tests/") && repair.fix.files.includes(path))
      || !delivery?.integrationStoppedBeforeSession?.(subject(c.number), repair.fix.head, repair.id,
        c.repairContinuation?.integrationRevision ?? null)) return;
    return { repair, issue: decision.issue };
  }
  function startReviewFix(fix: ApprovedReviewFix, retry: boolean, authorized?: ReturnType<typeof authorizedRepair>,
    automatic?: PreparedRepairContinuation, integration?: ReviewIntegrationRetry & {
      repair: NonNullable<ReturnType<typeof continuationBinding>>["repair"]; linkedIssue: number; checkoutFailure?: DeliveryFailure; early?: true }) {
    if (!delivery) return;
    const c = claims.get(fix.issue);
    if (c && !automatic && !integration && continuations.owns(c)) return;
    const submission = c && narrowClaim(c);
    if (!c || submission?.phase !== "submitted") return;
    const { target, pull } = submission;
    const approved = c.delivery;
    const scope = approvedRepairFiles(c);
    if (target.head !== fix.head || pull.number !== fix.pull
      || (target.base && target.base !== fix.base)
      || !approved?.baseRevision || !qualityBindingCurrent(c.approval?.quality)
      || !fix.files.every(path => scope.includes(path)) || !permits(c.claimedBy)) return;
    const replay = automatic ?? (fix.repairId ? selectApprovedRepairReplay(c, fix, currentRepair(c)) : undefined);
    if ((fix.repairId && !replay) || ((replay || integration) && replayPreflights.has(c.number))) return;
    const supplemental = !authorized && !replay && fix.testFiles?.length ? repairFromApproval(repo, c, fix) : undefined;
    if (fix.testFiles?.length && (!replay && !supplemental || !activeReviewScope(c) || !delivery.publishRepair)) return;
    const repair = authorized?.repair ?? replay?.repair ?? supplemental ?? integration?.repair;
    const autoCorrection = !!(authorized && retry && c.reviewFix?.repairId === repair?.id && c.reviewFix?.state === "failed"
      && c.reviewFix?.testCheckFailed && !c.reviewFix?.retriedTests && c.failure?.candidatePatch);
    const recorded = supplemental && c.reviewRepairs?.find(item => item.id === supplemental.id);
    const repeatLink = retry && supplemental && c.reviewFix?.repairId === supplemental.id && c.reviewFix.state === "failed" && !recorded?.issue;
    const priorTestFailure = !!(fix.testFailureNote && recorded?.issue && supplemental && c.reviewFix?.from === fix.head
      && c.reviewFix.repairId === supplemental.id && c.reviewFix.state === "failed"
      && (c.reviewFix.testCheckFailed ?? delivery.legacyReviewTestFailure?.(subject(c.number), fix.head, supplemental.id)));
    const replayDraft = replay || priorTestFailure && c.reviewFix?.retriedTests && !c.reviewFix.replayedDraft ? fix.failedDraft : undefined;
    const repeatTests = priorTestFailure && !c.reviewFix?.retriedTests && !fix.failedDraft;
    if ((fix.testFailureNote && !repeatTests && !replayDraft)
      || (!authorized && !integration && c.reviewFix?.from === fix.head && !repeatLink && !repeatTests && !replayDraft)) return;
    const connection = connectionFor(c.claimedBy);
    const remote = issuePublisher(connection);
    const integrationRevision = automatic?.integration?.revision ?? integration?.revision;
    if (!remote?.checkoutPublished || !remote.updatePublished || integrationRevision && !remote.currentRevision) return;
    const update = remote.updatePublished;
    const state = { from: fix.head, state: "running" as const, ...(repair ? { repairId: repair.id } : {}),
      ...(fix.testFiles ? { testFiles: fix.testFiles } : {}),
      ...(autoCorrection && c.failure?.isolation
        ? { retriedTests: true, testFailureNote: describeIsolationEvidence(c.failure.isolation) } : {}),
      ...((repeatTests || replayDraft) && fix.testFailureNote ? { retriedTests: true, testFailureNote: scrubAuditText(fix.testFailureNote) } : {}),
      ...(replay ? { replayedCandidate: { sha256: replay.candidate.sha256, digest: replay.candidate.digest, files: replay.candidate.files } } : {}),
      ...(replayDraft ? { replayedDraft: replayDraft } : {}) };
    if (supplemental && !recorded) save({ ...c, reviewRepairs: [...(c.reviewRepairs ?? []),
      { id: supplemental.id, head: fix.head, decision: "approved", at: Date.now(),
        ...(canManageRepairIssues(c, connection) ? { publication: managedRepairRound(supplemental) } : {}) }] }, "review-repair-maintainer-approved");
    const markStarted = () => save({ ...(claims.get(c.number) ?? c), reviewFix: state,
      ...(integration?.checkoutFailure ? { failure: integration.checkoutFailure } : {}),
      ...(integration ? { repairContinuation: { repairId: integration.repair.id, head: fix.head, rounds: [],
        ...(integration.early ? {} : c.repairContinuation),
        integrationRevision: integration.revision,
        ...(c.repairContinuation?.integrationRevision && !integration.early ? { integrationPreflightRetried: true as const } : {}) } } : {}),
      ...(automatic ? { repairContinuation: { ...automatic.previous,
        ...(automatic.integration ? { integrationAssertionRetry: {
          failure: automatic.failure, candidate: automatic.candidate.digest, tree: automatic.integration.tree,
        } } : { rounds: [...automatic.previous.rounds,
          { failure: automatic.failure, diagnostics: automatic.diagnostics, candidate: automatic.candidate.digest }] }),
      } } : {}) },
      replayDraft ? "review-fix-draft-replay-started" : repeatTests ? "review-fix-test-retry-started" : "review-fix-started");
    if (replay || integration) replayPreflights.add(c.number);
    else markStarted();
    const current = () => claims.get(c.number) ?? c;
    let autoCorrectionNeeded = false;
    const verify = async (beforePublish = false) => {
      const [account, issue, pull] = await Promise.all([
        connection.account(), connection.read(c.number), remote.find(target.branch, fix.head, fix.pull),
      ]);
      if (account.toLowerCase() !== c.account.toLowerCase() || !stillAssignee(c, issue)
        || !issue.pulls.some(item => item.number === fix.pull) || pull?.state !== "OPEN"
        || pull.head !== fix.head || pull.baseName !== fix.base
        || ((authorized || replay || integration) && currentRepair(current())?.id !== repair?.id)
        || (supplemental && !activeReviewScope(current()))) {
        throw Error("PR 或原工单授权已变化。");
      }
      if (replay) {
        const decision = current().reviewRepairs?.find(row => row.id === replay.repair.id && row.decision === "approved");
        if (decision?.head !== fix.head || decision.issue !== replay.issue || decision.completedHead) throw Error("原修复授权已变化。");
        await readLinkedRepair(current(), replay.repair, connection, replay.issue);
      }
      if (integrationRevision && await remote.currentRevision?.() !== integrationRevision) throw Error("目标分支提交已变化。");
      if (integration) {
        await readLinkedRepair(current(), integration.repair, connection, integration.linkedIssue);
      }
      if (beforePublish && repair && !replay && !integration) {
        const latest = current();
        const round = latest.reviewRepairs?.find(row => row.id === repair.id && row.decision === "approved");
        if (!round?.issue) throw Error("原修复授权已变化。");
        if (round.publication) await readLinkedRepair(latest, repair, connection, round.issue);
      }
      return pull.baseName;
    };
    const job = (async () => {
      try {
        const base = await verify();
        if (replay) {
          signal.throwIfAborted();
          // 只读预检断连尚未开工，不消耗候选；异步期间的授权与失败回执必须仍完全一致。
          if (automatic ? failureFingerprint(current()) !== automatic.failure
            || !isDeepStrictEqual(current().repairContinuation, c.repairContinuation)
            || !isDeepStrictEqual(continuationBinding(current(), currentRepair(current())), { repair: automatic.repair, issue: automatic.issue })
            : !isDeepStrictEqual(selectApprovedRepairReplay(current(), fix, currentRepair(current())), replay)) {
            throw Error("固定候选恢复授权已变化。");
          }
          markStarted();
        }
        if (integration) {
          const latest = current();
          const candidate = integration.checkoutFailure ? { ...latest, failure: integration.checkoutFailure } : latest;
          const repairNow = currentRepair(latest);
          const bound = integration.early
            ? repairNow && earlyTestRepair(latest, repairNow, integration) : continuationBinding(candidate, repairNow);
          if (!isDeepStrictEqual(bound, { repair: integration.repair, issue: integration.linkedIssue })
            || !isDeepStrictEqual(latest.failure, c.failure)
            || !isDeepStrictEqual(latest.repairContinuation, c.repairContinuation)) throw Error("集成续修的原授权或失败回执已变化。");
          signal.throwIfAborted();
          markStarted();
        }
        if (repair && !replay && !integration) {
          await linkRepairRound(repair, connection, signal, current, save, delivery.publishRepair);
          await verify();
        }
        const { createFiles: _initialCreation, ...repairSpec } = approved;
        const prepared = await delivery.prepare({
          number: c.number, spec: { ...repairSpec, files: [...fix.files, ...(fix.testFiles ?? [])],
            instructions: [`只处理本轮评审要求。\n${fix.instructions}`,
              ...(integration ? [`已核实的失败依据：${scrubAuditText(integration.note)}`] : []),
              ...(state.testFailureNote && !autoCorrection ? [`上次同一修订的隔离检查诊断（仅供纠正）：${state.testFailureNote}`] : [])].join("\n") },
          ...(autoCorrection && c.failure?.candidatePatch && c.failure.candidatePatchDigest
            ? { previousCandidate: { patch: c.failure.candidatePatch, sha256: c.failure.candidatePatchDigest } } : {}),
          ...(autoCorrection && c.failure ? { previousFailure: c.failure } : {}),
          branch: target.branch, upstream: [], publisher: remote, reviewTarget: { ...target, base: fix.base,
            ...(integrationRevision ? { integrationRevision } : {}),
            ...(automatic?.integration ? { integrationTree: automatic.integration.tree } : {}) },
          beforeIntegratedModel: () => save(current(), "review-fix-model-ready"),
          ...(replayDraft && fix.testFiles ? { failedReviewDraft: { ...replayDraft, testFiles: fix.testFiles,
            ...(replay ? { evidence: replay.candidate } : {}) } } : {}),
          ...(c.approval ? { flowId: c.approval.flowId, planVersion: c.approval.version } : {}),
          repairing: diagnostic => save(current(), "patch-repair", diagnostic),
        }, sessionId => save({ ...current(), sessionId }, "review-fix-connected"), signal,
        accountAssignment => save({ ...current(), accountAssignment }, "account-assigned"));
        if (prepared.base !== base || await verify(true) !== base) throw Error("PR 目标已变化。");
        signal.throwIfAborted();
        save({ ...current(), ...(prepared.checked ? { checked: prepared.checked } : {}),
          reviewFix: { ...state, state: "publishing", pendingHead: prepared.head, base } }, "review-fix-checked");
        const pull = await update({ workspace: prepared.workspace, branch: target.branch,
          from: fix.head, head: prepared.head, pull: fix.pull, base,
          ...(integrationRevision ? { integrationRevision } : {}) }, signal);
        confirmReviewFix(current(), pull, target);
      } catch (error) {
        const latest = current();
        // 开始推送后只回读 GitHub，避免因响应丢失重复推送。
        if (latest.reviewFix?.state === "running") {
          const failure = error instanceof IssueDeliveryFailed ? error.failure : undefined;
          save({ ...latest, reviewFix: { ...state, state: "failed",
            testCheckFailed: failure?.stage === "tests" && failure.reason === "check-failed" },
            ...(failure ? { failure } : {}) }, "review-fix-failed");
          if (failure?.stage === "tests" && failure.reason === "check-failed" && failure.candidatePatch
            && !automatic?.integration && (!state.retriedTests || automatic)) {
            autoCorrectionNeeded = true;
          }
        }
      }
    })();
    jobs.add(job);
    void job.then(() => {
      replayPreflights.delete(c.number);
      jobs.delete(job);
      if (autoCorrectionNeeded && !signal.aborted) dispatchReviewFix(true);
    }, () => { replayPreflights.delete(c.number); jobs.delete(job); });
  }
  return { dispatchReviewFix, confirmReviewFix };
}
