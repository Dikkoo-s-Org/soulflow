import { narrowClaim } from "../../../delivery/issue/phase-narrow.mts";
import { isDeepStrictEqual } from "node:util";
import { scrubAuditText } from "../../../audit/redaction.mts";
import { issuePublisher, issueRevision, samePullRevision, type DeliveryTracker, type IssueDetail, type IssuePull, type IssueTracker } from "../../../connections/issue-tracker.mts";
import { IssueDeliveryFailed, type DeliveryFailure, type DeliveryTarget, type ReviewRun } from "../../../delivery/execution-contracts.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import { describeIsolationEvidence } from "../../../execution/isolation-evidence.mts";
import { qualityBindingCurrent } from "../../../planning/tickets/quality/policy.mts";
import type { ApprovedReviewFix, ReviewIntegrationRetry } from "./approval.mts";
import { selectApprovedRepairReplay } from "./replay.mts";
import { approvedRepairFiles, repairFromApproval, type AutomaticRepair, type ReviewRepair } from "./proposal.mts";
import type { IssueDeliveryOptions, SaveIssueClaim } from "../contracts.mts";
import { continuationBinding, createRepairContinuation, failureFingerprint, type PreparedRepairContinuation } from "./continuation.mts";
import { canManageRepairIssues, linkRepairRound, repairPublication, readLinkedRepair } from "./lifecycle.mts";
import { randomUUID } from "node:crypto";
import { gitSha1Pattern } from "../../../connections/git/object-id.mts";
import { sha256Hex } from "../../../integrity/sha256.mts";
import { readReviewRun } from "../../../execution/candidate/issue.mts";
import { reviewRepairDigest, reviewReplayDigest, reviewRunCurrent } from "../pull-review.mts";
import { candidateAuthorization } from "../recovery/issue-candidate.mts";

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
  oncePolicy?: {
    evaluate: (claim: Claim, roundId?: string) => AutomaticRepair | { reason: string } | undefined;
    pause: (claim: Claim, reason: string) => void;
    start: (claim: Claim, automatic: AutomaticRepair) => void;
  };
};

