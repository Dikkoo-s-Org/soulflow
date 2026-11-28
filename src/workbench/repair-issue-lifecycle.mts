import { isDeepStrictEqual } from "node:util";
import { scrubAuditText } from "../audit/activity-store.mts";
import type { IssuePull, IssueTracker } from "../connections/issue-tracker.mts";
import type { DeliveryReviewReceipt } from "../planning/delivery-review.mts";
import type { ReviewRepair } from "./delivery-review-repair.mts";
import type { Claim } from "./issue-dispatch.mts";
import { PublishedRepairChanged, readPublishedRepair, type createPlannedIssuePublication, type PlannedIssueBatch } from "./planned-issue-publication.mts";

export type RepairRound = {
  id: string; head: string; decision: "approved" | "declined"; at: number;
  issue?: number; completedHead?: string;
  publication?: { batch: PlannedIssueBatch; root: string; pull: number; files: string[]; commentPrepared?: true };
};

export type RepairAcceptanceTarget = { pull: number; head: string; mergeCommit: string; packetId: string };
export type RepairAcceptance = RepairAcceptanceTarget & { actor: string; at: number; closedIssues: number[] };

export function canManageRepairIssues(claim: Claim, tracker: IssueTracker) {
  // 已有续修会按原有授权和发布回执收尾。
  return !!tracker.repairIssues && !claim.reviewRepairs?.some(row => row.decision === "approved" && !row.publication);
}

export function reusableRepair(claim: Claim, repair: ReviewRepair) {
  const rounds = claim.reviewRepairs ?? [];
  const prior = [...rounds].reverse().find(row => row.completedHead && row.issue && row.publication?.pull === repair.fix.pull
    && repair.fix.files.every(path => row.publication?.files.includes(path)));
  return rounds.find(row => row.id === prior?.publication?.root && row.issue && row.publication);
}

export function managedRepairRound(repair: ReviewRepair, existing?: RepairRound): NonNullable<RepairRound["publication"]> {
  const finding = repair.fix.instructions.split("\n")[0]?.replace(/^(实现与测试质量|AC-\d+) · /, "") ?? "";
  const title = `PR #${repair.fix.pull} · ${scrubAuditText(finding).replace(/[\r\n\0]/g, " ").trim().slice(0, 72)}`;
  const batch = existing ? repair.batch : { ...repair.batch, drafts: repair.batch.drafts.map(draft => ({ ...draft, title })) };
  return { batch, root: existing?.id ?? repair.id, pull: repair.fix.pull, files: [...new Set([...repair.fix.files, ...(repair.fix.testFiles ?? [])])] };
}

async function confirmManagedRepair(round: RepairRound, root: RepairRound, tracker: IssueTracker, account: string) {
  if (!round.publication || !root.publication || !root.issue || round.publication.root !== root.id) {
    throw new PublishedRepairChanged("修复单绑定无效。");
  }
  await readPublishedRepair(root.publication.batch, tracker, root.issue);
  if (round.id === root.id) return;
  const adapter = tracker.repairIssues;
  if (!adapter) throw Error("当前连接无法核对修复记录。");
  const { marker, comment } = repairRoundComment(round);
  const found = await adapter.commentsWithMarker(root.issue, marker, account);
  if (found.length !== 1 || found[0] !== comment) throw new PublishedRepairChanged("本轮修复单评论回执与授权不一致。");
}

export async function readLinkedRepair(claim: Claim, repair: ReviewRepair, tracker: IssueTracker, number: number) {
  const rounds = claim.reviewRepairs ?? [];
  const round = rounds.find(row => row.id === repair.id && row.decision === "approved");
  const publication = round?.publication;
  if (!publication) {
    await readPublishedRepair(repair.batch, tracker, number);
    return;
  }
  const root = rounds.find(row => row.id === publication.root && row.decision === "approved");
  if (round.issue !== number || round.head !== repair.fix.head || publication.pull !== repair.fix.pull || root?.issue !== number
    || root.publication?.pull !== publication.pull) throw new PublishedRepairChanged("原修复单绑定已变化。");
  await confirmManagedRepair(round, root, tracker, claim.account);
}

export function repairRoundComment(round: RepairRound) {
  const marker = `<!-- souflow-repair-round:${round.id} -->`;
  const body = round.publication?.batch.drafts[0]?.body ?? "";
  return { marker, comment: [`续修已授权 · ${new Date(round.at).toISOString()}`, "",
    ...scrubAuditText(body).split("\n").map(line => line ? `> ${line}` : ">"), "", marker].join("\n") };
}

