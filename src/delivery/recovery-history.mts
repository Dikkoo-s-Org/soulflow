import { gitSha1Pattern } from "../connections/git/object-id.mts";
import { sha256HexPattern } from "../integrity/sha256.mts";
import { isGitFileMode } from "../connections/git/file-mode.mts";
import { isPositiveInteger, isRecord, isText, uuidPattern } from "../audit/checkpoint-validation.mts";
import type { Claim } from "./issue/state.mts";
import type { ReadBusinessDetails } from "../audit/contracts.mts";
import { type DeliveryFailure, deliveryFailureReasons, deliveryFailureStages } from "./execution-contracts.mts";

type RepairEvent = { action: string; session: string | undefined; testCheckFailed: boolean | undefined;
  failure: { stage: string; reason: string; candidateSnapshot: unknown } | undefined };
type Snapshot = NonNullable<DeliveryFailure["candidateSnapshot"]>;

const issueKind = "github.issue";
const beforeExecution = new Set(["reserved", "queued", "dispatched", "claim-recovered", "reconcile", "failed", "waiting-device",
  "quality-check-required", "authorization-changed", "quality-source-changed", "restart"]);
const executionFields = ["session", "codexAccount", "branch", "head", "patchCheck", "reviewFix", "workerAttempt", "recoveredAttempt"];
const takeoverActions = new Set(["takeover-started", "takeover-ended"]);
const roundStarts = new Set(["review-fix-started", "review-fix-test-retry-started", "review-fix-draft-replay-started"]);
const repairActions = new Set(["review-fix-started", "review-fix-failed"]);
const integrationActions = new Set([...repairActions, "review-fix-model-ready", "review-fix-connected",
  "review-fix-checked", "review-fix-published"]);

const failedChecks = (event: RepairEvent | undefined) => event?.failure?.stage === "tests" && event.failure.reason === "check-failed";
const matches = (value: unknown, pattern: RegExp): value is string => isText(value) && pattern.test(value);

function validCandidateFile(value: unknown): value is Snapshot["files"][number] {
  return isRecord(value) && isText(value.path) && value.path.trim().length > 0 && matches(value.before, sha256HexPattern)
    && matches(value.after, sha256HexPattern) && value.before !== value.after && isGitFileMode(value.mode);
}

function readCandidateSnapshot(value: unknown, head: string): Snapshot | undefined {
  if (!isRecord(value) || value.version !== 1 || !isText(value.artifact) || !/^issue-\d+-[A-Za-z0-9]+$/.test(value.artifact)
    || !matches(value.head, gitSha1Pattern) || value.head !== head || !matches(value.sha256, sha256HexPattern) || !matches(value.digest, sha256HexPattern)
    || !Array.isArray(value.files) || value.files.length === 0 || !value.files.every(validCandidateFile)) return;
  return { version: 1, artifact: value.artifact, head: value.head, sha256: value.sha256, files: value.files, digest: value.digest };
}

function readRepairEvent(value: Record<string, unknown>, action: string, reviewFix: Record<string, unknown>): RepairEvent | undefined {
  const { session, failure } = value;
  const { testCheckFailed } = reviewFix;
  if ((session !== undefined && !isText(session)) || (testCheckFailed !== undefined && typeof testCheckFailed !== "boolean")) return;
  if (failure === undefined) return { action, session, testCheckFailed, failure };
  if (!isRecord(failure)) return;
  const stage = deliveryFailureStages.find(value => value === failure.stage);
  const reason = deliveryFailureReasons.find(value => value === failure.reason);
  if (!stage || !reason) return;
  return { action, session, testCheckFailed, failure: { stage, reason, candidateSnapshot: failure.candidateSnapshot } };
}

