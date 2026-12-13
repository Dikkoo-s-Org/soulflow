import { trialReasons, linkNames, type TrialRound } from "./contracts.mts";
import { type Alias, present, identity, indexEvidence } from "./evidence.mts";
import { type LocatedEvent, trialWaits } from "./waits.mts";

export function trialEvents(round: TrialRound, alias: Alias) {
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
