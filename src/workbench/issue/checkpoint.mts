import { isListOf, isPositiveInteger, isRecord, isText, uuidPattern } from "../../audit/checkpoint-validation.mts";
import type { CheckpointRow } from "../../audit/contracts.mts";
import { isStoredTakeover } from "../../delivery/issue/repair.mts";
import { issuePhases } from "../../delivery/issue/state.mts";
import { workerCommit, workerDigest } from "../../execution/code-worker/protocol.mts";

export function storedRecheckField(value: unknown, { id }: CheckpointRow): string | undefined {
  if (!isRecord(value) || value.id !== id || !workerDigest.test(id) || !isRecord(value.permit)
    || !isText(value.authorization) || !workerDigest.test(value.authorization)
    || !isText(value.mergeBase) || !workerCommit.test(value.mergeBase)) return "recheck";
  if (value.state === "started" || value.state === "failed") return;
  if (value.state !== "complete" || !isText(value.tree) || !workerCommit.test(value.tree)
    || !isText(value.digest) || !workerDigest.test(value.digest) || !isRecord(value.validation)) return "recheck.result";
  const { commands, passed, testFiles, skipped } = value.validation;
  if (!isListOf(commands, command => isRecord(command) && isText(command.step) && command.exitCode === 0)
    || !isListOf(testFiles, isText)
    || !isListOf(passed, row => isRecord(row) && isText(row.path) && isText(row.name))
    || !isListOf(skipped, row => isRecord(row) && isText(row.name) && isText(row.reason))) return "recheck.validation";
}

function isStoredPull(value: unknown) {
  return isRecord(value) && isPositiveInteger(value.number) && isText(value.state) && isText(value.url);
}

function isStoredSourceHandoff(value: unknown) {
  if (!isRecord(value) || !isRecord(value.finding) || !isRecord(value.proof)) return false;
  const proof = value.proof;
  // 恢复发布会直接读取 proof 与上游列表；只检查结构，不替代源码复核和授权核对。
  return isText(proof.original) && isText(proof.execution) && isListOf(proof.changedPaths, isText)
    && isListOf(proof.blobs, blob => isRecord(blob) && isText(blob.path) && isText(blob.mode) && isText(blob.sha))
    && isListOf(proof.producers, producer => isRecord(producer) && isPositiveInteger(producer.issue)
      && isPositiveInteger(producer.pull) && isText(producer.head) && isText(producer.merge) && isText(producer.baseName)
      && isListOf(producer.files, isText) && isListOf(producer.sources, isText));
}

function isStoredRepairContinuation(value: unknown) {
  // 续修调度会同步读取 rounds.length/some，损坏记录须在任何恢复写入前拒绝。
  return isRecord(value) && isText(value.repairId) && isText(value.head)
    && isListOf(value.rounds, round => isRecord(round) && isText(round.failure)
      && isListOf(round.diagnostics, isText) && isText(round.candidate));
}

export function storedClaimField(value: unknown, { id }: CheckpointRow): string | undefined {
  if (!isRecord(value)) return "claim";
  if (!isPositiveInteger(value.number) || String(value.number) !== id) return "number";
  for (const field of ["requestId", "claimedBy", "account", "title", "url", "state"] as const) {
    if (!isText(value[field])) return field;
  }
  if (!isText(value.phase) || !Object.hasOwn(issuePhases, value.phase)) return "phase";
  if (typeof value.syncedAt !== "number" || !Number.isFinite(value.syncedAt)) return "syncedAt";
  if (!isListOf(value.assignees, isText)) return "assignees";
  if (!isListOf(value.pulls, isStoredPull)) return "pulls";
  if (value.pull !== undefined && !isStoredPull(value.pull)) return "pull";
  const target = value.target;
  if (target !== undefined) {
    if (!isRecord(target)) return "target";
    if (!isText(target.branch)) return "target.branch";
    if (!isText(target.head)) return "target.head";
    if (target.base !== undefined && !isText(target.base)) return "target.base";
  }
  const approval = value.approval;
  if (approval !== undefined && (!isRecord(approval) || !isText(approval.flowId) || !approval.flowId
    || !isText(approval.planId) || !approval.planId || !isPositiveInteger(approval.version) || !isText(approval.issueRevision))) return "approval";
  const delivery = value.delivery;
  if (delivery !== undefined && (!isRecord(delivery) || !isText(delivery.instructions) || !isListOf(delivery.files, isText)
    || !isListOf(delivery.dependsOn, isPositiveInteger) || (delivery.sourcePaths !== undefined && !isListOf(delivery.sourcePaths, isText))
    || (delivery.createFiles !== undefined && !isListOf(delivery.createFiles, isText))
    || (delivery.sourceFrom !== undefined && !isListOf(delivery.sourceFrom, source => isRecord(source)
      && isText(source.path) && isPositiveInteger(source.issue))))) return "delivery";
  for (const field of ["prePrAmendments", "reviewRepairs", "deliveryReviews", "issueCandidates"] as const) {
    if (value[field] !== undefined && !isListOf(value[field], isRecord)) return field;
  }
  if (value.sourceHandoff !== undefined && !isStoredSourceHandoff(value.sourceHandoff)) return "sourceHandoff";
  if (value.repairContinuation !== undefined && !isStoredRepairContinuation(value.repairContinuation)) return "repairContinuation";
  const decision = value.workerRepairDecision;
  if (decision !== undefined && (!isRecord(decision) || !isText(decision.binding) || !workerDigest.test(decision.binding)
    || !isText(decision.attemptId) || !uuidPattern.test(decision.attemptId) || decision.actor !== value.claimedBy
    || !isPositiveInteger(decision.at) || !["approved", "declined"].some(item => item === decision.decision))) return "workerRepairDecision";
  const roundId = isRecord(value.reviewFix) ? value.reviewFix.roundId : undefined;
  if (roundId !== undefined && (!isText(roundId) || !uuidPattern.test(roundId))) return "reviewFix.roundId";
  if (value.takeovers !== undefined) {
    if (!Array.isArray(value.takeovers)) return "takeovers";
    const ids = new Set<string>();
    for (const row of value.takeovers) {
      if (!isStoredTakeover(row) || ids.has(row.id)) return "takeovers";
      ids.add(row.id);
    }
  }
  const release = value.handoffRelease;
  if (release !== undefined && (!isRecord(release) || !isText(release.id) || !release.id
    || typeof release.releasedAt !== "number" || !Number.isFinite(release.releasedAt)
    || !isPositiveInteger(release.planVersion) || !isText(release.executionRevision) || !workerCommit.test(release.executionRevision)
    || !isListOf(release.upstream, item => isRecord(item) && isPositiveInteger(item.issue) && isPositiveInteger(item.pull)
      && isText(item.mergeCommit) && workerCommit.test(item.mergeCommit)))) return "handoffRelease";
  const local = value.localCandidateRecovery;
  if (local !== undefined && (!isRecord(local) || !isText(local.revision) || !workerCommit.test(local.revision)
    || !isText(local.sha256) || !workerDigest.test(local.sha256))) return "localCandidateRecovery";
  return undefined;
}