export function createIssueReviewRepairs({ delivery, claims, jobs, maxActive, signal, repo, connectionFor, save, subject,
  permits, stillAssignee, activeReviewScope, currentRepair, oncePolicy }: RepairDispatchOptions) {
  const repairPreflights = new Set<number>();
  const uncertainReservations = new Set<string>();
  const continuations = createRepairContinuation({ ...(delivery?.inspectRepairCandidate ? { inspect: delivery.inspectRepairCandidate } : {}), signal,
    ...(delivery?.reviewIntegrationRetry ? { approvedIntegration: delivery.reviewIntegrationRetry } : {}),
    current: number => claims.get(number), repair: currentRepair,
    connection: c => (connectionFor(c.claimedBy)) as DeliveryTracker, save,
    track(job) { jobs.add(job); void job.then(() => jobs.delete(job), () => jobs.delete(job)); },
    start: (fix, prepared) => startReviewFix(fix, false, undefined, prepared) });
  function confirmReviewFix(c: Claim, pull: IssuePull, target: DeliveryTarget) {
    // 轮询可能重复交回同一待发布快照，确认以当前持久状态为准。
    const latest = claims.get(c.number);
    if (!latest) return;
    c = latest;
    const state = c.reviewFix;
    const head = pull.head;
    if (state?.state !== "publishing" || !state.pendingHead || head !== state.pendingHead
      || !state.base || pull.baseName !== state.base || pull.number !== c.pull?.number) return;
    const receipt = c.checked?.reviewRunReceipt;
    if (state.receiptDigest !== c.reviewRunDigest || target.branch !== c.target?.branch
      || c.target.head !== state.from || target.head !== state.from) return;
    if (typeof state.receiptDigest === "string") {
      const run = receipt?.run;
      if (!run || receipt.digest !== state.receiptDigest || !readReviewRun(c.checked, run, head)
        || !reviewRunCurrent(c, connectionFor(c.claimedBy).repo, run)
        || (pull.state !== "MERGED" && pull.baseRevision !== run.baseRevision)) return;
    } else if (Object.hasOwn(c.checked ?? {}, "reviewRunReceipt")) return;
    const reviewRepairs = state.repairId ? c.reviewRepairs?.map(item => item.id === state.repairId ? { ...item, completedHead: head } : item) : c.reviewRepairs;
    const { failure: _resolvedFailure, ...resolved } = c;
    save({ ...resolved, target: { ...c.target, head, base: state.base }, pull, reviewFix: { ...state, state: "complete" },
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
      if (!fix.once) startReviewFix(fix, retry);
    }
    if (!oncePolicy) return;
    for (const fix of configured) {
      if (jobs.size >= maxActive) break;
      if (!fix.once) continue;
      const claim = claims.get(fix.issue);
      if (!claim) continue;
      const eligible = oncePolicy.evaluate(claim);
      if (!eligible) continue;
      if ("reason" in eligible) {
        if (claim.reviewFix?.from !== claim.pull?.head) oncePolicy.pause(claim, eligible.reason);
      } else startReviewFix(eligible.fix, false, undefined, undefined, undefined, structuredClone(eligible));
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
      repair: NonNullable<ReturnType<typeof continuationBinding>>["repair"]; linkedIssue: number; checkoutFailure?: DeliveryFailure; early?: true },
    once?: AutomaticRepair) {
    const reservation = `${fix.issue}:${fix.pull}:${fix.head}`;
    if (!delivery || repairPreflights.has(fix.issue) || uncertainReservations.has(reservation)) return;
    const c = claims.get(fix.issue);
    // 切换启动配置不能撤销此提交已有的拒绝决定。
    if (c?.reviewRepairs?.some(row => row.head === fix.head && row.decision === "declined")) return;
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
    if (fix.repairId && !replay) return;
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
    const checkout = remote?.checkoutPublished;
    if (!remote || !checkout || !remote.updatePublished || integrationRevision && !remote.currentRevision) {
      if (once) oncePolicy?.pause(c, "当前 GitHub 连接缺少原 PR 的检出或更新能力。");
      return;
    }
    const update = remote.updatePublished;
    const state = { roundId: randomUUID(), from: fix.head, state: "running" as const, ...(repair ? { repairId: repair.id } : {}),
      ...(fix.testFiles ? { testFiles: fix.testFiles } : {}),
      ...(autoCorrection && c.failure?.isolation
        ? { retriedTests: true, testFailureNote: describeIsolationEvidence(c.failure.isolation) } : {}),
      ...((repeatTests || replayDraft) && fix.testFailureNote ? { retriedTests: true, testFailureNote: scrubAuditText(fix.testFailureNote) } : {}),
      ...(replay ? { replayedCandidate: { sha256: replay.candidate.sha256, digest: replay.candidate.digest, files: replay.candidate.files } } : {}),
      ...(replayDraft ? { replayedDraft: replayDraft } : {}) };
    if (supplemental && !recorded) save({ ...c, reviewRepairs: [...(c.reviewRepairs ?? []),
      { id: supplemental.id, head: fix.head, decision: "approved", at: Date.now(),
        ...repairPublication(supplemental, canManageRepairIssues(c, connection)) }] }, "review-repair-maintainer-approved");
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
    if (replay || integration || once) repairPreflights.add(c.number);
    else markStarted();
    const current = () => claims.get(c.number) ?? c;
    const checkAutomatic = () => {
      if (!once) return;
      const eligible = oncePolicy?.evaluate(current(), state.roundId);
      if (!eligible || !("fix" in eligible) || !isDeepStrictEqual(eligible, once)) {
        throw Error("当前双审或一次性续修授权已变化。");
      }
    };
    let autoCorrectionNeeded = false;
    const verify = async (beforePublish = false) => {
      const [account, issue, pull] = await Promise.all([
        connection.account(), connection.read(c.number), remote.find(target.branch, fix.head, fix.pull),
      ]);
      if (account.toLowerCase() !== c.account.toLowerCase() || !stillAssignee(c, issue) || !permits(c.claimedBy)
        || issue.number !== c.number || issueRevision(issue) !== c.approval?.issueRevision
        || !issue.pulls.some(item => item.number === fix.pull) || pull?.state !== "OPEN" || pull.number !== fix.pull
        || pull.head !== fix.head || pull.baseName !== fix.base
        || (once && (connection.repo.toLowerCase() !== once.fix.once?.repo || pull.baseRevision !== once.evidence.baseRevision))
        || (pull.baseRevision !== undefined && !samePullRevision(pull, issue.pulls.find(item => item.number === fix.pull)))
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
      checkAutomatic();
      return pull;
    };
    const job = (async () => {
      try {
        const observed = await verify();
        const base = fix.base;
        if (once) {
          signal.throwIfAborted();
          checkAutomatic();
          // 在工作台独占的检查点中同时保存尝试与复核依据，成功后才能进入执行。
          if (!oncePolicy) throw Error("缺少一次性续修的授权检查与记录能力。");
          try { oncePolicy.start({ ...current(), reviewFix: state }, once); }
          catch (error) { uncertainReservations.add(reservation); throw error; }
        }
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
          if ((await verify()).baseRevision !== observed.baseRevision) throw Error("目标分支提交已变化。");
        }
        const approval = c.approval;
        const round = repair && current().reviewRepairs?.find(row => row.id === repair.id && row.decision === "approved");
        if (!approval || (repair && !round?.issue)) throw Error("缺少原续修授权。");
        const baseRevision = observed.baseRevision;
        if (baseRevision !== undefined && (!gitSha1Pattern.test(baseRevision)
          || (integrationRevision !== undefined && integrationRevision !== baseRevision))) throw Error("目标分支提交已变化。");
        const files = [...fix.files, ...(fix.testFiles ?? [])];
        const run: ReviewRun = {
          scope: { repo: connection.repo, issue: c.number, issueRevision: approval.issueRevision,
            claimDigest: candidateAuthorization(c, []), replayDigest: reviewReplayDigest(state),
            planId: approval.planId, planVersion: approval.version, flowId: approval.flowId,
            approvalDigest: sha256Hex(JSON.stringify(approval)), deliveryDigest: sha256Hex(JSON.stringify(approved)),
            pull: fix.pull, branch: target.branch, from: fix.head, base, files,
            roundDigest: sha256Hex(JSON.stringify([state.roundId, fix, state.replayedCandidate, integration, integrationRevision])),
            ...(fix.testFiles ? { testFiles: fix.testFiles } : {}),
            ...(round?.issue ? { repair: { id: round.id, issue: round.issue, digest: reviewRepairDigest(round) } } : {}) },
          ...(baseRevision ? { baseRevision } : {}),
          ...(integrationRevision ? { integrationRevision } : {}),
        };
        const checkScope = () => {
          signal.throwIfAborted();
          checkAutomatic();
          if (!reviewRunCurrent(current(), connection.repo, run) || !isDeepStrictEqual(current().reviewFix, state)
            || current().target?.head !== fix.head || !permits(c.claimedBy)
            || (repair && !activeReviewScope(current())) || delivery.reviewScopeCurrent?.(current()) === false) throw Error("本轮续修授权已变化。");
        };
        checkScope();
        const { createFiles: _initialCreation, ...repairSpec } = approved;
        const publisher = once ? { ...remote, async checkoutPublished(...args: Parameters<typeof checkout>) {
          await verify();
          checkScope();
          const result = await checkout(...args);
          await verify();
          checkScope();
          return result;
        } } : remote;
        let modelStart: string | undefined;
        const prepared = await delivery.prepare({
          ...(once ? {
            revalidateWorker: async () => { await verify(); checkScope(); },
            startGuard: {
              version: state.roundId,
              reserve(id: string) {
                checkScope();
                if (modelStart !== undefined) throw Error("一次性续修已启动模型。");
                modelStart = id;
              },
              confirm(id: string) {
                if (modelStart !== id) throw Error("模型启动与本轮续修不符。");
              },
            },
          } : {}),
          number: c.number, spec: { ...repairSpec, files: [...files],
            instructions: [`只处理本轮评审要求。\n${fix.instructions}`,
              ...(integration ? [`已核实的失败依据：${scrubAuditText(integration.note)}`] : []),
              ...(state.testFailureNote && !autoCorrection ? [`上次同一修订的隔离检查诊断（仅供纠正）：${state.testFailureNote}`] : [])].join("\n") },
          ...(autoCorrection && c.failure?.candidatePatch && c.failure.candidatePatchDigest
            ? { previousCandidate: { patch: c.failure.candidatePatch, sha256: c.failure.candidatePatchDigest } } : {}),
          ...(autoCorrection && c.failure ? { previousFailure: c.failure } : {}),
          branch: target.branch, upstream: [], publisher, reviewTarget: { ...target, base: fix.base,
            ...(baseRevision ? { reviewRun: structuredClone(run) } : {}),
            ...(integrationRevision ? { integrationRevision } : {}),
            ...(automatic?.integration ? { integrationTree: automatic.integration.tree } : {}) },
          beforeIntegratedModel: () => {
            if (once) checkScope();
            save(current(), "review-fix-model-ready");
          },
          ...(replayDraft && fix.testFiles ? { failedReviewDraft: { ...replayDraft, testFiles: fix.testFiles,
            ...(replay ? { evidence: replay.candidate } : {}) } } : {}),
          ...(c.approval ? { flowId: c.approval.flowId, planVersion: c.approval.version } : {}),
          repairing: diagnostic => {
            save(current(), "patch-repair", diagnostic);
            if (once) throw Error("一次性续修补丁无效，保留诊断等待核对。");
          },
        }, sessionId => save({ ...current(), sessionId }, "review-fix-connected"), signal,
        accountAssignment => save({ ...current(), accountAssignment }, "account-assigned"));
        if (prepared.base !== base || (baseRevision !== undefined || prepared.branch !== undefined) && prepared.branch !== target.branch
          || (await verify(true)).baseRevision !== baseRevision) {
          throw Error("PR 目标已变化。");
        }
        checkScope();
        const receipt = readReviewRun(prepared.checked, run, prepared.head);
        if (baseRevision ? !receipt || receipt.executionRevision !== prepared.executionRevision
          || (automatic?.integration && receipt.integrationTree !== automatic.integration.tree)
          : Object.hasOwn(prepared.checked ?? {}, "reviewRunReceipt")) throw Error("本轮续修受检凭据无效。");
        if (once) {
          const commands = prepared.checked?.validation?.commands;
          if (!receipt || !commands?.some(command => command.step === "install" && command.exitCode === 0)
            || !commands.some(command => command.step === "check" && command.exitCode === 0)
            || commands.some(command => command.exitCode !== 0)) throw Error("一次性续修缺少本轮全检查及受检树凭据。");
        }
        signal.throwIfAborted();
        const { checked: _previousChecked, ...latest } = current();
        const receiptDigest = receipt?.digest ?? null;
        save({ ...latest, ...(prepared.checked ? { checked: prepared.checked } : {}), reviewRunDigest: receiptDigest,
          reviewFix: { ...state, receiptDigest, state: "publishing", pendingHead: prepared.head, base } }, "review-fix-checked");
        const pull = await update({ workspace: prepared.workspace, branch: target.branch,
          from: fix.head, head: prepared.head, pull: fix.pull, base,
          ...(receipt && baseRevision ? { tested: { baseRevision, tree: receipt.tree } } : {}),
          ...(integrationRevision ? { integrationRevision } : {}) }, signal);
        confirmReviewFix(current(), pull, target);
      } catch (error) {
        const latest = current();
        // 开始推送后只回读 GitHub，避免因响应丢失重复推送。
        if (once && !(latest.reviewFix?.roundId === state.roundId && latest.reviewFix.state === "publishing")) {
          oncePolicy?.pause(latest, "本轮续修暂停，请核对授权、远端版本及检查记录。");
        }
        if (latest.reviewFix?.state === "running" && latest.reviewFix.roundId === state.roundId) {
          const failure = error instanceof IssueDeliveryFailed ? error.failure : undefined;
          save({ ...latest, reviewFix: { ...state, state: "failed", failureKnown: failure !== undefined,
            testCheckFailed: failure?.stage === "tests" && failure.reason === "check-failed" },
            ...(failure ? { failure } : {}) }, "review-fix-failed");
          if (failure?.stage === "tests" && failure.reason === "check-failed" && failure.candidatePatch
            && !once && !automatic?.integration && (!state.retriedTests || automatic)) {
            autoCorrectionNeeded = true;
          }
        }
      }
    })();
    jobs.add(job);
    void job.then(() => {
      repairPreflights.delete(c.number);
      jobs.delete(job);
      if (autoCorrectionNeeded && !signal.aborted) dispatchReviewFix(true);
    }, () => { repairPreflights.delete(c.number); jobs.delete(job); });
  }
  return { dispatchReviewFix, confirmReviewFix };
}
