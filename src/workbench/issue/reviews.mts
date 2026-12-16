import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "../../integrity/sha256.mts";
import type { GitHubIssueEvent } from "../../delivery/issue/events.mts";
import { issuePublisher, issueRevision, type IssueTracker } from "../../connections/issue-tracker.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { readRepairDecision, repairDecisionCard, repairFromReceipt } from "./repair/proposal.mts";
import type { IssueDeliveryOptions, SaveIssueClaim } from "./contracts.mts";
import { issueReviewDeviceRun, issueReviewRun } from "./pull-review.mts";
import { acceptRepairDelivery, canManageRepairIssues, repairPublication,
  repairAcceptanceTarget, reusableRepair, sameAcceptedPull, type RepairRound } from "./repair/lifecycle.mts";

const evidencePolicy = "issue-leaf-v1";

// 旧回执仍用于追溯既有阻塞及修复链，通过资格由新的证据观察键决定。
function requiresAttributionReview(row: NonNullable<Claim["deliveryReviews"]>[number], observed: string) {
  return row.receipt.status === "pass" && (row.evidencePolicy !== evidencePolicy || row.observed !== observed);
}

export function createIssueDeliveryReviews({ claims, delivery, repo, signal, maxActive, connectionFor, save, log, permits, syncDelivery }: {
  claims: ReadonlyMap<number, Claim>;
  delivery: Pick<IssueDeliveryOptions, "publishRepair" | "review" | "reviewScopeCurrent" | "testedPatch" | "hasAnyWorkerAttempt"> | undefined;
  repo: string;
  signal: AbortSignal;
  maxActive: number;
  connectionFor: (actor: string) => IssueTracker;
  save: SaveIssueClaim;
  log: (event: GitHubIssueEvent) => boolean;
  permits: (actor: string) => boolean;
  syncDelivery: () => Promise<void>;
}) {
  const reviewJobs = new Map<number, Promise<void>>();
  const reviewUnavailable = new Map<number, string>();
  const subject = (number: number) => `${repo}#${number}`;

  const reviewer: import("./pull-review.mts").IssueDeliveryReviewerWithClock | undefined = delivery?.review;
  const verificationNow = reviewer?.verificationNow ?? Date.now;
  const reviewObservation = (c: Claim) => {
    const verification = reviewer?.version?.(c);
    const upstream = c.delivery?.dependsOn.map(number => {
      const dependency = claims.get(number);
      const pull = dependency?.number === number ? dependency.pull : undefined;
      return pull?.state === "MERGED" ? pull.mergeCommit ?? "" : "";
    });
    const memberRepo = () => connectionFor(c.claimedBy).repo;
    const localRun = issueReviewRun(c, memberRepo, upstream);
    const deviceRepo = Object.hasOwn(c.checked ?? {}, "deviceRunReceipt") || c.deviceWait?.offered || c.recoveryDispatchAttempt
      || c.attemptedCheckedRecovery || delivery?.hasAnyWorkerAttempt?.(repo, c.number) ? memberRepo() : repo;
    const deviceRun = issueReviewDeviceRun(c, deviceRepo, upstream, delivery);
    // 完整续修凭据已在 checked 中，缓存只需要它的校验结论和摘要。
    const cacheRun = localRun?.reviewFix ? { digest: localRun.digest, valid: localRun.valid } : localRun;
    const previous = JSON.stringify([c.pull?.number, c.pull?.head, c.pull?.baseName, c.approval, c.observedIssueRevision,
      c.observedReviewLink, c.checked?.head === c.pull?.head ? c.checked : undefined,
      ...(verification ? [verification] : []), ...(cacheRun ? [cacheRun] : []), ...(deviceRun ? [deviceRun.digest] : [])]);
    const legacyBinding = JSON.stringify([previous, c.pull?.state, c.pull?.baseRevision]);
    const identity = [previous, repo.toLowerCase(), c.number, c.requestId, c.claimedBy, c.account, c.target,
      c.delivery, upstream, reviewer?.scopeVersion?.(c)];
    const binding = JSON.stringify([identity, c.state, c.assignees, c.pull?.state, c.pull?.baseRevision]);
    const recheck = reviewer?.recheckVersion?.(c, upstream);
    const observed = `issue-leaf-v2:${sha256Hex(JSON.stringify([identity, recheck]))}`;
    const legacyRecheck = recheck && c.checked?.head === c.pull?.head ? { ...recheck, digest: undefined } : recheck;
    const legacyObserved = legacyRecheck === undefined ? previous : JSON.stringify([legacyBinding, legacyRecheck]);
    const failureKey = JSON.stringify([binding, recheck]);
    return { observed, legacyObserved, binding, failureKey, verification, upstream, recheck,
      rejectedRun: c.checked?.head === c.pull?.head && (localRun?.valid === false || !!deviceRun && !deviceRun.receipt),
      legacyDevice: !!deviceRun && !Object.hasOwn(c.checked ?? {}, "deviceRunReceipt"),
      runRepo: localRun?.repo ?? (deviceRun ? deviceRepo : undefined) };
  };
  const lastReview = (c: Claim, { observed, legacyObserved }: ReturnType<typeof reviewObservation>) => {
    const rows = [...(c.deliveryReviews ?? [])].reverse();
    return rows.find(row => row.observed === observed) ?? rows.find(row => row.observed === legacyObserved);
  };
  const activeReviewScope = (c: Claim) => c.observedIssueRevision === c.approval?.issueRevision && c.observedReviewLink === true
    && (delivery?.reviewScopeCurrent?.(c) ?? true);
  function currentReview(c: Claim, observation = reviewObservation(c)) {
    const { observed, verification, recheck, failureKey } = observation;
    if (!activeReviewScope(c) || reviewUnavailable.get(c.number) === failureKey) return;
    const row = lastReview(c, observation);
    if (!row || requiresAttributionReview(row, observed)) return;
    if (c.pull?.state === "OPEN" && ("reviewedBaseRevision" in row.receipt
      ? row.receipt.reviewedBaseRevision !== c.pull.baseRevision
      : row.receipt.status === "pass" && !!c.pull.baseRevision)) return;
    if (recheck !== undefined && !permits(c.claimedBy)) return;
    const digest = "recheckDigest" in row.receipt ? row.receipt.recheckDigest : undefined;
    // 损坏的当版凭据不使用已存补验。观察键仍绑定补验摘要，只可复用没有通过资格的结果。
    const rejected = observation.rejectedRun && row.observed === observed && row.receipt.status !== "pass"
      && "recheck" in row.receipt && row.receipt.recheck === "unavailable" && digest === undefined;
    if (digest !== recheck?.digest && !rejected) return;
    const { key } = row.receipt;
    if (key.repo.toLowerCase() !== repo.toLowerCase() || key.issue !== c.number
      || key.pull !== c.pull?.number || key.head !== c.pull?.head || key.issueRevision !== c.approval?.issueRevision
      || key.plan.id !== c.approval?.planId || key.plan.version !== c.approval?.version
      || !isDeepStrictEqual(key.plan.quality, c.approval?.quality)) return;
    const proof = key.verification;
    // 校验器已用自身时钟核对有效期，预加载证明可能使用自定义时钟。
    if (!proof) return verification?.startsWith("verified:") ? undefined : row;
    if (verification === `verified:${proof.digest}` && Number.isFinite(Date.parse(proof.expiresAt))) return row;
  }
  // 自动合并必须显式复核授权范围。旧版展示和修复流程仍使用其既有的范围检查。
  const currentDeliveryReview = (c: Claim) => delivery?.reviewScopeCurrent ? currentReview(c)?.receipt : undefined;
  function repairTarget(c: Claim) {
    const receipt = currentReview(c)?.receipt;
    if (!receipt || !canManageRepairIssues(c, connectionFor(c.claimedBy))) return;
    return repairAcceptanceTarget(c, receipt);
  }
  function repairProposal(c: Claim) {
    if (!delivery?.publishRepair || !permits(c.claimedBy)) return;
    const receipt = currentReview(c)?.receipt;
    if (!receipt) return;
    const connection = connectionFor(c.claimedBy);
    const remote = issuePublisher(connection);
    if (!connection.creation || !remote?.checkoutPublished || !remote.updatePublished) return;
    return repairFromReceipt(connection.repo, c, receipt);
  }
  function currentRepair(c: Claim) {
    const proposal = repairProposal(c);
    return proposal && "fix" in proposal ? proposal : undefined;
  }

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
    if (!review || !remote.reviewChanges || !c.approval?.quality || !c.pull?.head) return true;
    if (!activeReviewScope(c) || connection.repo.toLowerCase() !== repo.toLowerCase()) return true;
    const observation = reviewObservation(c);
    if (observation.runRepo !== undefined && observation.runRepo !== connection.repo) return true;
    const { observed, failureKey } = observation;
    const previous = lastReview(c, observation);
    // 旧设备回执只能展示历史。升级后轮询已关闭工单时，避免重新调用模型。
    if (observation.legacyDevice && !retry && !previous && (c.state !== "OPEN" || c.pull.state !== "OPEN")
      && c.deliveryReviews?.some(({ receipt }) => receipt.key.pull === c.pull?.number && receipt.key.head === c.pull?.head)) return true;
    if (previous && requiresAttributionReview(previous, observed) && (c.state !== "OPEN" || c.pull.state !== "OPEN")) {
      // 已合并的受管续修可能还在等成员验收。旧回执只用于识别待办，验收必须等新复核。
      if (!retry || c.repairAcceptance || !canManageRepairIssues(c, connection)
        || !repairAcceptanceTarget(c, previous.receipt)) return true;
    }
    const prior = currentReview(c, observation)?.receipt;
    if (prior && (!retry || prior.implementation && prior.requirements || Object.hasOwn(prior, "waitingForEvidence"))) return true;
    if (reviewUnavailable.get(c.number) === failureKey && !retry) return true;
    if (reviewJobs.size >= maxActive || reviewJobs.has(c.number)) return false;
    const latestInScope = () => {
      const latest = claims.get(c.number);
      if (!latest || signal.aborted || !activeReviewScope(latest)) return;
      const current = reviewObservation(latest);
      // 同一次执行可以从预留转为完成，但不能把旧认领的结果记到新授权下。
      if (current.binding === observation.binding && (current.recheck !== undefined) === (observation.recheck !== undefined)
        && isDeepStrictEqual(current.recheck, reviewer?.recheckVersion?.(c, observation.upstream))) return latest;
    };
    const unavailable = () => {
      const latest = latestInScope();
      if (!latest) return;
      reviewUnavailable.set(c.number, reviewObservation(latest).failureKey);
      log({ kind: "github.issue", subject: subject(c.number), flowId: c.approval?.flowId, details: {
        action: "delivery-review-unavailable", pull: c.pull?.number, head: c.pull?.head,
      } });
    };
    const mayRecheck = () => {
      const latest = claims.get(c.number);
      const original = observation.recheck;
      if (!latest || !original || signal.aborted || !activeReviewScope(latest) || !permits(latest.claimedBy)
        || !delivery.reviewScopeCurrent?.(latest) || latest.reviewFix?.state === "running" || latest.reviewFix?.state === "publishing") return false;
      // 证明更新会废弃复核输入，已预留的补验仍需按自己的授权完成核对。
      const current = reviewObservation(latest);
      return current.recheck?.id === original.id && current.recheck.binding === original.binding
        && isDeepStrictEqual(current.upstream, observation.upstream)
        && latest.claimedBy === c.claimedBy && latest.account === c.account && latest.requestId === c.requestId
        && isDeepStrictEqual(latest.delivery, c.delivery) && isDeepStrictEqual(latest.target, c.target);
    };
    const job = Promise.resolve().then(() =>
      review(c, connection, remote, signal, observation.upstream, mayRecheck, () => !!latestInScope())).then(receipt => {
      const latest = latestInScope();
      if (!latest) return;
      if (!receipt) { unavailable(); return; }
      if (observation.recheck !== undefined && !mayRecheck()) return;
      const reviewedObservation = reviewObservation(latest).observed;
      save({ ...latest, deliveryReviews: [...(latest.deliveryReviews ?? []), {
        observed: reviewedObservation, receipt, evidencePolicy, recordedAt: Date.now(),
      }] },
        `delivery-review-${receipt.status}`);
      reviewUnavailable.delete(c.number);
    }).catch(unavailable).finally(() => { reviewJobs.delete(c.number); });
    reviewJobs.set(c.number, job);
    return true;
  }

  function repairCards(actor: string) {
    return repairDecisions(actor).map(({ repair, claim, existing }) => repairDecisionCard(repair, claim.syncedAt, existing?.issue));
  }

  function hasRepair(id: string) {
    return [...claims.values()].some(claim => claim.reviewRepairs?.some(item => item.id === id) || currentRepair(claim)?.id === id);
  }

  function answerRepair(id: string, actor: string, input: unknown) {
    const selected = repairDecisions(actor).find(({ repair }) => repair.id === id);
    if (!selected) return 409;
    const { claim, repair, existing, managed } = selected;
    const answer = readRepairDecision(input, existing?.issue);
    if (!answer) return 422;
    const decision = answer === "declined" ? "declined" : "approved";
    const record: RepairRound = { id, head: repair.fix.head, decision, at: Date.now(),
      ...(decision === "approved" ? repairPublication(repair, managed, answer === "approved" ? existing : undefined) : {}) };
    try {
      save({ ...claim, reviewRepairs: [...(claim.reviewRepairs ?? []), record] }, `review-repair-${decision}`);
    } catch { return 503; }
    if (decision === "approved") void syncDelivery().catch(() => undefined);
    return 200;
  }

  async function acceptRepairs(number: number, actor: string, input: unknown) {
    const current = () => claims.get(number);
    const status = await acceptRepairDelivery(actor, input, current, repairTarget, async (claim, target) => {
      const connection = connectionFor(claim.claimedBy);
      if (!claim.approval || !claim.target) return false;
      const [issue, pull] = await Promise.all([connection.read(number),
        issuePublisher(connection)?.find(claim.target.branch, target.head, target.pull)]);
      return issue.number === claim.number && !!pull && sameAcceptedPull(target, pull) && issueRevision(issue) === claim.approval.issueRevision
        && issue.pulls.some(item => item.number === target.pull);
    }, save);
    if (status === 200) void syncDelivery().catch(() => undefined);
    return status;
  }

  function reviewStatus(flowId: string, actor: string, sharedReviewer = false) {
    const now = verificationNow();
    return [...claims.values()].filter(c => c.approval?.flowId === flowId && (sharedReviewer || c.claimedBy === actor) && c.pull?.head)
      .map(c => {
        const observation = reviewObservation(c);
        const { failureKey, verification } = observation;
        const current = activeReviewScope(c);
        const failed = reviewUnavailable.get(c.number) === failureKey;
        const proposedRepair = repairProposal(c);
        const repairs = c.reviewRepairs?.filter(item => item.decision === "approved").map(({ head, issue, id, completedHead }) =>
          ({ head, issue, completedHead, state: c.reviewFix?.repairId === id ? c.reviewFix.state : completedHead ? "complete" : issue ? "linked" : "queued",
            ...(issue ? { url: `https://github.com/${repo}/issues/${issue}` } : {}) }));
        const currentRow = currentReview(c, observation);
        const acceptance = sharedReviewer && !c.repairAcceptance ? repairTarget(c) : undefined;
        return { number: c.number, pull: c.pull?.number, head: c.pull?.head, running: reviewJobs.has(c.number),
          ...(acceptance ? { acceptRepairs: acceptance } : {}),
          ...(c.repairAcceptance ? { acceptedRepairs: c.repairAcceptance.closedIssues.length } : {}),
          ...(repairs?.length ? { repairs } : {}),
          ...(proposedRepair && "reason" in proposedRepair ? { repairUnavailable: proposedRepair.reason } : {}),
          issueUrl: `https://github.com/${repo}/issues/${c.number}`,
          planVersion: c.approval?.version,
          ...(failed ? { reviewFailed: true } : {}),
          ...(verification?.startsWith("inactive:") ? { verificationInactive: true } : {}),
          unavailable: failed || !!c.observedIssueRevision && !current,
          reviews: (c.deliveryReviews ?? []).map(row => {
            // 旧记录没有摘要，不能用本轮材料重新解释历史结论。
            const receipt: typeof row.receipt & { evidenceSummary?: import("./pull-review.mts").ReviewEvidenceSummary } = row.receipt;
            const proof = receipt.key.verification;
            const expiresAt = proof ? Date.parse(proof.expiresAt) : undefined;
            const verified = !!proof && verification === `verified:${proof.digest}`;
            return { ...receipt, ...(row.recordedAt ? { recordedAt: row.recordedAt } : {}), current: row === currentRow,
              ...(!verified && expiresAt !== undefined && now >= expiresAt ? { verificationExpired: true } : {}) };
          }) };
      });
  }
  return { activeReviewScope, currentRepair, markRepairClosed, queueReview, repairCards, hasRepair, answerRepair, acceptRepairs,
    reviewStatus, currentDeliveryReview, pending: () => reviewJobs.values() };
}
