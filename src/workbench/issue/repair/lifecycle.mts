import { isDeepStrictEqual } from "node:util";
import { credentialField, scrubAuditText } from "../../../audit/redaction.mts";
import type { IssuePull, IssueTracker } from "../../../connections/issue-tracker.mts";
import type { DeliveryReviewReceipt } from "../../../planning/delivery-review.mts";
import type { ReviewRepair } from "./proposal.mts";
import type { Claim, RepairAcceptanceTarget, RepairRound } from "../../../delivery/issue/state.mts";
import { PublishedRepairChanged, readPublishedRepair, type createPlannedIssuePublication } from "../publication.mts";

export type { RepairAcceptance, RepairAcceptanceTarget, RepairRound } from "../../../delivery/issue/state.mts";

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

function repairTitle(repair: ReviewRepair) {
  // 复核回执按行列出独立问题，维护者的补充说明则可能在句子中间换行。
  const { instructions, testFiles } = repair.fix;
  const summary = testFiles?.length ? instructions : instructions.split("\n", 1)[0] ?? "";
  const finding = summary.replace(/^(实现与测试质量|AC-\d+) · /, "").trim();
  const title = `fix(review): 修复${finding.replace(/^修复/, "")}`;
  // 不截断问题，也不把脱敏占位或无法核实安全的描述放入列表标题。
  if (title.length <= 100 && /\p{Script=Han}/u.test(finding.replace(/^修复/, ""))
    && !credentialField(finding) && !/\b(?:token|pin|bearer|basic|gh-\d+|[a-f0-9]{40,})\b/i.test(finding)
    && /^[\p{Script=Han}\p{N}A-Za-z ，、。；：！？（）-]+$/u.test(finding)
    && scrubAuditText(finding) === finding) return title;
  return `fix(review): 修复 PR #${repair.fix.pull} 的复核阻塞`;
}

function repairBatch(repair: ReviewRepair, title?: string) {
  // 缺少标题的是旧授权，必须继续按原正文和标题核对远端。
  return title === undefined ? repair.batch
    : { ...repair.batch, drafts: repair.batch.drafts.map(draft => ({ ...draft, title })) };
}

export function repairPublication(repair: ReviewRepair, managed: boolean, existing?: RepairRound) {
  return managed ? { publication: managedRepairRound(repair, existing) } : { title: repairTitle(repair) };
}

export function managedRepairRound(repair: ReviewRepair, existing?: RepairRound): NonNullable<RepairRound["publication"]> {
  const batch = existing ? repair.batch : repairBatch(repair, repairTitle(repair));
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
    await readPublishedRepair(repairBatch(repair, round?.title), tracker, number);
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
    const issued = await publish?.(publication?.batch ?? repairBatch(repair, round?.title), tracker, signal, claim.account);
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
