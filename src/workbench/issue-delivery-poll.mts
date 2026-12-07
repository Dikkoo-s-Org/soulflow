import { issuePublisher, issueRevision, type IssueDetail, type IssuePull, type IssueTracker } from "../connections/issue-tracker.mts";
import type { DeliveryTarget } from "../delivery/execution-contracts.mts";
import type { Claim, RemoteIssueState } from "../delivery/issue-state.mts";
import type { IssueDeliveryOptions } from "./issue-dispatch-contracts.mts";
import { closeAcceptedRepairIssues } from "./repair-issue-lifecycle.mts";

export function remoteIssue(item: Omit<IssueDetail, "body">): RemoteIssueState {
  const { number, title, url, state, assignees, pulls } = item;
  return { number, title, url, state, assignees, pulls, syncedAt: Date.now() };
}

type Options = {
  claims: ReadonlyMap<number, Claim>;
  delivery: IssueDeliveryOptions | undefined;
  signal: AbortSignal;
  connectionFor: (actor: string) => IssueTracker;
  confirmReviewFix: (claim: Claim, pull: IssuePull, target: DeliveryTarget) => void;
  save: (claim: Claim, event?: string) => void;
  queueReview: (claim: Claim, connection: IssueTracker, remote: NonNullable<ReturnType<typeof issuePublisher>>, retry: boolean) => void;
  markRepairClosed: (claim: Claim, number: number) => void;
  dispatchReady: (retry: boolean) => void;
};

export function createIssueDeliveryPoll({ claims, delivery, signal, connectionFor, confirmReviewFix,
  save, queueReview, markRepairClosed, dispatchReady }: Options) {
  let polling: Promise<void> | undefined;
  async function pollDelivery(retryReviews = false) {
    if (signal.aborted) return;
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
      if (!c || c.target !== prior.target || signal.aborted) continue;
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
        await closeAcceptedRepairIssues(latest, pull, connection, signal, number => markRepairClosed(latest, number))
          .catch(() => { unavailable = true; });
      }
    }
    dispatchReady(retryReviews);
    if (unavailable) throw Error("部分 GitHub PR 暂时无法读取。");
  }
  function sync(retryReviews = false): Promise<void> {
    if (retryReviews && polling) return polling.catch(() => undefined).then(() => sync(true));
    polling ??= pollDelivery(retryReviews).finally(() => { polling = undefined; });
    return polling;
  }
  return { sync, current: () => polling };
}
