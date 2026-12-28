import type { DatabaseSync } from "node:sqlite";
import { auditThresholds } from "../config/workbench.mts";
import type { FlowHistoryRow, ReadBusinessDetails, ReadFlowHistory } from "./contracts.mts";

export const defaultAuditThresholds = auditThresholds({});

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
  const businessEvents = db.prepare(`
    SELECT seq AS id, schema_version AS version, recorded_at AS at, kind, flow_id AS flowId, attempt_id AS attemptId, subject, details
    FROM activity_events WHERE kind = ? AND browser_session IS NULL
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
    *businessEvents(kind: string) {
      for (const row of businessEvents.iterate(kind)) yield decodeBusinessRow(row);
    },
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
