import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { auditThresholds } from "../config/workbench.mts";
import type { FlowHistoryRow, ReadBusinessDetails, ReadFlowHistory } from "./contracts.mts";

export const defaultAuditThresholds = auditThresholds({});

const trialReasons = ["planning-wait", "validation-failed", "redispatch", "evidence-gap"] as const;
const linkNames = ["discovery", "experiment", "proposal", "issue", "reverification"] as const;
const metricNames = ["interventions", "rework", "totalCost", "quality"] as const;
const tokenFields = ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"] as const;
type MetricName = typeof metricNames[number];
type TrialMetric = Readonly<{
  value: number;
  definition: string;
  unit: "count" | "minutes" | "CNY" | "USD" | "score" | "percent";
  evidence: string;
  complete?: boolean;
  direction?: "higher" | "lower";
}>;
type TrialAttempt = Readonly<{
  id: string;
  origin: "host" | "device";
  stage: string;
  startedAt: number;
  status: "recorded" | "missing" | "running" | "saving";
  outcome?: "completed" | "failed" | "interrupted" | "needs-reconciliation";
  usage?: Readonly<Record<typeof tokenFields[number], number>>;
}>;
type TrialEvent = Readonly<{
  source: string;
  row: Readonly<FlowHistoryRow>;
  finding?: Readonly<{
    reason: typeof trialReasons[number];
    scope: string;
    policyVersion: string;
    links: Readonly<Partial<Record<typeof linkNames[number], string>>>;
  }>;
  // 人工等待必须由提供方明确标注待处理事件和响应所指向的事件。
  human?: Readonly<{ role: "pending"; evidence: string } | { role: "response"; pendingId: number; evidence: string }>;
}>;
type TrialSample = Readonly<{
  id: string;
  pairId: string;
  outcome: "passed" | "failed";
  evidence: string;
  events: readonly TrialEvent[];
  usage?: readonly Readonly<{
    issue: number;
    direct: Readonly<{ attempts: readonly TrialAttempt[] }>;
    shared?: Readonly<{ flowId: string; attempts: readonly TrialAttempt[] }>;
  }>[];
  metrics: Readonly<Partial<Record<MetricName, TrialMetric>>>;
}>;
type TrialRound = Readonly<{
  id: string;
  repository: string;
  scope: string;
  acceptanceVersion: string;
  acceptanceConditions: string;
  fixed?: Readonly<Partial<Record<"input" | "model" | "budget", string>>>;
  samples: readonly TrialSample[];
}>;
export type TrialEvidenceInput = Readonly<{
  baseline?: TrialRound;
  trial?: TrialRound;
  currentRulesVersion?: string;
  rollbackVersions?: readonly Readonly<{
    version: string;
    rulesVersion: string;
    compliant: boolean;
    verified: boolean;
    complianceEvidence: string;
    verificationEvidence: string;
  }>[];
}>;

type Alias = (category: string, value: unknown) => string | null;
const present = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const identity = (...parts: (string | number)[]) => JSON.stringify(parts);

function trialAliases(): Alias {
  const groups = new Map<string, Map<string, string>>();
  return (category, value) => {
    if (!present(value)) return null;
    const group = groups.get(category) ?? new Map<string, string>();
    groups.set(category, group);
    const alias = group.get(value) ?? `${category}-${group.size + 1}`;
    group.set(value, alias);
    return alias;
  };
}

function indexEvidence<T>(index: Map<string, { value: T; conflict: boolean }>, key: string, value: T) {
  const previous = index.get(key);
  if (!previous) index.set(key, { value, conflict: false });
  else if (!isDeepStrictEqual(previous.value, value)) previous.conflict = true;
}

type WaitKind = "queue" | "startup" | "human";
type Interval = { start: number; end: number };
type LocatedEvent = { sample: string; event: TrialEvent; key: string };

function coveredMilliseconds(intervals: readonly Interval[]) {
  let total = 0, end = 0;
  for (const interval of [...intervals].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, interval.end - Math.max(end, interval.start));
    end = Math.max(end, interval.end);
  }
  return total;
}

function eventMarker(row: Readonly<FlowHistoryRow>, marker: string) {
  const details = row.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return false;
  const fields = details as Record<string, unknown>;
  return fields.reason === marker || fields.status === marker || fields.state === marker
    || fields.outcome === marker || (marker === "queued" && fields.queued === true);
}

