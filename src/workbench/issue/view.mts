import { isDeepStrictEqual } from "node:util";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { samePullRevision } from "../../connections/issue-tracker.mts";
import type { TakeoverRecord } from "../../delivery/issue/repair.mts";
import { projectExperienceDraft, type DeliveryReviewReceipt } from "../../planning/delivery-review.mts";
import { repairAcceptanceTarget, sameAcceptedPull } from "./repair/lifecycle.mts";
import { type Claim, issuePhases, type RemoteIssueState } from "../../delivery/issue/state.mts";
import { describeIsolationEvidence } from "../../execution/isolation-evidence.mts";
import { describeLegacyFileSize, describePatchDiagnostics } from "../../execution/patch-diagnostics.mts";
import type { IssueUsage } from "./usage.mts";
import type { IssueDeliveryOptions } from "./contracts.mts";
import { validationCounts } from "./validation-evidence.mts";

const stageNames = { preflight: "工单状态核对", checkout: "工作区准备", codex: "Codex 运行", dependencies: "依赖安装",
  patch: "补丁校验与应用", tests: "隔离检查", commit: "生成本地提交", publish: "远端发布", legacy: "旧版执行", device: "设备执行" };
const reasonNames = { unavailable: "暂无更细的失败记录", format: "替换格式无效", scope: "涉及未授权文件", redacted: "涉及已脱敏字段",
  apply: "补丁应用失败",
  match: "替换原文无法唯一定位", size: "文件大小超出边界", empty: "没有实际代码差异", "check-failed": "质量命令退出失败",
  "device-failed": "执行设备已确认失败", "device-interrupted": "执行设备已确认中断",
  "receipt-too-large": "设备本机检查已通过，但回执超过大小限制" };

export function failureMessage(failure: Pick<NonNullable<Claim["failure"]>, "stage" | "workerStage" | "reason">) {
  return `${stageNames[failure.workerStage ?? failure.stage]} · ${reasonNames[failure.reason]}`;
}

function failureEvidence(failure: NonNullable<Claim["failure"]>) {
  const patchSummary = failure.patchDiagnostics
    ? describePatchDiagnostics(failure.patchDiagnostics) : describeLegacyFileSize(failure.patchIssue);
  if (!failure.isolation && !patchSummary) return {};
  return { failureEvidence: {
    summary: [failure.isolation && describeIsolationEvidence(failure.isolation), patchSummary].filter(Boolean).join("；"),
    diagnostics: failure.isolation?.diagnostics ?? [],
    ...(failure.candidateDigest ? { candidateDigest: failure.candidateDigest } : {}),
    ...(failure.candidateFiles ? { candidateFiles: failure.candidateFiles.map(({ path, before, after, mode }) => ({ path, before, after, mode })) } : {}),
  } };
}

function waitingDependencyDetails(claims: ReadonlyMap<number, Claim>, number: number) {
  const claim = claims.get(number);
  const approval = claim?.approval;
  const delivery = claim?.delivery;
  if (claim?.state !== "OPEN" || !approval || !delivery?.dependsOn.length
    || !["waiting", "checkingSources", "waitingDevice"].includes(claim.phase)) return;

  return {
    phase: claim.phase,
    upstream: delivery.dependsOn.map(issue => {
      const upstream = claims.get(issue);
      const upstreamApproval = upstream?.approval;
      // 同一工单可以关联多条 PR，指定 PR 以同批同身份的交付回执为准。
      const sameBatch = !!(upstream && upstreamApproval && upstream.requestId === claim.requestId
        && upstream.claimedBy === claim.claimedBy && upstream.account.toLowerCase() === claim.account.toLowerCase()
        && upstreamApproval.flowId === approval.flowId && upstreamApproval.planId === approval.planId
        && upstreamApproval.version === approval.version && isDeepStrictEqual(upstreamApproval.quality, approval.quality));
      const pull = sameBatch ? upstream?.pull : undefined;
      return {
        id: JSON.stringify([approval.flowId, approval.planId, approval.version, claim.number, issue]),
        issue,
        paths: (delivery.sourceFrom ?? []).filter(source => source.issue === issue).map(source => source.path),
        upstreamKnown: sameBatch,
        ...(pull ? { pull: { number: pull.number, url: pull.url, state: pull.state, mergeCommit: pull.mergeCommit } } : {}),
      };
    }),
  };
}

