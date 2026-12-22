import { randomUUID } from "node:crypto";
import type { Checkpoint } from "../../audit/contracts.mts";
import { isPositiveInteger, isRecord } from "../../audit/checkpoint-validation.mts";
import type { WorkerAttempt } from "../../execution/code-worker/attempt.mts";
import type { CodexAttempt, CodexOutcome } from "../../execution/codex/attempt.mts";
import { issueUsageStages, readTokenCounts, type CodexTokenUsage, type IssueUsageStage, type IssueUsageTarget } from "../../execution/codex/usage.mts";

type Receipt = IssueUsageTarget & {
  id: string;
  startedAt: number;
  outcome?: CodexOutcome;
  usage?: CodexTokenUsage;
};
type Recipients = { number: number; requestId: string; flowId?: string };
type DraftUsageKeys = { issue: string | undefined; published: ReadonlySet<string> };
type UsageAttempt = { id: string; stage: IssueUsageStage; origin: "host" | "device"; startedAt: number;
  status: "recorded" | "missing" | "running" | "saving"; outcome?: CodexOutcome; usage?: CodexTokenUsage };

function invalidReceipt(payload: unknown) {
  if (!isRecord(payload) || typeof payload.id !== "string" || !isPositiveInteger(payload.startedAt)
    || !issueUsageStages.some(stage => stage === payload.stage)) return "receipt";
  if ((payload.issue !== undefined && !isPositiveInteger(payload.issue)) || (payload.flowId !== undefined && typeof payload.flowId !== "string")
    || (!payload.issue && !payload.flowId)) return "target";
  if (payload.draftKey !== undefined && (!payload.flowId || typeof payload.draftKey !== "string")) return "draftKey";
  if (payload.outcome !== undefined && !["completed", "failed", "interrupted", "needs-reconciliation"].some(value => value === payload.outcome)) return "outcome";
  if (payload.usage !== undefined && !readTokenCounts(payload.usage)) return "usage";
}

function deviceAttempts(attempts: readonly WorkerAttempt[]): UsageAttempt[] {
  return attempts.flatMap<UsageAttempt>(entry => {
    const turns = entry.receipt?.tokenTurns;
    const base = { origin: "device" as const, startedAt: entry.assignedAt };
    if (turns) return turns.map(({ stage, usage }, index) => ({ ...base, id: `${entry.id}:${index + 1}`, stage,
      status: usage ? "recorded" as const : "missing" as const, ...(usage ? { usage } : {}) }));
    if (!entry.receipt?.thread && entry.state !== "tested" && entry.receipt?.failureStage !== "codex") return [];
    return [{ ...base, id: entry.id, stage: "development" as const,
      status: entry.state === "started" ? "running" as const : "missing" as const }];
  });
}

const preparationStages = new Set<IssueUsageStage>(["planning", "selection", "drafting", "source-review", "batch-review"]);

function aggregate(attempts: readonly UsageAttempt[]) {
  const totals: CodexTokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
  let recorded = 0, missing = 0, running = 0, saving = 0;
  for (const attempt of attempts) {
    if (attempt.status === "missing") missing++;
    if (attempt.status === "running") running++;
    if (attempt.status === "saving") saving++;
    if (!attempt.usage) continue;
    recorded++;
    for (const field of Object.keys(totals) as (keyof CodexTokenUsage)[]) totals[field] += attempt.usage[field];
  }
  return { totals, recorded, missing, running, saving };
}

function summarize(attempts: UsageAttempt[]) {
  return { ...aggregate(attempts), attempts: attempts.sort((a, b) => a.startedAt - b.startedAt) };
}

function sharedReceipt(receipt: Receipt, published?: ReadonlySet<string>) {
  return !("draftKey" in receipt && receipt.draftKey && published?.has(receipt.draftKey));
}