function trialWaits(events: readonly LocatedEvent[], alias: Alias, incomplete: boolean) {
  const intervals: Record<WaitKind, Interval[]> = { queue: [], startup: [], human: [] };
  const unknown: Array<{ kind: WaitKind; reason: string; event: string | null }> = [];
  const pairs: Array<{ kind: WaitKind; from: string | null; to: string | null; milliseconds: number }> = [];
  function unresolved(kind: WaitKind, reason: string, item: LocatedEvent) {
    unknown.push({ kind, reason, event: alias("event", item.key) });
  }
  function pair(kind: WaitKind, from: LocatedEvent, to: LocatedEvent) {
    const start = from.event.row.at, end = to.event.row.at;
    if (from.event.row.id >= to.event.row.id || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 0 || end < start) return unresolved(kind, "invalid-time-order", from);
    intervals[kind].push({ start, end });
    pairs.push({ kind, from: alias("event", from.key), to: alias("event", to.key), milliseconds: end - start });
  }
  const timelines = new Map<string, LocatedEvent[]>();
  for (const item of events) {
    const { row, source, human } = item.event;
    const queue = row.kind === "request.submitted" && eventMarker(row, "queued");
    const claim = row.kind === "flow.resumed" && eventMarker(row, "admission-claimed");
    const failed = eventMarker(row, "before-claim-failed") || row.kind === "before-claim-failed";
    const unconfirmed = eventMarker(row, "start-unconfirmed") || row.kind === "start-unconfirmed";
    if (!queue && !claim && !failed && !unconfirmed && !human && row.kind !== "phase.started") continue;
    if (!present(row.flowId)) {
      if (queue || claim || failed) unresolved("queue", "missing-flow", item);
      if (claim || unconfirmed || row.kind === "phase.started") unresolved("startup", "missing-flow", item);
      if (human) unresolved("human", "missing-flow", item);
      continue;
    }
    const key = identity(item.sample, source, row.flowId);
    const timeline = timelines.get(key) ?? [];
    timeline.push(item);
    timelines.set(key, timeline);
  }
  for (const timeline of timelines.values()) {
    const queued: LocatedEvent[] = [];
    const claims = new Map<string, LocatedEvent[]>();
    const starts = new Map<string, LocatedEvent[]>();
    const uncertain = new Set<string>();
    const pending = new Map<number, LocatedEvent>();
    const responses = new Map<number, LocatedEvent[]>();
    for (const item of timeline.sort((a, b) => a.event.row.id - b.event.row.id)) {
      const { row, human } = item.event;
      if (human) {
        if (!present(human.evidence)) unresolved("human", "missing-response-evidence", item);
        else if (human.role === "pending") pending.set(row.id, item);
        else if (human.role === "response" && Number.isSafeInteger(human.pendingId)) {
          const list = responses.get(human.pendingId) ?? [];
          list.push(item);
          responses.set(human.pendingId, list);
        } else unresolved("human", "invalid-response-reference", item);
      }
      if (eventMarker(row, "before-claim-failed") || row.kind === "before-claim-failed") {
        unresolved("queue", "before-claim-failed", item);
        queued.length = 0;
        continue;
      }
      if (eventMarker(row, "start-unconfirmed") || row.kind === "start-unconfirmed") {
        unresolved("startup", "start-unconfirmed", item);
        if (present(row.attemptId)) uncertain.add(row.attemptId);
        continue;
      }
      if (row.kind === "request.submitted" && eventMarker(row, "queued")) queued.push(item);
      const claim = row.kind === "flow.resumed" && eventMarker(row, "admission-claimed");
      if (claim) {
        if (queued.length === 1 && queued[0]) pair("queue", queued[0], item);
        else unresolved("queue", queued.length ? "ambiguous-submission" : "missing-submission", item);
        queued.length = 0;
      }
      if (!claim && row.kind !== "phase.started") continue;
      if (!present(row.attemptId)) {
        unresolved("startup", "missing-attempt", item);
        continue;
      }
      const target = claim ? claims : starts;
      const list = target.get(row.attemptId) ?? [];
      list.push(item);
      target.set(row.attemptId, list);
    }
    for (const item of queued) unresolved("queue", "missing-claim", item);
    for (const [attempt, entries] of claims) {
      const claim = entries[0], start = starts.get(attempt)?.[0];
      if (!claim || uncertain.has(attempt)) continue;
      if (entries.length !== 1) unresolved("startup", "ambiguous-claim", claim);
      else if (!start) unresolved("startup", "missing-start", claim);
      else pair("startup", claim, start);
    }
    for (const [attempt, entries] of starts) {
      if (!claims.has(attempt) && entries[0]) unresolved("startup", "missing-claim", entries[0]);
    }
    for (const [id, item] of pending) {
      const matches = responses.get(id) ?? [];
      if (matches.length === 1 && matches[0]) pair("human", item, matches[0]);
      else unresolved("human", matches.length ? "ambiguous-response" : "missing-response", item);
    }
    for (const [id, items] of responses) {
      if (!pending.has(id)) for (const item of items) unresolved("human", "missing-pending", item);
    }
  }
  function summarize(kind: WaitKind) {
    const knownMs = coveredMilliseconds(intervals[kind]);
    return { knownMs, totalMs: incomplete || unknown.some(item => item.kind === kind) ? null : knownMs };
  }
  const knownMs = coveredMilliseconds([...intervals.queue, ...intervals.startup, ...intervals.human]);
  return { queue: summarize("queue"), startup: summarize("startup"), human: summarize("human"),
    knownMs, totalMs: incomplete || unknown.length ? null : knownMs, unknown, pairs };
}