function observedPull(claim: Claim, takeovers: readonly TakeoverRecord[]) {
  const pull = claim.pull;
  const head = pull?.head;
  if (!pull || !head || !gitSha1Pattern.test(head) || !claim.target
    || (claim.observedIssueRevision !== undefined && claim.observedIssueRevision !== claim.approval?.issueRevision)
    || (pull.state !== "OPEN" && pull.state !== "MERGED")) return;
  const observed = claim.pulls.find(item => item.number === pull.number);
  if (!observed || !samePullRevision(pull, observed) || observed.mergeCommit !== pull.mergeCommit
    || observed.ci !== pull.ci || claim.observedReviewLink === false) return;
  const verifiedEnds = takeovers.flatMap(row => row.pull === pull.number && row.ended?.verification.head === "verified"
    ? [row.ended] : []);
  const latestEnd = verifiedEnds.reduce<TakeoverRecord["ended"]>((latest, ended) =>
    !latest || ended.at >= latest.at ? ended : latest, undefined);
  if (latestEnd && latestEnd.head !== head && claim.syncedAt <= latestEnd.at) return;
  return { pull, head };
}

export function resolutionEvidence(repo: string, claim: Claim, takeovers: readonly TakeoverRecord[], receipt?: DeliveryReviewReceipt) {
  const currentPull = observedPull(claim, takeovers);
  if (!currentPull) return;
  const { pull, head } = currentPull;
  const accepted = claim.repairAcceptance;
  const current = repairAcceptanceTarget(claim, receipt);
  const reviewed = projectExperienceDraft({ repo, issue: claim.number, pull: pull.number, head }, receipt);
  const acceptanceMatches = reviewed && accepted && current && current.packetId === accepted.packetId && sameAcceptedPull(accepted, pull);
  return { pull: pull.number, head,
    ...(pull.ci === "SUCCESS" ? { ciPassed: true } : {}),
    ...(reviewed ? { reviewPassed: true } : {}),
    ...(acceptanceMatches ? { acceptedAt: accepted.at } : {}),
  };
}

// 接手登记只证明有人参与。结束时核对过提交及文件范围，才能说明具体改动。
export function goalParticipation(claim: Readonly<Claim>, records: readonly TakeoverRecord[], review?: DeliveryReviewReceipt,
  verifiedRun?: "local" | "device" | "review-fix") {
  const pull = claim.phase === "submitted" && (!claim.reviewFix || claim.reviewFix.state === "complete")
    ? observedPull(claim, records) : undefined;
  // 同头也可能串用其他尝试的凭据。只复用交付复核已核实的运行，不把旧名单当成通过证据。
  const checked = verifiedRun && pull && claim.checked?.head === pull.head ? claim.checked : undefined;
  const validation = checked?.validation;
  const approved = new Set([...(claim.delivery?.files ?? []), ...(claim.delivery?.createFiles ?? []),
    ...(claim.reviewFix?.testFiles ?? [])]);
  // 专项通过名单只含部分带编号的用例，不能用名单长度推断任一范围的总数。
  const tests = [];
  if (validation) {
    const { full, focused } = validationCounts(validation, path => approved.has(path));
    if (full) tests.push({ scope: "全量", passed: full.pass, skipped: full.skipped, todo: full.todo });
    if (focused) tests.push({ scope: "专项", passed: focused.passed, skipped: focused.skipped, todo: focused.todo });
    if (validation.repositoryJest && validation.commands.some(command => command.step === "jest" && command.exitCode === 0)) {
      tests.push({ scope: "Jest 专项", passed: validation.repositoryJest.passed, skipped: validation.skippedTotal });
    }
  }
  const target = repairAcceptanceTarget(claim, review);
  const accepted = pull && target && claim.repairAcceptance && target.packetId === claim.repairAcceptance.packetId
    && sameAcceptedPull(claim.repairAcceptance, pull.pull);
  return {
    ...(checked ? { executor: verifiedRun } : {}),
    ...(tests.length ? { tests } : {}),
    ...(accepted ? { repairAccepted: true } : {}),
    ...(claim.retryCount ? { retries: claim.retryCount } : {}),
    takeovers: records.map(({ kind, ended }) => {
      const verified = !!ended?.head && ended.verification.head === "verified" && ended.verification.scope === "verified";
      const paths = ended?.files?.filter(path => approved.has(path));
      return { kind, outcome: ended?.outcome ?? "open", verified,
        ...(verified ? { head: ended.head, paths } : {}) };
    }),
  };
}