export function createIssueUsage(store: Checkpoint<Receipt>, remoteAttempts: (issue: number) => readonly WorkerAttempt[],
  draftUsageKeys?: (flowId: string, requestId?: string, issue?: number) => DraftUsageKeys | undefined) {
  const receipts = store.load(invalidReceipt);
  const index = new Map<number | string, Receipt[]>();
  const running = new Set<string>();
  const pending = new Map<Receipt, Receipt>();
  let retry: NodeJS.Timeout | undefined;
  function flush() {
    for (const [receipt, terminal] of pending) {
      if (!store.save(receipt.id, terminal)) continue;
      Object.assign(receipt, terminal);
      pending.delete(receipt);
    }
  }
  function retryWrites() {
    if (retry || !pending.size) return;
    retry = setTimeout(() => {
      retry = undefined;
      flush();
      retryWrites();
    }, 1000);
    retry.unref();
  }
  function add(receipt: Receipt) {
    const key = receipt.issue ?? receipt.flowId;
    if (key === undefined) throw Error("用量回执缺少工单或对话。");
    const list = index.get(key) ?? [];
    list.push(receipt);
    index.set(key, list);
  }
  for (const receipt of receipts) add(receipt);

  function hostAttempts(rows: readonly Receipt[]): UsageAttempt[] {
    return rows.map(receipt => ({
      id: receipt.id, stage: receipt.stage, origin: "host", startedAt: receipt.startedAt,
      status: receipt.usage ? "recorded" : pending.has(receipt) ? "saving" : running.has(receipt.id) ? "running" : "missing",
      ...(receipt.outcome ? { outcome: receipt.outcome } : {}), ...(receipt.usage ? { usage: receipt.usage } : {}),
    }));
  }

  return {
    preparation(flowId: string) {
      const rows = index.get(flowId) ?? [];
      const published = rows.length ? draftUsageKeys?.(flowId)?.published : undefined;
      // 相同回执的重放只计一次。纠正、重试和重新规划各自有独立的回执标识。
      const unique = new Map<string, Receipt>();
      for (const row of rows) {
        if (row.issue === undefined && row.flowId === flowId && preparationStages.has(row.stage) && sharedReceipt(row, published)) {
          unique.set(row.id, row);
        }
      }
      const { totals, recorded, missing, running, saving } = aggregate(hostAttempts([...unique.values()]));
      return {
        recorded, missing, running, saving,
        ...(recorded > 0 && Number.isSafeInteger(totals.totalTokens) ? { totalTokens: totals.totalTokens } : {}),
        ...(recorded > 0 && Number.isSafeInteger(totals.cachedInputTokens) ? { cachedInputTokens: totals.cachedInputTokens } : {}),
      };
    },
    close() {
      clearTimeout(retry);
      flush();
    },
    track<T extends CodexAttempt>(target: IssueUsageTarget, start: (observe: (usage: CodexTokenUsage) => void) => T): T {
      const receipt: Receipt = { ...target, id: randomUUID(), startedAt: Date.now() };
      if (!store.save(receipt.id, receipt)) throw Error("无法开始记录 GitHub 工单用量。");
      add(receipt);
      running.add(receipt.id);
      let observed: CodexTokenUsage | undefined;
      const finish = (outcome: CodexOutcome) => {
        running.delete(receipt.id);
        const terminal = { ...receipt, outcome, ...(observed ? { usage: observed } : {}) };
        pending.set(receipt, terminal);
        flush();
        retryWrites();
      };
      try {
        const attempt = start(usage => { observed = readTokenCounts(usage) ?? observed; });
        void attempt.finished.then(finish, () => finish("failed"));
        return attempt;
      } catch (error) {
        finish("failed");
        throw error;
      }
    },
    project({ number, requestId, flowId }: Recipients) {
      const drafts = flowId ? draftUsageKeys?.(flowId, requestId, number) : undefined;
      const flowReceipts = flowId ? index.get(flowId) ?? [] : [];
      const draftReceipts = drafts?.issue ? flowReceipts.filter(receipt =>
        "draftKey" in receipt && receipt.draftKey === drafts.issue) : [];
      const shared = flowReceipts.filter(receipt => sharedReceipt(receipt, drafts?.published));
      return { direct: summarize([...hostAttempts(index.get(number) ?? []), ...hostAttempts(draftReceipts), ...deviceAttempts(remoteAttempts(number))]),
        ...(flowId ? { shared: { flowId, ...summarize(hostAttempts(shared)) } } : {}) };
    },
  };
}

export type IssueUsage = ReturnType<typeof createIssueUsage>;
