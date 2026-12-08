export type CodexTokenUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readTokenCounts(value: unknown): CodexTokenUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens } = value as Record<string, unknown>;
  if (!isTokenCount(inputTokens) || !isTokenCount(cachedInputTokens) || !isTokenCount(outputTokens)
    || !isTokenCount(reasoningOutputTokens) || !isTokenCount(totalTokens)) return;
  if (cachedInputTokens > inputTokens || reasoningOutputTokens > outputTokens
    || inputTokens + outputTokens !== totalTokens) return;
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

export const issueUsageStages = ["planning", "selection", "drafting", "source-review", "batch-review", "handoff-review",
  "verification", "development", "patch-retry", "review-fix", "implementation-review", "requirements-review"] as const;

export type IssueUsageStage = typeof issueUsageStages[number];
export type IssueUsageTarget = { stage: IssueUsageStage } & (
  { flowId: string; issue?: number; draftKey?: string } | { flowId?: string; issue: number }
);
