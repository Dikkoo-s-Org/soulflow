import { createHash } from "node:crypto";
import type { IssueSummary, IssueTracker } from "../../connections/issue-tracker.mts";
import type { createConversationFlows } from "../../planning/conversation/flow.mts";

export type CandidatePlanningScope = "all" | ReadonlySet<number>;
export type ClaimedIssueNumbers = Pick<ReadonlyMap<number, unknown>, "has" | "keys">;

type RepositoryCandidateConnection = {
  readonly tracker: Pick<IssueTracker, "repo" | "candidates">;
  readonly claims: ClaimedIssueNumbers;
};

type RepositoryCandidateResult =
  | { repo: string; ok: true; candidates: IssueSummary[] }
  | { repo: string; ok: false; error: "timeout" | "read_failed" };

export function readCandidatesByRepository(connections: readonly RepositoryCandidateConnection[],
  timeoutMs: number): Promise<RepositoryCandidateResult[]> {
  return Promise.all(connections.map(async ({ tracker, claims }): Promise<RepositoryCandidateResult> => {
    const repo = tracker.repo.toLowerCase();
    const excluded = new Set(claims.keys());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<RepositoryCandidateResult>(resolve => {
      timer = setTimeout(() => resolve({ repo, ok: false, error: "timeout" }), timeoutMs);
    });
    // 通过 Promise 接住同步抛错；超时后，竞速仍会处理查询的迟到拒绝。
    const read = Promise.resolve().then(async (): Promise<RepositoryCandidateResult> => ({
      repo, ok: true, candidates: await tracker.candidates(excluded),
    }));
    try {
      return await Promise.race([read, timeout]);
    } catch {
      return { repo, ok: false, error: "read_failed" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }));
}

export function readCandidatePlanningScope(value: string | undefined): CandidatePlanningScope | undefined {
  const setting = value?.trim();
  if (!setting) return;
  if (setting === "all") return setting;
  const entries = setting.split(",").map(item => item.trim());
  const numbers = entries.map(Number);
  if (entries.some(item => !/^[1-9]\d*$/.test(item)) || numbers.some(number => number > 2147483647)) {
    throw Error("SOULFLOW_GITHUB_AUTO_PLAN_ISSUES 须使用 all 或英文逗号分隔的有效 Issue 编号。");
  }
  return new Set(numbers);
}

export function planDiscoveredIssues(tracker: Pick<IssueTracker, "repo" | "candidates">, actor: string, scope: CandidatePlanningScope,
  flows: Pick<ReturnType<typeof createConversationFlows>, "admit" | "list">) {
  const canonicalRepo = tracker.repo.toLowerCase();
  const admitted = new Set(flows.list().flatMap(flow =>
    flow.discoveredIssue?.repo === canonicalRepo ? [flow.discoveredIssue.number] : []));
  return async (claims: ClaimedIssueNumbers, signal: AbortSignal) => {
    const excluded = new Set([...claims.keys(), ...admitted]);
    const remaining = scope === "all" ? undefined : new Set([...scope].filter(number => !excluded.has(number)));
    if (remaining?.size === 0 || signal.aborted) return;
    // 自动入队另查未处理工单，避免被展示列表的上限截断。
    const candidates = await tracker.candidates(excluded, remaining);
    for (const { number, state, assignees } of candidates) {
      if (signal.aborted) return;
      if ((remaining && !remaining.has(number)) || admitted.has(number) || claims.has(number) || state !== "OPEN" || assignees.length) continue;
      const key = createHash("sha256").update(`github-auto-plan:${canonicalRepo}#${number}`).digest("hex");
      const requestId = [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20, 32)].join("-");
      const prompt = `规划 GitHub 工单 #${number}\n依据 ${canonicalRepo} 的原工单与当前主干，核对剩余验收条件，并为这张现有工单准备下一步。保留真实环境和人工验收要求。`;
      if (flows.admit(prompt, actor, requestId, { repo: canonicalRepo, number }).status === 202) admitted.add(number);
    }
  };
}
