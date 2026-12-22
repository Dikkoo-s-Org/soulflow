import { createIssueBranch } from "../../connections/git/issue-branch.mts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { issuePublisher, issueRevision, type IssueDetail, type IssueTracker } from "../../connections/issue-tracker.mts";
import { canWaitForDevice, deviceWaitBinding } from "../../delivery/device-wait.mts";
import { type ModelStartGuard, IssueDeliveryFailed, IssueDeliverySourcesChanged, IssueDeviceUnavailable, IssueVerificationUncertain } from "../../delivery/execution-contracts.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import type { DeliverySpec } from "../../delivery/plan.mts";
import type { LocalCandidate } from "../../execution/candidate/local-recovery.mts";
import { verifyDeviceRun, verifyPreparedCommit, verifyPreparedRetry, verifyPreparedRun } from "../../execution/candidate/issue.mts";
import type { SourceHandoff, SourceProducer } from "../../execution/issue/source-handoff.mts";
import type { IssueDeliveryOptions, SaveIssueClaim } from "./contracts.mts";
import { amendmentRecoveryBound } from "./amendment/record.mts";
import { retriesApprovedDeviceBase } from "./recovery/source-refresh.mts";
import { describeIssuePull } from "./pull-description.mts";
import { workerRecoveryAttemptId, workerScope } from "./recovery/worker.mts";
import { assertRetryCurrent, candidateAuthorization, retryCandidate } from "./recovery/issue-candidate.mts";

type IssueDevelopmentOptions = {
  delivery: IssueDeliveryOptions | undefined;
  claims: ReadonlyMap<number, Claim>;
  abortSignal: AbortSignal;
  connectionFor: (actor: string) => IssueTracker;
  save: SaveIssueClaim;
  permits: (actor: string) => boolean;
  stillAssignee: (claim: Claim, issue: IssueDetail) => boolean;
  saveStoppedAndRetry: (owner: Claim, stopped: Claim, event: string) => void;
  refusedBeforeStart?: (claim: Claim, expected: string) => boolean;
  guard?: (claim: Claim) => ModelStartGuard | undefined;
  version?: (claim: Claim) => string | false | undefined;
  recordDeferredCleanup: (claim: Claim, artifact: string) => void;
};

