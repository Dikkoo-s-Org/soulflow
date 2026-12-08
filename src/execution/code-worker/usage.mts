import { readTokenCounts, type CodexTokenUsage } from "../codex/usage.mts";

export type WorkerTokenTurn = {
  stage: "development" | "patch-retry";
  usage?: CodexTokenUsage;
};

export function readWorkerTokenTurns(value: unknown): WorkerTokenTurn[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return;
  const turns: WorkerTokenTurn[] = [];
  for (const [index, item] of value.entries()) {
    const stage = index === 0 ? "development" : "patch-retry";
    if (!item || typeof item !== "object" || item.stage !== stage) return;
    const usage = readTokenCounts(item.usage);
    if (item.usage !== undefined && !usage) return;
    turns.push({ stage, ...(usage ? { usage } : {}) });
  }
  return turns;
}
