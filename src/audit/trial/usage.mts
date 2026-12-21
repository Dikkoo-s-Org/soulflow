import { tokenFields, type TrialAttempt, type TrialRound } from "./contracts.mts";
import { type Alias, present, identity, indexEvidence } from "./evidence.mts";

export function trialUsage(round: TrialRound, alias: Alias) {
  const index = new Map<string, { value: TrialAttempt; conflict: boolean }>();
  const owners = new Map<string, Set<string>>();
  const targets = new Map<string, { kind: "direct" | "shared"; target: string | null }>();
  const problems = new Set<string>();
  if (!round.samples.length) problems.add("missing-usage-projection");
  for (const sample of round.samples) {
    if (!sample.usage?.length) problems.add("missing-usage-projection");
    for (const projection of sample.usage ?? []) {
      if (!projection.direct.attempts.length && !projection.shared?.attempts.length) {
        problems.add("missing-attempt-records");
      }
      function add(kind: "direct" | "shared", target: string | number, attempt: TrialAttempt) {
        if (!present(attempt.id) || !["host", "device"].includes(attempt.origin)
          || (kind === "direct" ? !Number.isSafeInteger(target) || Number(target) <= 0 : !present(target))) {
          problems.add("invalid-attempt-identity");
          return;
        }
        // 投影中的设备回执可能含有多个真实轮次，保留完整 id，不按阶段或结果合并。
        const key = identity(round.id, round.repository, kind, target, attempt.origin, attempt.id);
        indexEvidence(index, key, attempt);
        const samples = owners.get(key) ?? new Set<string>();
        samples.add(sample.id);
        owners.set(key, samples);
        targets.set(key, { kind, target: alias(kind === "direct" ? "issue" : "flow", identity(round.repository, target)) });
      }
      for (const attempt of projection.direct.attempts) add("direct", projection.issue, attempt);
      if (projection.shared) {
        for (const attempt of projection.shared.attempts) add("shared", projection.shared.flowId, attempt);
      }
    }
  }
  const known = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
  const counts = { recorded: 0, missing: 0, running: 0, saving: 0, conflict: 0, invalid: 0 };
  const attempts = Array.from(index, ([key, entry]) => {
    const attempt = entry.value;
    const usage = attempt.usage;
    const valid = usage && tokenFields.every(field => Number.isSafeInteger(usage[field]) && usage[field] >= 0)
      && usage.cachedInputTokens <= usage.inputTokens
      && usage.reasoningOutputTokens <= usage.outputTokens
      && usage.totalTokens === usage.inputTokens + usage.outputTokens;
    let status: keyof typeof counts = "invalid";
    if (entry.conflict) status = "conflict";
    else if (attempt.status === "recorded" && valid) status = "recorded";
    else if (!usage && (attempt.status === "missing" || attempt.status === "running" || attempt.status === "saving")) status = attempt.status;
    counts[status]++;
    if (status !== "recorded") problems.add(`usage-${status}`);
    if (status === "recorded" && usage) {
      for (const field of tokenFields) {
        known[field] += usage[field];
        if (!Number.isSafeInteger(known[field])) problems.add("usage-overflow");
      }
    }
    const outcome = attempt.outcome;
    return { ...targets.get(key), id: alias("attempt", key), origin: attempt.origin,
      samples: Array.from(owners.get(key) ?? [], id => alias("sample", identity(round.id, round.repository, id))),
      stage: entry.conflict ? null : alias("stage", attempt.stage), status,
      outcome: !entry.conflict && outcome && ["completed", "failed", "interrupted", "needs-reconciliation"].includes(outcome) ? outcome : null,
      usage: status === "recorded" && usage ? Object.fromEntries(tokenFields.map(field => [field, usage[field]])) : null };
  });
  const subtotal = problems.has("usage-overflow") ? null : known;
  return { attempts, counts, known: subtotal, total: problems.size ? null : subtotal, problems: [...problems] };
}
