import type { ReadBusinessDetails } from "../audit/contracts.mts";
import type { DeliveryFailure } from "./execution-contracts.mts";

type IssueEvent = {
  action: string;
  session?: string;
  codexAccount?: unknown;
  branch?: unknown;
  head?: unknown;
  patchCheck?: unknown;
  workerAttempt?: unknown;
  recoveredAttempt?: unknown;
  failure?: DeliveryFailure;
  reviewFix?: { from?: string; repairId?: string; testCheckFailed?: boolean };
  repairContinuation?: { integrationRevision?: string };
};

const issueKind = "github.issue";
const startsWork = new Set(["connected", "account-assigned", "local-check-complete", "checked", "published", "patch-repair"]);
const repairActions = new Set(["review-fix-started", "review-fix-failed"]);
const integrationActions = new Set([...repairActions, "review-fix-model-ready", "review-fix-connected",
  "review-fix-checked", "review-fix-published"]);

const failedChecks = (event: IssueEvent | undefined) => event?.failure?.stage === "tests" && event.failure.reason === "check-failed";

export function createDeliveryRecoveryHistory(readDetails: ReadBusinessDetails) {
  function latestRepairEvents(subject: string, head: string, repairId: string, actions: ReadonlySet<string>,
    integrationRevision?: string | null) {
    const events: IssueEvent[] = [];
    for (const value of readDetails(issueKind, subject)) {
      const event = value as IssueEvent | null;
      if (!event || !actions.has(event.action) || event.reviewFix?.from !== head || event.reviewFix?.repairId !== repairId
        || (integrationRevision !== undefined && (event.repairContinuation?.integrationRevision ?? null) !== integrationRevision)) continue;
      events.push(event);
      if (events.length === 2) break;
    }
    return events;
  }

  function integrationStartBeforeSession(subject: string, head: string, repairId: string, revision: string | null) {
    const [last, previous] = latestRepairEvents(subject, head, repairId, integrationActions, revision);
    return last?.action === "review-fix-failed" && last.reviewFix?.testCheckFailed === false
      && previous?.action === "review-fix-started" && last.session === previous.session ? { last, previous } : undefined;
  }

  return {
    hasIssueExecutionHistory(subject: string) {
      for (const value of readDetails(issueKind, subject, true)) {
        const event = value as IssueEvent | null;
        if (!event || event.session || event.codexAccount || event.branch || event.head || event.patchCheck
          || event.reviewFix || event.workerAttempt || event.recoveredAttempt || startsWork.has(event.action)
          || (event.failure && event.failure.stage !== "preflight")) return true;
      }
      return false;
    },
    legacyReviewTestFailure(subject: string, head: string, repairId: string) {
      const [last, previous] = latestRepairEvents(subject, head, repairId, repairActions);
      return last?.action === "review-fix-failed" && previous?.action === "review-fix-started" && failedChecks(last) && !failedChecks(previous);
    },
    integrationStoppedBeforeSession(subject: string, head: string, repairId: string, revision: string | null) {
      return integrationStartBeforeSession(subject, head, repairId, revision) !== undefined;
    },
    integrationCheckoutFailureSource(subject: string, head: string, repairId: string, revision: string) {
      const stopped = integrationStartBeforeSession(subject, head, repairId, revision);
      const failure = stopped?.previous.failure;
      return stopped?.last.failure?.stage === "checkout" && stopped.last.failure.reason === "unavailable"
        && failedChecks(stopped.previous) && failure?.candidateSnapshot ? failure : undefined;
    },
  };
}
