import type { FlowHistoryRow } from "../contracts.mts";
import type { TrialEvent } from "./contracts.mts";
import { type Alias, present, identity } from "./evidence.mts";

type WaitKind = "queue" | "startup" | "human";
type Interval = { start: number; end: number };
export type LocatedEvent = { sample: string; event: TrialEvent; key: string };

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

export function trialWaits(events: readonly LocatedEvent[], alias: Alias, incomplete: boolean) {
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
