import { issuePublisher, issueRevision, type IssuePull, type IssueTracker } from "../../connections/issue-tracker.mts";
import type { DeliveryTarget } from "../../delivery/execution-contracts.mts";
import { observeRemoteIssue, type Claim } from "../../delivery/issue/state.mts";
import type { IssueDeliveryOptions } from "./contracts.mts";
import { closeAcceptedRepairIssues } from "./repair/lifecycle.mts";

export { observeRemoteIssue as remoteIssue } from "../../delivery/issue/state.mts";

type Options = {
  claims: ReadonlyMap<number, Claim>;
  delivery: Pick<IssueDeliveryOptions, "review"> | undefined;
  signal: AbortSignal;
  connectionFor: (actor: string) => IssueTracker;
  confirmReviewFix: (claim: Claim, pull: IssuePull, target: DeliveryTarget) => void;
  save: (claim: Claim, event?: string) => void;
  queueReview: (claim: Claim, connection: IssueTracker, remote: NonNullable<ReturnType<typeof issuePublisher>>, retry: boolean) => boolean;
  markRepairClosed: (claim: Claim, number: number) => void;
  dispatchReady: (retry: boolean) => void;
};

type PollOperations = {
  publisherFor?: typeof issuePublisher;
  closeRepairs?: typeof closeAcceptedRepairIssues;
};

const historyLimit = 3;

export function createIssueDeliveryPoll({ claims, delivery, signal, connectionFor, confirmReviewFix,
  save, queueReview, markRepairClosed, dispatchReady }: Options, {
  publisherFor = issuePublisher, closeRepairs = closeAcceptedRepairIssues,
}: PollOperations = {}) {
  let polling: Promise<void> | undefined;
  let historyCursor = 0;
  const reviewRetries = new Map<number, DeliveryTarget>();
  async function pollDelivery(retryReviews = false) {
    if (signal.aborted) return;
    let unavailable = false;
    const items = [...claims.values()].flatMap(prior => {
      const target = prior.target;
      if (!target || (prior.phase !== "uncertain" && prior.phase !== "submitted")) return [];
      if (prior.reviewFix?.state === "running") return [];
      const connection = connectionFor(prior.claimedBy);
      const remote = publisherFor(connection);
      if (!remote) return [];
      const checkIssue = !!(delivery?.review && remote.reviewChanges && prior.approval?.quality);
      const acceptance = prior.repairAcceptance;
      const pendingRepairClosure = acceptance !== undefined && !!prior.reviewRepairs?.some(round =>
        round.decision === "approved" && round.publication?.pull === acceptance.pull && round.publication.root === round.id
        && round.issue !== undefined && !acceptance.closedIssues.includes(round.issue));
      const hasFollowUp = prior.reviewFix?.state === "publishing" || pendingRepairClosure
        || prior.reviewRepairs?.some(round => round.decision === "approved" && !round.completedHead);
      const historical = prior.phase === "submitted" && prior.pull?.state === "MERGED" && prior.state === "CLOSED"
        && ["SUCCESS", "FAILURE", "ERROR"].includes(prior.pull.ci ?? "") && !hasFollowUp;
      // 已合并的工单可能仍在等复核执行位，需要定期回读其关联。
      if (historical && !checkIssue) return [];
      return [{ prior, target, connection, remote, checkIssue, pendingRepairClosure, historical }];
    });
    for (const [number, target] of reviewRetries) {
      if (claims.get(number)?.target !== target) reviewRetries.delete(number);
    }
    if (retryReviews) {
      // 显式重试覆盖可复核工单。保留本轮配额或复核执行位没轮到的请求。
      for (const { prior, target, checkIssue } of items) {
        if (checkIssue) reviewRetries.set(prior.number, target);
      }
    }

    async function syncClaim({ prior, target, connection, remote, checkIssue, pendingRepairClosure }: (typeof items)[number]) {
      if (signal.aborted || claims.get(prior.number)?.target !== target) return;
      const pulled = await remote.find(target.branch, target.head, prior.pull?.number)
        .then(pull => ({ pull, failed: false }), () => ({ pull: undefined, failed: true }));
      unavailable ||= pulled.failed;
      const { pull } = pulled;
      if (!pull || signal.aborted || claims.get(prior.number)?.target !== target) return;
      const issue = checkIssue || pendingRepairClosure || (pull.state === "MERGED" && prior.state !== "CLOSED")
        ? await connection.read(prior.number).catch(() => undefined) : undefined;
      const c = claims.get(prior.number);
      if (!c || c.target !== target || signal.aborted) return;
      if (c.reviewFix?.state === "publishing") {
        confirmReviewFix(c, pull, target);
        return;
      }
      const changed = JSON.stringify(c.pull) !== JSON.stringify(pull);
      const observedIssueRevision = issue && checkIssue ? issueRevision(issue) : c.observedIssueRevision;
      const observedReviewLink = issue && checkIssue ? issue.pulls.some(other => other.number === pull.number) : c.observedReviewLink;
      if (changed || c.phase !== "submitted" || (issue && issue.state !== c.state) || observedIssueRevision !== c.observedIssueRevision
        || observedReviewLink !== c.observedReviewLink) {
        save({ ...c, ...(issue ? observeRemoteIssue(issue) : {}), pull, phase: "submitted", syncedAt: Date.now(),
          ...(observedIssueRevision ? { observedIssueRevision } : {}), ...(observedReviewLink === undefined ? {} : { observedReviewLink }) },
          changed ? "pull-sync" : undefined);
      }
      const latest = claims.get(c.number);
      if (latest?.phase === "submitted" && issue) {
        const pendingRetry = reviewRetries.get(c.number) === target;
        const admitted = queueReview(latest, connection, remote, retryReviews || pendingRetry);
        if (pendingRetry && admitted) reviewRetries.delete(c.number);
        await closeRepairs(latest, pull, connection, signal, number => markRepairClosed(latest, number))
          .catch(() => { unavailable = true; });
      }
    }

    for (const item of items) {
      if (!item.historical) await syncClaim(item);
    }
    if (signal.aborted) return;
    dispatchReady(retryReviews);

    const history = items.filter(item => item.historical).sort((a, b) => a.prior.number - b.prior.number);
    const start = Math.max(0, history.findIndex(item => item.prior.number > historyCursor));
    for (const item of [...history.slice(start), ...history.slice(0, start)].slice(0, historyLimit)) {
      if (signal.aborted) break;
      // 读取失败也推进游标，避免同一张工单反复占用轮转名额。
      historyCursor = item.prior.number;
      await syncClaim(item);
    }
    if (unavailable) throw Error("部分 GitHub PR 暂时无法读取。");
  }
  function sync(retryReviews = false): Promise<void> {
    if (retryReviews && polling) return polling.catch(() => undefined).then(() => sync(true));
    polling ??= Promise.resolve().then(() => pollDelivery(retryReviews)).finally(() => { polling = undefined; });
    return polling;
  }
  return { sync, current: () => polling };
}