export async function linkRepairRound(repair: ReviewRepair, tracker: IssueTracker, signal: AbortSignal, current: () => Claim,
  save: (claim: Claim, event: string) => void, publish?: ReturnType<typeof createPlannedIssuePublication>) {
  const claim = current();
  const round = claim.reviewRepairs?.find(row => row.id === repair.id && row.decision === "approved");
  const publication = round?.publication;
  let number: number;
  if (round && publication && publication.root !== round.id) {
    const root = claim.reviewRepairs?.find(row => row.id === publication.root && row.decision === "approved");
    const adapter = tracker.repairIssues;
    if (!root?.issue || !root.publication || !adapter) throw Error("无法回读原修复单。");
    if (!publication.commentPrepared) {
      await readPublishedRepair(root.publication.batch, tracker, root.issue);
      signal.throwIfAborted();
      const latest = current();
      const reviewRepairs = (latest.reviewRepairs ?? []).map(row => row.id === round.id
        ? { ...row, publication: { ...publication, commentPrepared: true as const } } : row);
      save({ ...latest, reviewRepairs }, "review-repair-comment-prepared");
      await adapter.comment(root.issue, repairRoundComment(round).comment, claim.account);
    }
    await confirmManagedRepair(round, root, tracker, claim.account);
    number = root.issue;
  } else {
    const issued = await publish?.(publication?.batch ?? repair.batch, tracker, signal, claim.account);
    const issue = issued?.get("REPAIR");
    if (issue?.state !== "OPEN") throw Error("关联修复 Issue 未确认或已关闭。");
    number = issue.number;
  }
  const latest = current();
  const reviewRepairs = (latest.reviewRepairs ?? []).map(item => item.id === repair.id ? { ...item, issue: number } : item);
  save({ ...latest, reviewRepairs }, "review-repair-linked");
}

export function repairAcceptanceTarget(claim: Claim, review?: DeliveryReviewReceipt): RepairAcceptanceTarget | undefined {
  const pull = claim.pull;
  if (pull?.state !== "MERGED" || pull.ci !== "SUCCESS" || !pull.head || !pull.mergeCommit || claim.target?.head !== pull.head
    || review?.status !== "pass" || review.implementation?.status !== "pass" || !review.requirements?.criteria.length
    || review.requirements.criteria.some(item => item.status !== "pass") || review.key.head !== pull.head || review.key.pull !== pull.number
    || !claim.reviewRepairs?.some(row => row.issue && row.completedHead && row.publication?.pull === pull.number)) return;
  return { pull: pull.number, head: pull.head, mergeCommit: pull.mergeCommit, packetId: review.packetId };
}

export function sameAcceptedPull(accepted: RepairAcceptanceTarget, pull: IssuePull) {
  return pull.number === accepted.pull && pull.state === "MERGED" && pull.ci === "SUCCESS"
    && pull.head === accepted.head && pull.mergeCommit === accepted.mergeCommit;
}

export async function acceptRepairDelivery(actor: string, input: unknown, current: () => Claim | undefined,
  expected: (claim: Claim) => RepairAcceptanceTarget | undefined, verify: (claim: Claim, target: RepairAcceptanceTarget) => Promise<boolean>,
  save: (claim: Claim, event: string) => void) {
  let claim = current();
  if (!claim) return 404;
  const requested = expected(claim);
  if (!requested || !isDeepStrictEqual(requested, input)) return 409;
  try {
    if (!await verify(claim, requested)) return 409;
    claim = current();
    const target = claim && expected(claim);
    if (!claim || !target || !isDeepStrictEqual(target, input)) return 409;
    if (claim.repairAcceptance && claim.pull && sameAcceptedPull(claim.repairAcceptance, claim.pull)) return 200;
    save({ ...claim, repairAcceptance: { ...target, actor, at: Date.now(), closedIssues: [] } }, "repair-acceptance-confirmed");
  } catch { return 503; }
  return 200;
}

export async function closeAcceptedRepairIssues(claim: Claim, pull: IssuePull, tracker: IssueTracker, signal: AbortSignal,
  markClosed: (number: number) => void) {
  const acceptance = claim.repairAcceptance;
  const adapter = tracker.repairIssues;
  if (!acceptance || !adapter || !sameAcceptedPull(acceptance, pull)) return;
  const approvals = (claim.reviewRepairs ?? []).filter(row => row.decision === "approved" && row.publication?.pull === pull.number);
  const roots = approvals.filter(row => row.issue && row.publication?.root === row.id && !acceptance.closedIssues.includes(row.issue));
  if (!roots.length || (await tracker.account()).toLowerCase() !== claim.account.toLowerCase()) return;
  for (const root of roots) {
    if (!root.issue || !root.publication) continue;
    const rounds = approvals.filter(row => row.publication?.root === root.id);
    if (rounds.some(row => row.issue !== root.issue || !row.completedHead)) continue;
    const commits = new Set(rounds.flatMap(row => row.completedHead ? [row.completedHead] : []));
    let included = true;
    for (const commit of commits) {
      if (commit !== acceptance.head && !await adapter.containsCommit(acceptance.head, commit)) {
        included = false;
        break;
      }
    }
    if (!included) continue;
    signal.throwIfAborted();
    const issue = await readPublishedRepair(root.publication.batch, tracker, root.issue, true);
    if (issue.state === "OPEN") {
      signal.throwIfAborted();
      await adapter.close(root.issue, claim.account);
    }
    const closed = await readPublishedRepair(root.publication.batch, tracker, root.issue, true);
    if (closed.state === "CLOSED") markClosed(root.issue);
  }
}