export function createIssueDevelopment({ delivery, claims, abortSignal, connectionFor, save, permits, stillAssignee, saveStoppedAndRetry,
  recordDeferredCleanup, guard, version, refusedBeforeStart }: IssueDevelopmentOptions) {
  return async function develop(c: Claim, spec: DeliverySpec, upstream: string[], recoverCheckedHead?: string, deferIfNoDevice = false,
    localCandidate?: LocalCandidate) {
    const startGuard = guard?.(c);
    const changed = () => startGuard && startGuard.version !== version?.(c);
    const connection = connectionFor(c.claimedBy);
    const remote = issuePublisher(connection);
    const current = () => claims.get(c.number) ?? c;
    let verifiedProducers: { producer: SourceProducer; issueRevision: string }[] | undefined;
    const verifiedIssueRevisions = () => verifiedProducers?.map(({ producer, issueRevision }) => ({ issue: producer.issue, issueRevision }));
    const approvedProducer = (issue: number, sources: readonly string[], baseName: string) => {
      const parent = claims.get(issue);
      const target = parent?.target;
      const pull = parent?.pull;
      if (!parent?.delivery || !parent.approval || !c.approval || parent.requestId !== c.requestId || parent.claimedBy !== c.claimedBy
        || parent.account !== c.account || parent.approval.flowId !== c.approval.flowId
        || parent.approval.planId !== c.approval.planId || parent.approval.version !== c.approval.version
        || !isDeepStrictEqual(parent.approval.quality, c.approval.quality)
        || parent.delivery.baseRevision !== spec.baseRevision || !target || !pull || pull.state !== "MERGED"
        || !pull.mergeCommit || !upstream.includes(pull.mergeCommit) || pull.baseName !== baseName || pull.head !== target.head
        || sources.some(path => !parent.delivery?.files.includes(path))) throw new IssueDeliverySourcesChanged();
      const producer: SourceProducer = {
        issue, pull: pull.number, head: target.head, merge: pull.mergeCommit, baseName,
        files: [...parent.delivery.files, ...(parent.delivery.createFiles ?? [])], sources,
      };
      return { target, pull, producer, issueRevision: parent.approval.issueRevision };
    };
    const producerApprovalsCurrent = () => verifiedProducers?.every(({ producer, issueRevision }) => {
      const latest = approvedProducer(producer.issue, producer.sources, producer.baseName);
      return latest.issueRevision === issueRevision && isDeepStrictEqual(latest.producer, producer);
    });
    const producers = async (baseName: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (!remote || !c.approval?.quality || !delivery?.reviewScopeCurrent?.(current())) throw new IssueDeliverySourcesChanged();
      const groups = new Map<number, string[]>();
      for (const { issue, path } of spec.sourceFrom ?? []) {
        if (!spec.dependsOn.includes(issue) || !spec.sourcePaths?.includes(path)) throw new IssueDeliverySourcesChanged();
        groups.set(issue, [...(groups.get(issue) ?? []), path]);
      }
      const verified = await Promise.all([...groups].map(async ([issue, sources]) => {
        const { target, pull, producer, issueRevision: approvedRevision } = approvedProducer(issue, sources, baseName);
        const [livePull, liveIssue] = await Promise.all([remote.find(target.branch, target.head, pull.number), connection.read(issue)])
          .catch(() => { throw new IssueDeliverySourcesChanged(); });
        signal.throwIfAborted();
        if (claims.get(issue)?.target !== target || livePull?.number !== pull.number || livePull.head !== target.head
          || livePull.state !== "MERGED" || livePull.baseName !== baseName || livePull.mergeCommit !== pull.mergeCommit
          || issueRevision(liveIssue) !== approvedRevision || !liveIssue.pulls.some(item => item.number === pull.number)) {
          throw new IssueDeliverySourcesChanged();
        }
        return { producer, issueRevision: approvedRevision };
      }));
      // 后续回读必须与本轮复核开始时的证据一致，不能把旧结论套到新版上。
      if (verifiedProducers && !isDeepStrictEqual(verifiedProducers, verified)) throw new IssueDeliverySourcesChanged();
      verifiedProducers ??= structuredClone(verified);
      return verified.map(({ producer }) => producer);
    };
    try {
      if (!remote || !delivery || !permits(c.claimedBy)) throw new IssueDeliverySourcesChanged();
      if ((c.phase === "readyToPublish") !== !!c.prepared) throw new IssueDeliverySourcesChanged();
      if (c.localCandidateRecovery && !localCandidate && !c.prepared) throw new IssueDeliverySourcesChanged();
      const resume = retryCandidate(c, connection.repo, delivery, upstream);
      const checkRetry = () => {
        if (resume) assertRetryCurrent(c, current(), claims, upstream, connection.repo, delivery);
      };
      if (spec.createFiles?.length && (delivery.executionMode !== "local" || !c.approval?.quality
        || !delivery.reviewScopeCurrent?.(current()))) throw new IssueDeliverySourcesChanged();
      if (!c.prepared) {
        // 设备离线后仍保留接单历史。只允许核对已有结果，不能自动改由本机再做一遍。
        if (delivery.executionMode === "local" && delivery.hasAnyWorkerAttempt?.(connection.repo, c.number)) {
          throw new IssueVerificationUncertain("needs-reconciliation");
        }
        if ((await connection.account()).toLowerCase() !== c.account.toLowerCase()) throw new IssueDeliverySourcesChanged();
        const issue = await connection.read(c.number);
        if (!stillAssignee(c, issue) || issue.pulls.length) throw new IssueDeliverySourcesChanged();
      }
      if (c.approval && delivery.reviewScopeCurrent && !delivery.reviewScopeCurrent(current())) {
        throw new IssueDeliverySourcesChanged();
      }
      const scope = workerScope(connection.repo, c);
      if (resume && c.prepared && !Object.hasOwn(c.prepared.checked ?? {}, "runReceipt")) {
        const child = c.issueCandidates?.[1];
        if (!scope || !child) throw new IssueDeliverySourcesChanged();
        await verifyPreparedRetry(c.prepared, { issue: c.number, proof: scope, spec }, resume, child, abortSignal)
          .catch(() => { throw new IssueDeliverySourcesChanged(); });
      }
      const recoveryReady = (claim: Claim) => claim.sourceRefresh?.state === "passed"
        || retriesApprovedDeviceBase(claim, delivery.sourceRefresh);
      const branch = c.prepared?.branch ?? createIssueBranch(c.number);
      const reuseApprovedRevision = c.pendingWorkerAttempt && c.recoveryDispatchAttempt === c.pendingWorkerAttempt && c.sourceRefresh
        && amendmentRecoveryBound(c, c.pendingWorkerAttempt, c.sourceRefresh.revision);
      let reviewedHandoff = reuseApprovedRevision ? c.sourceHandoff : undefined;
      if (changed()) throw new IssueDeliverySourcesChanged();
      const prepared = c.prepared ?? await delivery.prepare({ ...(startGuard ? { startGuard } : {}), number: c.number, spec, branch, publisher: remote, upstream,
        ...(c.deviceWait || c.pendingWorkerAttempt ? { requireDevice: true as const } : {}),
        ...(deferIfNoDevice ? { deferIfNoDevice: true as const } : {}),
        ...(recoverCheckedHead ? { recoverCheckedHead } : {}),
        ...(localCandidate ? { localCandidate } : {}),
        ...(c.failure && (c.retryCount || c.pendingWorkerAttempt) ? { previousFailure: c.failure } : {}),
        ...(spec.sourceFrom?.length && delivery.reviewSourceHandoff ? { sourceHandoff: {
          ...(c.sourceRefresh ? { refreshRevision: c.sourceRefresh.revision } : {}),
          ...(reuseApprovedRevision ? { reuseApprovedRevision: true as const } : {}),
          current: producers,
          ready() {
            abortSignal.throwIfAborted();
            const latest = current();
            if (latest.phase !== "checkingSources" || !delivery.reviewScopeCurrent?.(latest)) throw new IssueDeliverySourcesChanged();
            const pendingAttempt = c.pendingWorkerAttempt ?? c.retriedWorkerAttempt;
            const recoveringAttempt = !!pendingAttempt && delivery.sourceRefresh?.attemptId === pendingAttempt;
            let handoffRelease = latest.handoffRelease;
            // 合并没有改动本单的源码时，不会生成交接证明，也无需创建放行回执。
            if (reviewedHandoff || verifiedProducers || c.sourceRefresh) {
              const handoff = latest.sourceHandoff;
              const approval = latest.approval;
              if (!approval || !isDeepStrictEqual(approval, c.approval) || !handoff || !isDeepStrictEqual(handoff, reviewedHandoff)
                || handoff.finding.status !== "pass" || handoff.finding.revision !== handoff.proof.execution
                || handoff.proof.original !== spec.baseRevision || !verifiedProducers?.length
                || !isDeepStrictEqual(handoff.proof.producers, verifiedProducers.map(({ producer }) => producer))
                || !isDeepStrictEqual(handoff.upstreamIssueRevisions, verifiedIssueRevisions())
                || !producerApprovalsCurrent()) {
                throw new IssueDeliverySourcesChanged();
              }
              if (c.sourceRefresh && (handoff.proof.execution !== c.sourceRefresh.revision
                || (recoveringAttempt ? !delivery.hasWorkerAttempt?.(connection.repo, c.number)
                  : delivery.hasWorkerAttempt?.(connection.repo, c.number) !== false))) {
                throw new IssueDeliverySourcesChanged();
              }
              handoffRelease ??= {
                id: randomUUID(),
                releasedAt: Date.now(),
                planVersion: approval.version,
                upstream: handoff.proof.producers.map(({ issue, pull, merge }) => ({ issue, pull, mergeCommit: merge })),
                executionRevision: handoff.proof.execution,
              };
            }
            if (recoveringAttempt && pendingAttempt) {
              const scope = workerScope(connection.repo, latest);
              if (!scope || workerRecoveryAttemptId(delivery, scope, latest) !== pendingAttempt
                || !delivery.recoverDeviceTestAttempts?.has(pendingAttempt)) throw new IssueDeliverySourcesChanged();
            }
            const { handoffReleaseNotRequired: _priorReleaseRequirement, ...ready } = latest;
            save({ ...ready, ...(handoffRelease ? { handoffRelease } : { handoffReleaseNotRequired: true }),
              ...(c.sourceRefresh ? { sourceRefresh: { ...c.sourceRefresh, state: "passed", woken: true } } : {}),
              phase: c.deviceWait ? "waitingDevice" : "developing" }, recoveringAttempt ? "source-refresh-reviewed" : c.sourceRefresh?.woken ? "source-refresh-resumed" : "woken");
          },
          async review(proof: SourceHandoff, sources: Record<string, string>, signal: AbortSignal) {
            const upstreamIssueRevisions = verifiedIssueRevisions();
            if (!upstreamIssueRevisions?.length
              || !isDeepStrictEqual(proof.producers, verifiedProducers?.map(({ producer }) => producer))) throw new IssueDeliverySourcesChanged();
            const finding = await delivery.reviewSourceHandoff?.(current(), proof, sources, signal);
            if (!finding || finding.revision !== proof.execution) throw new IssueDeliverySourcesChanged();
            signal.throwIfAborted();
            const sourceHandoff = { proof, finding, upstreamIssueRevisions };
            save({ ...current(), sourceHandoff }, `dependency-source-${finding.status}`);
            if (finding.status !== "pass") throw new IssueDeliverySourcesChanged();
            reviewedHandoff = structuredClone(sourceHandoff);
          },
        } } : {}),
        repairing: diagnostic => save(current(), "patch-repair", diagnostic),
        ...(scope ? { workerProof: scope,
          candidateCheckpoint: {
            round: (c.retryCount ?? 0) + 1,
            authorization: candidateAuthorization(c, upstream),
            ...(resume ? { resume } : {}),
            save(candidate) {
              abortSignal.throwIfAborted();
              checkRetry();
              const latest = current();
              if (latest.phase !== "developing" || latest.requestId !== c.requestId || !permits(c.claimedBy)
                || !isDeepStrictEqual(workerScope(connection.repo, latest), scope)
                || !isDeepStrictEqual(latest.delivery, c.delivery)) throw new IssueDeliverySourcesChanged();
              save({ ...latest, issueCandidates: [...(latest.issueCandidates ?? []), candidate] }, "candidate-saved");
            },
          },
          async revalidateWorker(signal: AbortSignal) {
            signal.throwIfAborted();
            const latest = await connection.read(c.number);
            const account = await connection.account();
            if (account.toLowerCase() !== c.account.toLowerCase() || !permits(c.claimedBy) || !stillAssignee(c, latest) || latest.pulls.length
              || (delivery.reviewScopeCurrent && !delivery.reviewScopeCurrent(current()))) {
              throw new IssueVerificationUncertain("needs-reconciliation");
            }
            const claim = current();
            checkRetry();
            if (claim.deviceWait && (delivery.executionMode !== "device"
              || !claim.deviceWait.offered && !canWaitForDevice(connection.repo, claim, delivery)
              || claim.deviceWait.binding !== deviceWaitBinding(connection.repo, claim))) throw new IssueDeliverySourcesChanged();
            if (claim.pendingWorkerAttempt) {
              const recoveryScope = workerScope(connection.repo, claim);
              const sourceReady = claim.phase === "checkingSources" && claim.sourceRefresh?.state === "reviewing"
                && claim.sourceHandoff?.finding.status === "pass"
                || (claim.phase === "developing" || claim.phase === "waitingDevice" && !!claim.deviceWait)
                  && recoveryReady(claim);
              if (!recoveryScope || workerRecoveryAttemptId(delivery, recoveryScope, claim) !== claim.pendingWorkerAttempt
                || !delivery.recoverDeviceTestAttempts?.has(claim.pendingWorkerAttempt)
                || claim.deviceWait && claim.deviceWait.offered !== claim.pendingWorkerAttempt
                || !sourceReady) throw new IssueDeliverySourcesChanged();
            }
            signal.throwIfAborted();
          } } : {}),
        ...(c.pendingWorkerAttempt ? { workerOffered: (attemptId: string) => {
          abortSignal.throwIfAborted();
          const pendingAttempt = c.pendingWorkerAttempt;
          const latest = current();
          if (!pendingAttempt || latest.pendingWorkerAttempt !== pendingAttempt
            || (latest.phase !== "developing" && !(latest.phase === "waitingDevice" && latest.deviceWait?.offered === pendingAttempt))
            || !recoveryReady(latest)) throw new IssueDeliverySourcesChanged();
          const { pendingWorkerAttempt: _pendingWorkerAttempt, ...confirmed } = latest;
          // 明确批准的失败回执沿原恢复门槛消费；新 offer 与旧回执在同次保存中交接。
          save({ ...confirmed, retriedWorkerAttempt: pendingAttempt, recoveryDispatchAttempt: attemptId,
            ...(latest.deviceWait ? { phase: "deviceOffered", deviceWait: { ...latest.deviceWait, offered: attemptId } } : {}),
            recoveredWorkerAttempts: [...new Set([...(latest.recoveredWorkerAttempts ?? []),
              ...(latest.recoveryDispatchAttempt && latest.retriedWorkerAttempt ? [latest.retriedWorkerAttempt] : []), pendingAttempt])],
            retryCount: (latest.recoveryDispatchAttempt ? latest.retryCount ?? 0 : 0) + 1 }, "worker-redispatched");
        } } : c.deviceWait ? { workerOffered: (attemptId: string) => {
          abortSignal.throwIfAborted();
          const latest = current();
          if (latest.phase !== "waitingDevice" || latest.deviceWait?.offered
            || latest.deviceWait?.binding !== deviceWaitBinding(connection.repo, latest)) throw new IssueDeliverySourcesChanged();
          save({ ...latest, phase: "deviceOffered", deviceWait: { ...latest.deviceWait, offered: attemptId } }, "device-offered");
        } } : {}),
        ...(c.approval ? { flowId: c.approval.flowId, planVersion: c.approval.version } : {}) },
        sessionId => { if (current().sessionId !== sessionId) save({ ...current(), sessionId,
          ...(current().deviceWait ? { phase: "developing" as const } : {}) }, "connected"); }, abortSignal,
        accountAssignment => save({ ...current(), accountAssignment }, "account-assigned"));
      if (!c.prepared) {
        abortSignal.throwIfAborted();
        if (changed() || current().phase !== "developing") throw new IssueDeliverySourcesChanged();
        save({ ...current(), prepared, phase: "readyToPublish" }, "local-check-complete");
      }
      const verified = Object.hasOwn(prepared.checked ?? {}, "runReceipt") ? current() : undefined;
      if (verified) {
        const proof = workerScope(connection.repo, verified);
        const authorization = candidateAuthorization(verified, upstream);
        if (!proof || authorization !== candidateAuthorization(c, upstream)
          || !isDeepStrictEqual(verified.delivery, spec) || !isDeepStrictEqual(verified.prepared, prepared)) {
          throw new IssueDeliverySourcesChanged();
        }
        const parent = retryCandidate(verified, connection.repo, delivery, upstream);
        try {
          await verifyPreparedRun(prepared, { issue: verified.number, proof, spec, authorization },
            verified.issueCandidates ?? [], (verified.retryCount ?? 0) + 1, parent, abortSignal);
        } catch {
          // 这里只读 Git，尚未写入发布目标。关停时保留原提交，下次恢复重新核对。
          if (abortSignal.aborted) return;
          throw new IssueDeliverySourcesChanged();
        }
        if (abortSignal.aborted) return;
      }
      const deviceClaim = current();
      const hasDeviceReceipt = Object.hasOwn(prepared.checked ?? {}, "deviceRunReceipt");
      const ordinaryDevice = !deviceClaim.localCandidateRecovery && !localCandidate && !deviceClaim.reviewFix
        && !deviceClaim.issueCandidates?.length && !Object.hasOwn(prepared.checked ?? {}, "runReceipt");
      // 旧适配器只提供发布目标或测试名。生产设备始终注入查询，缺证时须停止。
      const priorAttempt = delivery.hasAnyWorkerAttempt?.(connection.repo, c.number);
      const needsDevice = ordinaryDevice && (delivery.testedPatch || prepared.checked?.validation || c.prepared && priorAttempt)
        && (priorAttempt || deviceClaim.deviceWait?.offered || deviceClaim.recoveryDispatchAttempt || deviceClaim.attemptedCheckedRecovery
          || delivery.hasWorkerAttempt?.(connection.repo, c.number) || delivery.executionMode === "device");
      const lookupDevice = hasDeviceReceipt || needsDevice;
      const deviceProof = lookupDevice ? workerScope(connection.repo, deviceClaim) : undefined;
      const deviceAttempt = deviceProof && delivery.testedPatch?.(deviceProof);
      if (lookupDevice) {
        if (!ordinaryDevice || !deviceProof || !deviceAttempt || !delivery.reviewScopeCurrent?.(deviceClaim)
          || !isDeepStrictEqual(deviceClaim.prepared, prepared) || !isDeepStrictEqual(deviceClaim.delivery, c.delivery)
          || candidateAuthorization(deviceClaim, upstream) !== candidateAuthorization(c, upstream)) throw new IssueDeliverySourcesChanged();
        const authorization = candidateAuthorization(deviceClaim, upstream);
        try {
          const receipt = verifyDeviceRun(prepared.checked, prepared.head, prepared.executionRevision,
            { issue: c.number, proof: deviceProof, spec, authorization }, deviceAttempt, deviceClaim);
          await verifyPreparedCommit(prepared, receipt, abortSignal);
        } catch {
          if (abortSignal.aborted) return;
          throw new IssueDeliverySourcesChanged();
        }
      }
      // 刷新摘要不包含正文，因此 Git 核验后仍要比对工单修订。
      // 网络读失败时保留已经测试过的提交。重试只重新读取，仍须先写入发布目标再推送。
      const observed = await Promise.all([connection.account(), connection.read(c.number)]).catch(() => undefined);
      if (!observed || abortSignal.aborted) return;
      const [account, checkedIssue] = observed;
      if (account.toLowerCase() !== c.account.toLowerCase() || !stillAssignee(c, checkedIssue)
        || checkedIssue.pulls.length || current().phase !== "readyToPublish") throw new IssueDeliverySourcesChanged();
      const handoff = current().sourceHandoff;
      // 重启后也只能沿用复核时核对过的上游版本，旧记录缺少该证据时保留候选待核对。
      if (handoff && (handoff.finding.status !== "pass" || handoff.proof.execution !== prepared.executionRevision
        || !handoff.upstreamIssueRevisions?.length
        || !isDeepStrictEqual(await producers(handoff.proof.producers[0]?.baseName ?? "", abortSignal), handoff.proof.producers)
        || !isDeepStrictEqual(handoff.upstreamIssueRevisions, verifiedIssueRevisions())
        || !producerApprovalsCurrent())) throw new IssueDeliverySourcesChanged();
      const latest = current();
      checkRetry();
      if (latest.phase !== "readyToPublish" || !isDeepStrictEqual(latest.sourceHandoff, handoff)
        || changed() || !permits(c.claimedBy) || (c.approval && delivery.reviewScopeCurrent && !delivery.reviewScopeCurrent(latest))) {
        throw new IssueDeliverySourcesChanged();
      }
      const profile = delivery.repositoryJest;
      const result = prepared.checked?.validation?.repositoryJest;
      if ((profile || result) && (!profile || !result || prepared.checked?.head !== prepared.head
        || result.repo !== connection.repo.toLowerCase() || result.repo !== profile.repo
        || result.packagePath !== profile.packagePath || result.testFile !== profile.testFile
        || !Number.isSafeInteger(result.passed) || result.passed < 1)) throw new IssueDeliverySourcesChanged();
      // 刷新同一工单会替换对象，只允许同步时间发生变化。
      if (verified && (!isDeepStrictEqual({ ...verified, syncedAt: latest.syncedAt }, latest)
        || delivery.executionMode === "device" || delivery.hasAnyWorkerAttempt?.(connection.repo, latest.number)
        || delivery.hasWorkerAttempt?.(connection.repo, latest.number)
        || upstream.length !== spec.dependsOn.length || spec.dependsOn.some((number, index) => {
          const pull = claims.get(number)?.pull;
          return pull?.state !== "MERGED" || pull.mergeCommit !== upstream[index];
        }))) throw new IssueDeliverySourcesChanged();
      abortSignal.throwIfAborted();
      if (deviceProof && deviceAttempt && (!isDeepStrictEqual({ ...deviceClaim, syncedAt: latest.syncedAt }, latest)
        || !isDeepStrictEqual(delivery.testedPatch?.(deviceProof), deviceAttempt)
        || upstream.length !== spec.dependsOn.length || spec.dependsOn.some((number, index) => {
          const pull = claims.get(number)?.pull;
          return pull?.state !== "MERGED" || pull.mergeCommit !== upstream[index];
        }))) throw new IssueDeliverySourcesChanged();
      const target = { branch, head: prepared.head, base: prepared.base };
      const { prepared: _prepared, ...local } = latest;
      save({ ...local, target, ...(prepared.checked ? { checked: prepared.checked } : {}), phase: "publishing" }, "checked");
      const description = describeIssuePull(checkedIssue, prepared.checked, prepared.head);
      const pull = await remote.publish({ ...prepared, branch, issue: c.number, ...description }, abortSignal);
      save({ ...current(), pull, phase: "submitted" }, "published");
    } catch (error) {
      const last = current();
      if (startGuard && changed() && !last.sessionId && !last.prepared && !last.target && !last.pendingWorkerAttempt
        && refusedBeforeStart?.(last, startGuard.version) && !last.issueCandidates?.length && !last.sourceRefresh && !abortSignal.aborted) {
        // 启动前失效时仍是原任务。已签发但未确认的占位继续由队列门禁拦截。
        const { deviceWait: _oldOffer, ...waiting } = last;
        save({ ...waiting, phase: "waiting" }, "evidence-waiting");
        return;
      }
      if (error instanceof IssueDeviceUnavailable) {
        if (error.retainedArtifact) recordDeferredCleanup(c, error.retainedArtifact);
        if (deferIfNoDevice && !abortSignal.aborted && last.phase === "waitingDevice"
          && last.deviceWait?.binding === deviceWaitBinding(connection.repo, last) && canWaitForDevice(connection.repo, last, delivery)) {
          return error.requiredFileBytes;
        }
      }
      if (last.phase === "waitingDevice" && canWaitForDevice(connection.repo, last, delivery)
        && (abortSignal.aborted || error instanceof IssueVerificationUncertain && error.reason === "interrupted")) return;
      const stale = error instanceof IssueDeliverySourcesChanged;
      const refreshingSources = last.sourceRefresh?.state === "reviewing";
      const uncertain = stale || refreshingSources || !!last.target || abortSignal.aborted || error instanceof IssueVerificationUncertain;
      const failure = !refreshingSources && error instanceof IssueDeliveryFailed ? error.failure
        : { stage: last.target ? "publish" as const : "preflight" as const, reason: "unavailable" as const };
      const stopped: Claim = { ...last, phase: uncertain ? "uncertain" : "deliveryFailed", failure };
      if (last.sourceRefresh?.state === "reviewing" && last.sourceHandoff?.proof.execution === last.sourceRefresh.revision
        && last.sourceHandoff.finding.status === "block") stopped.sourceRefresh = { ...last.sourceRefresh, state: "blocked" };
      saveStoppedAndRetry(c, stopped, stale ? "quality-source-changed" : uncertain ? "reconcile" : "failed");
    }
  };
}
