import { trialReasons, linkNames, type BehaviorCheck, type TrialEvent, type TrialRound } from "./contracts.mts";
import { type Alias, present, identity, indexEvidence } from "./evidence.mts";
import { type LocatedEvent, trialWaits } from "./waits.mts";

function eventKey(round: TrialRound, event: TrialEvent) {
  if (!present(event.source) || !Number.isSafeInteger(event.row.id) || event.row.id <= 0) return null;
  return identity(round.id, round.repository, event.source, event.row.id);
}

function gradeBehavior(round: TrialRound, alias: Alias, checks: readonly BehaviorCheck[],
  events: readonly LocatedEvent[], index: ReadonlyMap<string, { conflict: boolean }>) {
  const pairs = new Map<string, string | null>();
  const ids = new Set<string>(), duplicateIds = new Set<string>();
  const uncertain = new Set<string>(), unknownKinds = new Set<string>();
  for (const sample of round.samples) {
    if (ids.has(sample.id)) duplicateIds.add(sample.id);
    ids.add(sample.id);
    pairs.set(sample.pairId, pairs.has(sample.pairId) ? null : sample.id);
    // 冲突记录可能分别指向不同样本或动作，须检查所有原始归属，不能只看索引保留的一条。
    for (const event of sample.events) {
      if (!present(event.row.kind)) {
        unknownKinds.add(sample.id);
        continue;
      }
      const key = eventKey(round, event);
      if (key === null || index.get(key)?.conflict !== false) uncertain.add(identity(sample.id, event.row.kind));
    }
  }
  const counts = new Map<string, number>(), observed = new Set<string>();
  for (const { sample, event } of events) {
    if (!present(event.row.kind)) continue;
    observed.add(sample);
    const key = identity(sample, event.row.kind);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return checks.map(check => {
    const pair = present(check?.pairId) ? alias("pair", check.pairId) : null;
    const kind = present(check?.kind) ? alias("event", identity("kind", check.kind)) : null;
    const expected = Number.isSafeInteger(check?.expected) && check.expected >= 0 ? check.expected : null;
    const sample = pair === null ? null : pairs.get(check.pairId);
    let actual: number | null = null;
    if (sample && present(sample) && !duplicateIds.has(sample) && observed.has(sample)
      && kind !== null && expected !== null) {
      const key = identity(sample, check.kind);
      const count = counts.get(key) ?? 0;
      // 已确认的次数超过上限时，即使还有不确定记录，也足以证明违规。
      if (count > expected || (!unknownKinds.has(sample) && !uncertain.has(key))) actual = count;
    }
    const status = actual === null ? "insufficient-evidence" : actual === expected ? "passed" : "failed";
    return { pair, kind, expected, actual, status };
  });
}

export function trialEvents(round: TrialRound, alias: Alias, checks?: readonly BehaviorCheck[]) {
  const index = new Map<string, { value: LocatedEvent; conflict: boolean }>();
  const problems = new Set<string>();
  if (!round.samples.length || round.samples.some(sample => !sample.events.length)) {
    problems.add("missing-event-history");
  }
  for (const sample of round.samples) {
    for (const event of sample.events) {
      const key = eventKey(round, event);
      if (key === null) {
        problems.add("invalid-event-identity");
        continue;
      }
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
  const behaviorChecks = checks?.length ? gradeBehavior(round, alias, checks, events, index) : undefined;
  if (behaviorChecks?.some(check => check.status === "insufficient-evidence")) {
    problems.add("insufficient-behavior-evidence");
  }
  return { eventCount: events.length, conflicts, problems: [...problems],
    ...(behaviorChecks ? { behaviorChecks } : {}),
    findings: Array.from(groups.values(), group => ({ ...group, count: group.occurrences.length })),
    waits: trialWaits(events, alias, conflicts.length > 0 || problems.has("invalid-event-identity")
      || problems.has("missing-event-history")) };
}
