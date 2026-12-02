import { createHash } from "node:crypto";
import type { IssueTracker } from "../connections/issue-tracker.mts";
import type { createConversationFlows } from "../planning/conversation-flow.mts";

export function configuredIssueNumbers(value: string | undefined): ReadonlySet<number> {
  if (!value?.trim()) return new Set();
  const entries = value.split(",").map(item => item.trim());
  const numbers = entries.map(Number);
  if (entries.some(item => !/^[1-9]\d*$/.test(item)) || numbers.some(number => number > 2147483647)) {
    throw Error("SOULFLOW_GITHUB_AUTO_PLAN_ISSUES 须使用英文逗号分隔的有效 Issue 编号。");
  }
  return new Set(numbers);
}

export function planDiscoveredIssues(tracker: Pick<IssueTracker, "repo" | "candidates">, actor: string, enabled: ReadonlySet<number>,
  flows: Pick<ReturnType<typeof createConversationFlows>, "admit" | "list">) {
  const canonicalRepo = tracker.repo.toLowerCase();
  const admitted = new Set(flows.list().flatMap(flow =>
    flow.discoveredIssue?.repo === canonicalRepo ? [flow.discoveredIssue.number] : []));
  return async (isClaimed: (number: number) => boolean, signal: AbortSignal) => {
    const remaining = new Set([...enabled].filter(number => !admitted.has(number) && !isClaimed(number)));
    if (!remaining.size || signal.aborted) return;
    // 列表只展示最早的一批候选，自动入队按已配置编号单独查询。
    const candidates = await tracker.candidates(undefined, remaining);
    for (const { number, state, assignees } of candidates) {
      if (signal.aborted) return;
      if (!remaining.has(number) || admitted.has(number) || isClaimed(number) || state !== "OPEN" || assignees.length) continue;
      const key = createHash("sha256").update(`github-auto-plan:${canonicalRepo}#${number}`).digest("hex");
      const requestId = [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20, 32)].join("-");
      const prompt = `规划 GitHub 工单 #${number}\n依据 ${canonicalRepo} 的原工单与当前主干，核对剩余验收条件，并为这张现有工单准备下一步。保留真实环境和人工验收要求。`;
      if (flows.admit(prompt, actor, requestId, { repo: canonicalRepo, number }).status === 202) admitted.add(number);
    }
  };
}
