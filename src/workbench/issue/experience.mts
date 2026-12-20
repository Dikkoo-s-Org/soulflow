import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { qualitySourcePath } from "../../connections/git/sources.mts";
import type { TakeoverRecord } from "../../delivery/issue/repair.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { failureMessage } from "./view.mts";
import { approvedRepairFiles } from "./repair/proposal.mts";

type History = {
  binding?: string;
  evidence?: { head: string; pull: number; ciPassed?: boolean; reviewPassed?: boolean } | undefined;
  events: readonly { legacy?: true; failure?: Pick<NonNullable<Claim["failure"]>, "stage" | "reason"> }[];
  takeovers: readonly TakeoverRecord[];
};
type Match = { issue: number; files: string[] };

// 调用方只提供当前仓库的认领和恢复记录。每次按当前绑定重算，不写入可供模型引用的经验。
export function deliveryFacts(claims: Iterable<Claim>, history: (number: number) => History | undefined) {
  const pending = new Map<number, { account: string; files: Set<string> }>();
  const facts = [];
  for (const claim of claims) {
    const { number, pull, delivery, approval } = claim;
    if (claim.claimedBy !== "personal" || !delivery || !approval || claim.claimUncertain
      || (claim.observedIssueRevision !== undefined && claim.observedIssueRevision !== approval.issueRevision)) continue;
    const record = history(number);
    if (!record?.binding) continue;
    const account = claim.account.toLowerCase();
    const files = new Set([...approvedRepairFiles(claim), ...(delivery.createFiles ?? [])].filter(qualitySourcePath));
    if (!files.size) continue;
    if (claim.state === "OPEN" && (!pull || pull.state === "CLOSED") && claim.pulls.every(p => p.state === "CLOSED")
      && !["conflict", "uncertain", "claiming"].includes(claim.phase)) pending.set(number, { account, files });
    const evidence = record.evidence;
    if (pull?.state !== "MERGED" || !pull.mergeCommit || !gitSha1Pattern.test(pull.mergeCommit)
      || pull.ci !== "SUCCESS" || !evidence?.ciPassed || evidence.head !== pull.head || evidence.pull !== pull.number) continue;
    const failures = record.events.flatMap(({ legacy, failure }) =>
      !legacy && failure ? [failureMessage(failure)] : []);
    const takeovers = record.takeovers.flatMap(({ pull: pr, ended, kind }) =>
      pr === pull.number && ended?.head === evidence.head && Object.values(ended.verification).every(v => v === "verified")
        ? [(kind === "codex" ? "Codex" : "人工") + " · " +
          ({ completed: "完成", failed: "失败", interrupted: "中断" })[ended.outcome]] : []);
    facts.push({ account, issue: number, pull: pull.number, head: evidence.head, merge: pull.mergeCommit,
      syncedAt: claim.syncedAt, files: [...files], reviewPassed: evidence.reviewPassed === true,
      legacy: record.events.some(e => e.legacy && e.failure), failures, takeovers, matches: [] as Match[] });
  }
  facts.sort((a, b) => b.issue - a.issue);
  for (const [issue, target] of pending) {
    const ranked = facts.filter(row => row.account === target.account && row.issue !== issue)
      .map(row => ({ row, files: row.files.filter(path => target.files.has(path)) }))
      .filter(match => match.files.length).sort((a, b) => b.files.length - a.files.length);
    const seen = new Set<number>();
    for (const { row, files } of ranked) {
      if (seen.has(row.pull)) continue;
      row.matches.push({ issue, files });
      seen.add(row.pull);
      if (seen.size === 3) break;
    }
  }
  return facts.sort((a, b) => b.matches.length - a.matches.length).map(({ account: _account, ...row }) => row);
}