// 只投影本次认领的事实，避免将工作区、报告或其他尝试的内容带入对话。
export function goalIssueProgress(claim: Readonly<Claim>, full = false) {
  const { phase, failure, reviewFix, pull } = claim;
  // 对话队列跳过已关闭的工单。保留排队历史，不再提示等待依赖或自动接续。
  if (claim.state === "CLOSED" && !reviewFix && (phase === "waiting" || phase === "waitingDevice")) {
    const stage = phase === "waitingDevice" ? "曾等待设备" : claim.retryCount ? "曾等待重试" : "曾排队";
    return { owner: claim.claimedBy, stage, closed: true, next: undefined, waiting: undefined };
  }
  const stage = reviewFix?.state === "running" ? "Codex 正在续修 PR"
    : reviewFix?.state === "publishing" ? "正在核对续修发布"
    : reviewFix?.state === "failed" ? "PR 续修失败"
    : phase === "waiting" && claim.retryCount ? "等待自动重试"
    : phase === "waiting" ? full ? "等待空闲执行位" : "等待调度" : issuePhases[phase];
  const evidence = phase === "submitted" && (!reviewFix || reviewFix.state === "complete")
    && pull && observedPull(claim, claim.takeovers ?? []);
  const retry = phase === "waiting" && claim.retryCount;
  const failed = ["deliveryFailed", "failed", "conflict", "uncertain"].includes(phase);
  const next = reviewFix?.state === "running" || reviewFix?.state === "publishing" ? "系统接续"
    : failed || reviewFix?.state === "failed" ? "核对失败或交付回执"
    : phase === "submitted" ? "核对 PR、CI 与验收" : "系统接续";
  return {
    owner: claim.claimedBy, stage, next, closed: claim.state === "CLOSED",
    ...(claim.sessionId && !reviewFix && !claim.retryCount && !claim.pendingWorkerAttempt && !claim.retriedWorkerAttempt
      && !["claiming", "waiting", "waitingDevice", "deviceOffered", "checkingSources"].includes(phase)
      ? { session: claim.sessionId } : {}),
    ...(phase === "waiting" && !retry ? { waiting: claim.delivery?.dependsOn } : {}),
    ...((reviewFix?.state === "failed" ? reviewFix.failureKnown === true : failed) && failure
      ? { reason: failureMessage(failure) } : {}),
    ...(pull && evidence ? { pull: { number: pull.number, head: evidence.head, state: pull.state, ci: pull.ci,
      merge: pull.mergeCommit } } : {}),
  };
}

