import { isDeepStrictEqual } from "node:util";
import { sha256Hex, sha256HexPattern } from "../../../integrity/sha256.mts";
import { IssueDeliverySourcesChanged } from "../../../delivery/execution-contracts.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import type { IssueDeliveryOptions } from "../contracts.mts";

// 除执行器已经绑定的批准内容外，重试还必须来自原认领及同一组上游合并。
export function candidateAuthorization(c: Claim, upstream: readonly string[]) {
  return sha256Hex(JSON.stringify([c.requestId, c.claimedBy, c.account, c.approval, upstream]));
}

export function retryCandidate(c: Claim, repo: string, delivery: IssueDeliveryOptions, upstream: readonly string[]) {
  const failure = c.failure;
  const records = c.issueCandidates ?? [];
  if (c.localCandidateRecovery) {
    // 人工复验沿用最后一次失败，而自动续修成功的受检提交仍指向首轮失败。
    const last = records.at(-1);
    if ((last || failure?.issueCandidateDigest !== undefined) && (last?.round !== 2
      || !sha256HexPattern.test(last.digest) || last.digest !== failure?.issueCandidateDigest
      || c.localCandidateRecovery.revision !== c.delivery?.baseRevision || c.delivery?.createFiles?.length
      || !localOnly(c, repo, delivery))) throw new IssueDeliverySourcesChanged();
    return;
  }
  // 仅补丁格式失败后，第二轮可能是第一份受检候选，不存在待恢复的父记录。
  if (failure?.issueCandidateDigest === undefined && (!records.length || c.prepared && records.length === 1
    && !records[0]?.parentDigest && records[0]?.round === (c.retryCount ?? 0) + 1)) return;
  const [parent, child] = records;
  const authorization = candidateAuthorization(c, upstream);
  const code = failure?.isolation?.exitCode;
  const legacyPrepared = c.prepared && parent?.authorization === undefined && child?.authorization === undefined
    && child?.parentDigest === undefined;
  if (!parent || records.length !== (c.prepared ? 2 : 1) || parent.round !== 1 || parent.parentDigest !== undefined
    || !sha256HexPattern.test(parent.digest) || parent.digest !== failure?.issueCandidateDigest
    || failure.stage !== "tests" || failure.reason !== "check-failed" || failure.isolation?.step !== "quality"
    || failure.isolation.outcome !== "exit" || !code || !Number.isInteger(code) || code < 1 || code >= 125
    || c.retryCount !== 1 || !c.approval?.quality || !c.delivery?.baseRevision
    || c.state !== "OPEN" || c.target || c.pull || c.pulls.length || c.checked || c.claimUncertain || c.interruptedDevelopment
    || c.pendingWorkerAttempt || c.retriedWorkerAttempt || c.recoveryDispatchAttempt || c.recoveredWorkerAttempts?.length
    || c.deviceWait || c.sourceRefresh || c.attemptedCheckedRecovery || c.reviewFix
    || !localOnly(c, repo, delivery) || !delivery.reviewScopeCurrent?.(c)
    || (parent.authorization === undefined ? upstream.length > 0 : parent.authorization !== authorization)
    || (c.prepared && (child?.round !== 2 || (!legacyPrepared && (child.parentDigest !== parent.digest || child.authorization !== authorization))
      || child.head !== parent.head || child.head !== c.prepared.executionRevision || c.prepared.checked?.head !== c.prepared.head))) {
    throw new IssueDeliverySourcesChanged();
  }
  return parent;
}

function localOnly(c: Claim, repo: string, delivery: IssueDeliveryOptions) {
  return delivery.executionMode === "local" && delivery.hasAnyWorkerAttempt?.(repo, c.number) === false
    && !delivery.hasWorkerAttempt?.(repo, c.number);
}

export function assertRetryCurrent(original: Claim, current: Claim, claims: ReadonlyMap<number, Claim>,
  upstream: readonly string[], repo: string, delivery: IssueDeliveryOptions) {
  if (!isDeepStrictEqual(original.approval, current.approval) || !isDeepStrictEqual(original.delivery, current.delivery)
    || !isDeepStrictEqual(original.failure, current.failure) || !isDeepStrictEqual(original.issueCandidates?.[0], current.issueCandidates?.[0])
    || candidateAuthorization(original, upstream) !== candidateAuthorization(current, upstream)
    || current.delivery?.dependsOn.some((number, index) => {
      const pull = claims.get(number)?.pull;
      return pull?.state !== "MERGED" || pull.mergeCommit !== upstream[index];
    }) || !localOnly(current, repo, delivery)) {
    throw new IssueDeliverySourcesChanged();
  }
}