function trialUsage(round: TrialRound, alias: Alias) {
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
    const valid = usage && tokenFields.every(field => Number.isSafeInteger(usage[field]) && usage[field] >= 0);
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

function trialEvents(round: TrialRound, alias: Alias) {
  const index = new Map<string, { value: LocatedEvent; conflict: boolean }>();
  const problems = new Set<string>();
  if (!round.samples.length || round.samples.some(sample => !sample.events.length)) {
    problems.add("missing-event-history");
  }
  for (const sample of round.samples) {
    for (const event of sample.events) {
      if (!present(event.source) || !Number.isSafeInteger(event.row.id) || event.row.id <= 0) {
        problems.add("invalid-event-identity");
        continue;
      }
      const key = identity(round.id, round.repository, event.source, event.row.id);
      indexEvidence(index, key, { sample: sample.id, event, key });
    }
  }
  const events: LocatedEvent[] = [];
  const conflicts: Array<string | null> = [];
  type Occurrence = { event: string | null; sample: string | null; source: string | null;
    links: Record<string, string | null>; missingLinks: string[] };
  const groups = new Map<string, { reason: typeof trialReasons[number]; scope: string | null;
    policyVersion: string | null; occurrences: Occurrence[] }>();
  for (const [key, entry] of index) {
    if (entry.conflict) {
      conflicts.push(alias("event", key));
      problems.add("event-conflict");
      continue;
    }
    const item = entry.value;
    events.push(item);
    const finding = item.event.finding;
    if (!finding) continue;
    if (!trialReasons.includes(finding.reason) || !present(finding.scope) || !present(finding.policyVersion)) {
      problems.add("invalid-finding");
      continue;
    }
    const groupKey = identity(finding.reason, finding.scope, finding.policyVersion);
    const group = groups.get(groupKey) ?? { reason: finding.reason, scope: alias("scope", finding.scope),
      policyVersion: alias("policy", finding.policyVersion), occurrences: [] };
    const links = Object.fromEntries(linkNames.map(name => [name, alias("evidence", finding.links[name])]));
    const missingLinks = linkNames.filter(name => !links[name]);
    if (missingLinks.length) problems.add("missing-finding-link");
    group.occurrences.push({ event: alias("event", key), source: alias("source", item.event.source),
      sample: alias("sample", identity(round.id, round.repository, item.sample)), links, missingLinks });
    groups.set(groupKey, group);
  }
  return { eventCount: events.length, conflicts, problems: [...problems],
    findings: Array.from(groups.values(), group => ({ ...group, count: group.occurrences.length })),
    waits: trialWaits(events, alias, conflicts.length > 0 || problems.has("invalid-event-identity")
      || problems.has("missing-event-history")) };
}

const centsPerCurrencyUnit = 100;

function costInCents(value: number) {
  // CNY 和 USD 均按样本四舍五入到分，按十进制数位判断半分进位。
  if (value < 0.005) return 0;
  if (value > Number.MAX_SAFE_INTEGER / centsPerCurrencyUnit) return Infinity;
  const [whole, fraction = ""] = String(value).split(".");
  const cents = Number(fraction.padEnd(2, "0").slice(0, 2));
  const roundUp = Number(fraction[2] ?? "0") >= 5;
  return Number(whole) * centsPerCurrencyUnit + cents + Number(roundUp);
}

type Decimal = { coefficient: bigint; exponent: number };

function decimalFromNumber(value: number): Decimal {
  // 按输入数值的十进制表示累加，避免样本顺序影响退化判断。
  const [significand = "0", scientificExponent = "0"] = String(value).split("e");
  const [whole = "0", fraction = ""] = significand.split(".");
  return { coefficient: BigInt(whole + fraction), exponent: Number(scientificExponent) - fraction.length };
}

function addDecimals(left: Decimal, right: Decimal): Decimal {
  const exponent = Math.min(left.exponent, right.exponent);
  const leftCoefficient = left.coefficient * 10n ** BigInt(left.exponent - exponent);
  const rightCoefficient = right.coefficient * 10n ** BigInt(right.exponent - exponent);
  return { coefficient: leftCoefficient + rightCoefficient, exponent };
}

function decimalToNumber({ coefficient, exponent }: Decimal, divisor = 1) {
  const denominator = BigInt(divisor);
  const value = coefficient % denominator === 0n
    ? Number(`${coefficient / denominator}e${exponent}`)
    : Number(`${coefficient}e${exponent}`) / divisor;
  return value === 0 ? 0 : value;
}

function trialMetric(round: TrialRound | undefined, name: MetricName, alias: Alias) {
  const problems = new Set<string>();
  const units: Record<MetricName, readonly string[]> = {
    interventions: ["count"], rework: ["count", "minutes"], totalCost: ["CNY", "USD"], quality: ["score", "percent"],
  };
  let definition: string | null = null, unit: string | null = null, direction: "higher" | "lower" | null = null;
  let sum = 0;
  let decimalSum: Decimal | undefined;
  if (!round?.samples.length) problems.add("missing-samples");
  const observations = (round?.samples ?? []).map(sample => {
    const metric = sample.metrics[name];
    const sampleId = round ? alias("sample", identity(round.id, round.repository, sample.id)) : null;
    if (!metric || !present(metric.evidence) || !present(metric.definition)) {
      problems.add("missing-metric-evidence");
      return { sample: sampleId, value: null, evidence: null };
    }
    const expectedDirection = metric.direction ?? (name === "quality" ? "higher" : "lower");
    const valid = units[name].includes(metric.unit) && Number.isFinite(metric.value) && metric.value >= 0
      && (metric.unit !== "count" || Number.isSafeInteger(metric.value))
      && (metric.unit !== "percent" || metric.value <= 100)
      && (expectedDirection === "lower" || (name === "quality" && expectedDirection === "higher"));
    if (!valid) problems.add("invalid-metric-or-unit");
    if (name === "totalCost" && metric.complete !== true) problems.add("incomplete-cost");
    const currentDefinition = alias("definition", metric.definition);
    if (definition !== null && (definition !== currentDefinition || unit !== metric.unit || direction !== expectedDirection)) {
      problems.add("inconsistent-metric-definition");
    }
    if (valid) {
      definition = currentDefinition;
      unit = metric.unit;
      direction = expectedDirection;
      if (metric.unit === "minutes" || name === "quality") {
        const decimal = decimalFromNumber(metric.value);
        decimalSum = decimalSum ? addDecimals(decimalSum, decimal) : decimal;
      } else {
        sum += name === "totalCost" ? costInCents(metric.value) : metric.value;
      }
    }
    return { sample: sampleId, value: valid && (name !== "totalCost" || metric.complete === true) ? metric.value : null,
      evidence: alias("evidence", metric.evidence) };
  });
  const total = decimalSum ? decimalToNumber(decimalSum) : sum;
  if (!Number.isFinite(total) || ((unit === "count" || name === "totalCost") && !Number.isSafeInteger(total))) {
    problems.add("metric-overflow");
  }
  const aggregation = name === "quality" ? "mean" : "sum";
  const divisor = aggregation === "mean" ? observations.length : 1;
  let aggregate: number | null = null;
  if (!problems.size) aggregate = decimalSum ? decimalToNumber(decimalSum, divisor) : total;
  const value = aggregate !== null && name === "totalCost" ? aggregate / centsPerCurrencyUnit : aggregate;
  return { aggregate, decimalSum, divisor, summary: { value, unit, definition, direction, aggregation, observations, problems: [...problems] } };
}

function trialRoundSummary(round: TrialRound | undefined, alias: Alias) {
  if (!round) return null;
  const ids = new Set<string>(), pairs = new Set<string>(), problems = new Set<string>();
  const samples = round.samples.map(sample => {
    if (!present(sample.id) || !present(sample.pairId) || !present(sample.evidence)) problems.add("missing-sample-evidence");
    if (ids.has(sample.id) || pairs.has(sample.pairId)) problems.add("duplicate-sample-or-pair");
    ids.add(sample.id);
    pairs.add(sample.pairId);
    const outcome = sample.outcome === "passed" || sample.outcome === "failed" ? sample.outcome : null;
    if (!outcome) problems.add("missing-sample-outcome");
    return { id: alias("sample", identity(round.id, round.repository, sample.id)), pair: alias("pair", sample.pairId),
      outcome, evidence: alias("evidence", sample.evidence) };
  });
  const audit = trialEvents(round, alias), modelUsage = trialUsage(round, alias);
  return { id: alias("round", round.id), repository: alias("repository", round.repository), scope: alias("scope", round.scope),
    acceptanceVersion: alias("acceptance", round.acceptanceVersion), conditions: alias("conditions", round.acceptanceConditions),
    samples, failed: samples.filter(sample => sample.outcome === "failed").length, problems: [...problems], audit, modelUsage };
}

function comparisonProblems(input: TrialEvidenceInput) {
  const { baseline, trial } = input;
  const problems = new Set<string>();
  if (!baseline || !trial) return ["missing-round"];
  if (!present(baseline.id) || !present(trial.id) || baseline.id === trial.id) problems.add("invalid-round-identity");
  for (const field of ["repository", "scope", "acceptanceVersion", "acceptanceConditions"] as const) {
    if (!present(baseline[field]) || !present(trial[field])) problems.add(`missing-${field}`);
    else if (baseline[field] !== trial[field]) problems.add(`mismatched-${field}`);
  }
  for (const field of ["input", "model", "budget"] as const) {
    const left = baseline.fixed?.[field], right = trial.fixed?.[field];
    if (left === undefined && right === undefined) continue;
    if (!present(left) || !present(right)) problems.add(`missing-fixed-${field}`);
    else if (left !== right) problems.add(`mismatched-fixed-${field}`);
  }
  const pairs = new Set(baseline.samples.map(sample => sample.pairId));
  if (!pairs.size || baseline.samples.length !== trial.samples.length || trial.samples.some(sample => !pairs.has(sample.pairId))) {
    problems.add("mismatched-samples");
  }
  return [...problems];
}

/** 仅分析调用方明确提供的完整证据。所有可回查标识只在本次结果内有效。 */
export function analyzeTrialEvidence(input: TrialEvidenceInput) {
  const alias = trialAliases();
  const baseline = trialRoundSummary(input.baseline, alias), trial = trialRoundSummary(input.trial, alias);
  const problems = new Set(comparisonProblems(input));
  for (const round of [baseline, trial]) {
    if (!round) continue;
    for (const problem of round.problems) problems.add(problem);
    for (const problem of round.audit.problems) {
      if (problem !== "missing-finding-link" && problem !== "missing-event-history") problems.add(problem);
    }
    if (round.modelUsage.counts.conflict) problems.add("usage-conflict");
  }
  function compare(name: MetricName) {
    const { aggregate: beforeValue, decimalSum: beforeSum, summary: before } = trialMetric(input.baseline, name, alias);
    const { aggregate: afterValue, decimalSum: afterSum, divisor, summary: after } = trialMetric(input.trial, name, alias);
    const reasons = new Set([...problems, ...before.problems, ...after.problems]);
    if (before.definition !== after.definition) reasons.add("mismatched-metric-definition");
    if (before.unit !== after.unit) reasons.add("mismatched-unit");
    if (before.direction !== after.direction) reasons.add("mismatched-direction");
    let delta: number | null = null;
    let degraded: boolean | null = null;
    if (!reasons.size && beforeValue !== null && afterValue !== null) {
      let change: number | bigint;
      if (beforeSum && afterSum) {
        // 样本配对保证两轮质量均分的分母相同，直接比较总分差的符号。
        const difference = addDecimals(afterSum, { ...beforeSum, coefficient: -beforeSum.coefficient });
        change = difference.coefficient;
        delta = decimalToNumber(difference, divisor);
      } else {
        delta = (afterValue - beforeValue) / (name === "totalCost" ? centsPerCurrencyUnit : 1);
        change = delta;
      }
      degraded = before.direction === "higher" ? change < 0 : change > 0;
    }
    return { before, after, delta, degraded, problems: [...reasons] };
  }
  const metrics = { interventions: compare("interventions"), rework: compare("rework"),
    totalCost: compare("totalCost"), quality: compare("quality") };
  const interventions = metrics.interventions;
  const base = interventions.before.value;
  const reductionPercent = interventions.delta !== null && base !== null && base > 0
    ? -interventions.delta / base * 100 : null;
  const regressions = metricNames.filter(name => metrics[name].degraded === true);
  const previous = new Map(baseline?.samples.map(sample => [sample.pair, sample.outcome] as const));
  const newlyFailed = problems.size ? [] : (trial?.samples ?? []).filter(sample =>
    sample.outcome === "failed" && previous.get(sample.pair) === "passed").map(sample => sample.pair);
  const needsRollbackReview = regressions.length > 0 || newlyFailed.length > 0;
  const candidates = new Map<string, { value: NonNullable<TrialEvidenceInput["rollbackVersions"]>[number]; conflict: boolean }>();
  for (const candidate of input.rollbackVersions ?? []) {
    if (present(candidate.version)) indexEvidence(candidates, candidate.version, candidate);
  }
  const versions = [];
  if (needsRollbackReview && present(input.currentRulesVersion)) {
    for (const { value, conflict } of candidates.values()) {
      if (conflict || value.rulesVersion !== input.currentRulesVersion || value.compliant !== true || value.verified !== true
        || !present(value.complianceEvidence) || !present(value.verificationEvidence)) continue;
      versions.push({ version: alias("policy", value.version), compliance: alias("evidence", value.complianceEvidence),
        verification: alias("evidence", value.verificationEvidence) });
    }
  }
  const comparable = metricNames.every(name => metrics[name].delta !== null);
  const evidenceComplete = comparable && [baseline, trial].every(round => round && !round.audit.problems.length
    && round.audit.waits.totalMs !== null && round.modelUsage.total !== null);
  return { baseline, trial, comparison: { comparable, problems: [...problems], metrics, regressions, newlyFailed,
    reductionPercent, reductionProblem: reductionPercent !== null ? null : base === 0 ? "zero-baseline" : "insufficient-evidence",
    experimentTargetPercent: 70, targetReached: reductionPercent === null ? null : reductionPercent >= 70 },
    rollback: { status: !needsRollbackReview ? "not-requested" : versions.length ? "review-verified-versions" : "unconfirmed", versions },
    evidenceComplete, acceptance: "pending-human-review", permissionChangesRequireApproval: true,
    acceptanceChangesRequireApproval: true, automaticPromotion: false, automaticSwitch: false };
}

function decodeDetails(value: unknown): unknown {
  if (typeof value !== "string") return null;
  try { return JSON.parse(value) as unknown; }
  catch { return null; }
}

function decodeBusinessRow(row: Record<string, unknown>): FlowHistoryRow {
  return {
    id: row.id as number,
    version: row.version as number,
    at: row.at as number,
    kind: row.kind as string,
    flowId: row.flowId as string | null,
    attemptId: row.attemptId as string | null,
    subject: row.subject as string | null,
    details: decodeDetails(row.details),
  };
}

export function prepareActivityReport(db: DatabaseSync, now: () => number, thresholds: typeof defaultAuditThresholds) {
  const totals = db.prepare(`SELECT kind, count(*) AS total FROM activity_events WHERE recorded_at >= ? GROUP BY kind`);
  const clicks = db.prepare(`
    WITH actions AS (
      SELECT kind, view, control, subject, elapsed - lag(elapsed) OVER per_tab AS gap,
        lag(kind) OVER per_tab AS prev_kind, lag(view) OVER per_tab AS prev_view,
        lag(control) OVER per_tab AS prev_control, lag(subject) OVER per_tab AS prev_subject
      FROM activity_events WHERE browser_session IS NOT NULL AND recorded_at >= ?
      WINDOW per_tab AS (PARTITION BY browser_session ORDER BY seq)
    )
    SELECT control, count(*) AS count, sum(CASE WHEN gap BETWEEN 0 AND ? AND prev_kind = 'ui.click'
      AND prev_view = view AND prev_control = control AND prev_subject IS subject THEN 1 ELSE 0 END) AS repeated
    FROM actions WHERE kind = 'ui.click' GROUP BY control ORDER BY count DESC, control LIMIT 12
  `);
  const transitions = db.prepare(`
    WITH moves AS (
      SELECT view, destination, elapsed - lag(elapsed) OVER per_tab AS gap,
        lag(view) OVER per_tab AS prev_view, lag(destination) OVER per_tab AS prev_destination
      FROM activity_events WHERE kind = 'ui.navigate' AND recorded_at >= ?
      WINDOW per_tab AS (PARTITION BY browser_session ORDER BY seq)
    )
    SELECT min(view, destination) AS first, max(view, destination) AS second, count(*) AS count,
      sum(CASE WHEN gap BETWEEN 0 AND ? AND prev_view = destination AND prev_destination = view THEN 1 ELSE 0 END) AS reversals
    FROM moves GROUP BY first, second ORDER BY reversals DESC, count DESC, first, second LIMIT 12
  `);
  const recent = db.prepare(`
    SELECT seq AS id, schema_version AS version, recorded_at AS at, kind, flow_id AS flowId, attempt_id AS attemptId, subject, details
    FROM activity_events WHERE recorded_at >= ? AND browser_session IS NULL ORDER BY seq DESC LIMIT 60
  `);
  const flowHistory = db.prepare(`
    SELECT seq AS id, schema_version AS version, recorded_at AS at, kind, flow_id AS flowId, attempt_id AS attemptId, subject, details
    FROM activity_events WHERE flow_id = ? AND browser_session IS NULL ORDER BY seq ASC
  `);
  const recentInteractions = db.prepare(`
    SELECT seq AS id, recorded_at AS at, kind, view, destination, control, subject
    FROM activity_events WHERE recorded_at >= ? AND browser_session IS NOT NULL ORDER BY seq DESC LIMIT 60
  `);
  const exactDetails = db.prepare("SELECT details FROM activity_events WHERE kind = ? AND subject = ? ORDER BY seq DESC");
  const foldedDetails = db.prepare("SELECT details FROM activity_events WHERE kind = ? AND lower(subject) = lower(?) ORDER BY seq DESC");

  const readFlowHistory: ReadFlowHistory = flowId => flowHistory.all(flowId).map(decodeBusinessRow);
  const readBusinessDetails: ReadBusinessDetails = function* (kind, subject, ignoreSubjectCase) {
    const query = ignoreSubjectCase ? foldedDetails : exactDetails;
    for (const row of query.iterate(kind, subject)) yield decodeDetails(row.details);
  };
  return {
    readFlowHistory,
    readBusinessDetails,
    report(days: number, missed: number) {
      const generatedAt = now();
      const since = generatedAt - days * 86_400_000;
      return {
        days, generatedAt, missed, thresholds,
        totals: Object.fromEntries(totals.all(since).map(row => [row.kind, row.total])),
        clicks: clicks.all(since, thresholds.repeatClickMs), transitions: transitions.all(since, thresholds.quickReturnMs),
        interactions: recentInteractions.all(since),
        recent: recent.all(since).map(decodeBusinessRow),
      };
    },
  };
}