export function issueDispatchSnapshot(repo: string, claims: ReadonlyMap<number, Claim>, candidates: readonly RemoteIssueState[],
  canClaim: boolean, delivery?: Pick<IssueDeliveryOptions, "conversation">, actor?: string, usage?: IssueUsage,
  recoveryHistory?: (number: number) => object | undefined) {
  return { repo, canClaim: canClaim && !delivery?.conversation, ...(delivery ? { deliveryEnabled: true, conversationEnabled: delivery.conversation === true } : {}), items: [
    ...[...claims.values()].reverse().map(({ requestId, account: _account, phase, delivery, pull, approval, failure,
      checked: _checked, deliveryReviews: _reviews, reviewRepairs: _repairs, repairAcceptance: _repairAcceptance,
      sourceHandoff: _sourceHandoff, sourceRefresh: _sourceRefresh, handoffRelease, handoffReleaseNotRequired,
      observedIssueRevision: _issueRevision, observedReviewLink: _reviewLink, retriedWorkerAttempt: _retriedWorkerAttempt,
      pendingWorkerAttempt: _pendingWorkerAttempt, recoveryDispatchAttempt: _recoveryDispatchAttempt,
      recoveredWorkerAttempts: _recoveredWorkerAttempts, workerRepairDecision: _workerRepairDecision,
      interruptedDevelopment: _interruptedDevelopment, prepared: _prepared, attemptedCheckedRecovery: _attemptedCheckedRecovery,
      localCandidateRecovery, issueCandidates: _issueCandidates,
      reviewTestFiles: _reviewTestFiles, takeovers: _takeovers, reviewFix,
      deviceWait: _deviceWait, sessionId, report,
      ...item }) => ({ ...item,
      ...(!approval || actor === item.claimedBy || actor === "reviewer" ? {
        ...(sessionId ? { sessionId } : {}), ...(report !== undefined ? { report } : {}),
      } : {}),
      ...(reviewFix ? { reviewFix: { from: reviewFix.from, state: reviewFix.state, pendingHead: reviewFix.pendingHead,
        base: reviewFix.base, repairId: reviewFix.repairId, testFiles: reviewFix.testFiles,
        retriedTests: reviewFix.retriedTests, testCheckFailed: reviewFix.testCheckFailed } } : {}),
      ...(actor && actor === item.claimedBy && recoveryHistory ? { recoveryHistory: recoveryHistory(item.number) } : {}),
      ...(delivery ? { dependsOn: delivery.dependsOn, mode: "delivery" } : {}),
      ...(actor && actor === item.claimedBy && usage ? { tokenUsage: usage.project({
        number: item.number, requestId, ...(approval ? { flowId: approval.flowId } : {}),
      }) } : {}),
      ...(actor === item.claimedBy ? { dependencyWait: waitingDependencyDetails(claims, item.number) } : {}),
      ...(actor === item.claimedBy && handoffRelease ? { handoffRelease: {
        id: handoffRelease.id,
        releasedAt: handoffRelease.releasedAt,
        planVersion: handoffRelease.planVersion,
        upstream: handoffRelease.upstream.map(({ issue, pull, mergeCommit }) => ({ issue, pull, mergeCommit })),
        executionRevision: handoffRelease.executionRevision,
      } } : {}),
      ...(actor === item.claimedBy && approval && delivery?.sourceFrom?.length && !handoffRelease && handoffReleaseNotRequired !== true
        ? { handoffReleasePending: true as const } : {}),
      ...(approval ? { flowId: approval.flowId } : {}),
      ...(failure ? { failureMessage: failureMessage(failure),
        ...failureEvidence(failure) } : {}),
      pulls: pull ? [...item.pulls.filter(other => other.number !== pull.number), pull] : item.pulls,
      progress: item.state === "CLOSED" ? "已关闭"
        : reviewFix?.state === "running" ? "Codex 正在续修 PR"
        : reviewFix?.state === "publishing" ? "正在核对续修发布"
        : reviewFix?.state === "failed" ? "PR 续修失败"
        : phase === "developing" && localCandidateRecovery ? "正在复验本机候选"
        : phase === "deliveryFailed" && failure?.reason === "receipt-too-large" ? "回执超限，交付未完成"
        : phase === "waiting" && item.retryCount ? "等待自动重试" : issuePhases[phase] })),
    ...candidates.filter(c => !claims.has(c.number)).map(c => ({ ...c, progress: "待认领" })),
  ] };
}
