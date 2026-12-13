import type { ReplayReceipt, ReplayCall } from "./contracts.mts";

export function replayNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function replayReceiptHasId(receipt: ReplayReceipt | undefined): receipt is ReplayReceipt {
  return !!receipt && typeof receipt === "object" && !Array.isArray(receipt) && replayNonBlankString(receipt.id);
}

export function replayUsage(calls: readonly ReplayCall[]) {
  const receipts = new Map<string, ReplayReceipt>();
  let incomplete = calls.length === 0;
  for (const { receipt } of calls) {
    if (!replayReceiptHasId(receipt)) { incomplete = true; continue; }
    const previous = receipts.get(receipt.id);
    if (previous && (previous.usage?.inputTokens !== receipt.usage?.inputTokens
      || previous.usage?.outputTokens !== receipt.usage?.outputTokens
      || previous.configuration !== receipt.configuration || previous.source !== receipt.source)) incomplete = true;
    receipts.set(receipt.id, receipt);
  }
  let inputTokens = 0, outputTokens = 0;
  for (const { usage } of receipts.values()) {
    if (!usage || typeof usage !== "object" || Array.isArray(usage)
      || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0
      || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 0) { incomplete = true; continue; }
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
  }
  if (!Number.isSafeInteger(inputTokens + outputTokens)) incomplete = true;
  return { calls: calls.length, uniqueCalls: receipts.size, inputTokens: incomplete ? null : inputTokens,
    outputTokens: incomplete ? null : outputTokens, totalTokens: incomplete ? null : inputTokens + outputTokens };
}
