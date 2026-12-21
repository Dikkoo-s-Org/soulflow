import { isDeepStrictEqual } from "node:util";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { projectExperienceDraft, type DeliveryReviewReceipt } from "../../planning/delivery-review.mts";

type Goal = {
  repo: string; flowId: string; batchId: string; planId: string; planVersion: number;
  requirementsId: string; requirementsVersion: number;
};
type Revision = { issue: number; pull: number; head: string; merge: string; packetId: string };
type Entry = {
  row: { number: number; criteria?: readonly string[] | undefined;
    pull?: { number: number; state: string; head: string; ci?: string | undefined; merge?: string | undefined } };
  review?: DeliveryReviewReceipt | undefined;
};

// 仅由宿主接入独立验收器的当前有效回执。模型输出、用户答复和本机派发验收都不是 GitHub 整批证据。
export type ReadGoalAcceptance = (repo: string, batchId: string) => {
  id: string; goal: Goal; revisions: Revision[];
  checks: { criterion: string; passed: boolean; evidence: string }[];
} | undefined;

export function acceptedGoal(read: ReadGoalAcceptance | undefined, goal: Goal, criteria: string[], entries: Entry[]) {
  if (!read || !entries.length || !criteria.length || new Set(entries.map(({ row }) => row.number)).size !== entries.length) return;
  const revisions: Revision[] = [];
  for (const { row, review } of entries) {
    const pull = row.pull;
    if (pull?.state !== "MERGED" || pull.ci !== "SUCCESS" || !pull.merge || !gitSha1Pattern.test(pull.merge)
      || !gitSha1Pattern.test(pull.head) || !row.criteria?.length || review?.key.verification
      || review?.key.plan.id !== goal.planId || review.key.plan.version !== goal.planVersion
      || row.criteria.some(id => !criteria.includes(id))) return;
    const target = { repo: goal.repo, issue: row.number, pull: pull.number, head: pull.head };
    const checked = projectExperienceDraft(target, review);
    if (!checked || !isDeepStrictEqual(checked.criteria.map(item => item.criterion).sort(), [...row.criteria].sort())) return;
    revisions.push({ issue: row.number, pull: pull.number, head: pull.head, merge: pull.merge, packetId: checked.packetId });
  }
  try {
    const receipt = read(goal.repo, goal.batchId);
    if (!receipt?.id.trim() || !isDeepStrictEqual(receipt.goal, goal) || !isDeepStrictEqual(receipt.revisions, revisions)
      || !isDeepStrictEqual(receipt.checks.map(item => item.criterion).sort(), [...criteria].sort())
      || !receipt.checks.every(item => item.passed === true && item.evidence.trim())) return;
    return receipt.id;
  } catch {
    // 独立验收器不可用不影响其他工单可见性。
    return;
  }
}