export function createDeliveryRecoveryHistory(readDetails: ReadBusinessDetails) {
  function latestRepairEvents(subject: string, head: string, repairId: string, actions: ReadonlySet<string>,
    integrationRevision?: string | null) {
    const events: RepairEvent[] = [];
    for (const value of readDetails(issueKind, subject)) {
      // 无法辨认的新回执可能覆盖旧状态，不能跳过后再用旧回执恢复执行。
      if (!isRecord(value) || !isText(value.action) || !value.action.trim()) return [];
      if (!actions.has(value.action)) continue;
      const { reviewFix, repairContinuation } = value;
      if (!isRecord(reviewFix) || !matches(reviewFix.from, gitSha1Pattern) || !matches(reviewFix.repairId, sha256HexPattern)) return [];
      if (reviewFix.from !== head || reviewFix.repairId !== repairId) continue;
      if (integrationRevision !== undefined) {
        if (repairContinuation !== undefined && !isRecord(repairContinuation)) return [];
        const revision = repairContinuation?.integrationRevision ?? null;
        if (revision !== null && !matches(revision, gitSha1Pattern)) return [];
        if (revision !== integrationRevision) continue;
      }
      const event = readRepairEvent(value, value.action, reviewFix);
      if (!event) return [];
      events.push(event);
      if (events.length === 2) break;
    }
    return events;
  }

  function integrationStartBeforeSession(subject: string, head: string, repairId: string, revision: string | null) {
    const [last, previous] = latestRepairEvents(subject, head, repairId, integrationActions, revision);
    return last?.action === "review-fix-failed" && last.testCheckFailed === false
      && previous?.action === "review-fix-started" && last.session === previous.session ? { last, previous } : undefined;
  }

  return {
    issueRecoveryEvents(subject: string, claim: Pick<Claim, "claimedBy" | "account" | "requestId" | "reviewFix" | "approval">) {
      const rounds = new Set<string>();
      const events: {
        action: string; roundId?: string; legacy?: true; pull?: number; head?: string;
        failure?: Pick<DeliveryFailure, "stage" | "reason">;
      }[] = [];
      let legacyRoundsUnknown = !!claim.reviewFix && !claim.reviewFix.roundId;
      for (const value of readDetails(issueKind, subject, true)) {
        if (!isRecord(value) || !isText(value.action) || !/^[a-z][a-z0-9-]{0,63}$/.test(value.action)
          || value.actor !== claim.claimedBy || !isText(value.githubAccount)
          || value.githubAccount.toLowerCase() !== claim.account.toLowerCase()
          || (value.requestId !== undefined && value.requestId !== claim.requestId)
          || (value.flowId !== undefined && value.flowId !== claim.approval?.flowId)
          || (value.planId !== undefined && value.planId !== claim.approval?.planId)
          || (value.version !== undefined && value.version !== claim.approval?.version)
          || (value.issueRevision !== undefined && value.issueRevision !== claim.approval?.issueRevision)) continue;
        const { action } = value;
        const legacy = value.requestId === undefined;
        const roundId = !legacy && matches(value.roundId, uuidPattern) ? value.roundId.toLowerCase() : undefined;
        if (roundStarts.has(action)) {
          if (roundId) rounds.add(roundId);
          else legacyRoundsUnknown = true;
        }
        // 启动、连接等事件携带的旧失败快照不能再计作一次失败。
        // 恢复逻辑仍要用到上一轮快照。没有本轮诊断时，不把旧原因记到新轮次。
        const inherited = action === "review-fix-failed" && isRecord(value.reviewFix)
          && (value.reviewFix.failureKnown === false || (value.reviewFix.testCheckFailed === false
            && isRecord(value.failure) && value.failure.stage === "tests" && value.failure.reason === "check-failed"));
        const failure = !inherited && (action === "failed" || action.endsWith("-failed")) && isRecord(value.failure)
          ? value.failure : undefined;
        const stage = deliveryFailureStages.find(candidate => candidate === failure?.stage);
        const reason = deliveryFailureReasons.find(candidate => candidate === failure?.reason);
        events.push({ action, ...(legacy ? { legacy: true } : {}), ...(roundId ? { roundId } : {}),
          ...(stage && reason ? { failure: { stage, reason } } : {}),
          ...(isPositiveInteger(value.pull) ? { pull: value.pull } : {}),
          ...(matches(value.head, gitSha1Pattern) ? { head: value.head } : {}) });
      }
      if (claim.reviewFix?.roundId && !rounds.has(claim.reviewFix.roundId)) legacyRoundsUnknown = true;
      return { events: events.reverse(), reviewFixCount: rounds.size, legacyRoundsUnknown };
    },
    hasIssueExecutionHistory(subject: string) {
      for (const event of readDetails(issueKind, subject, true)) {
        if (isRecord(event) && isText(event.action) && takeoverActions.has(event.action)) continue;
        if (!isRecord(event) || !isText(event.action) || !beforeExecution.has(event.action)
          || executionFields.some(field => event[field] !== undefined)
          || (event.failure !== undefined && (!isRecord(event.failure)
            || event.failure.stage !== "preflight" || event.failure.reason !== "unavailable"))) return true;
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
    integrationCheckoutFailureSource(subject: string, head: string, repairId: string, revision: string): DeliveryFailure | undefined {
      const stopped = integrationStartBeforeSession(subject, head, repairId, revision);
      if (stopped?.last.failure?.stage !== "checkout" || stopped.last.failure.reason !== "unavailable"
        || !failedChecks(stopped.previous)) return;
      const candidateSnapshot = readCandidateSnapshot(stopped.previous.failure?.candidateSnapshot, head);
      if (candidateSnapshot) return { stage: "tests", reason: "check-failed", candidateSnapshot };
    },
  };
}
