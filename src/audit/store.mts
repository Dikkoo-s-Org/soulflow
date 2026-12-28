import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { defaultAuditThresholds, prepareActivityReport } from "./activity-report.mts";
import type { Activity } from "./browser-activity.mts";
import type { AuditEvent, Checkpoint } from "./contracts.mts";
import { credentialField, scrubAuditText } from "./redaction.mts";

export { defaultAuditThresholds } from "./activity-report.mts";

export function secureDatabaseFile(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("数据库路径必须指向没有硬链接的普通文件。");
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}

export function openActivityStore<Event extends AuditEvent = AuditEvent>(path = ":memory:", now = Date.now, thresholds = defaultAuditThresholds) {
  if (path !== ":memory:") secureDatabaseFile(path);
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 1000;
    CREATE TABLE IF NOT EXISTS activity_events (
      seq INTEGER PRIMARY KEY,
      schema_version INTEGER NOT NULL DEFAULT 1,
      recorded_at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      flow_id TEXT,
      attempt_id TEXT,
      subject TEXT,
      details TEXT,
      event_id TEXT UNIQUE,
      browser_session TEXT,
      elapsed INTEGER,
      view TEXT,
      destination TEXT,
      control TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS workbench_checkpoints (
      area TEXT NOT NULL,
      id TEXT NOT NULL,
      version INTEGER NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      PRIMARY KEY (area, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS activity_kind_time ON activity_events(kind, recorded_at);
    CREATE INDEX IF NOT EXISTS activity_time ON activity_events(recorded_at);
  `);
  const insertBusiness = db.prepare("INSERT INTO activity_events(recorded_at, kind, flow_id, attempt_id, subject, details) VALUES (?, ?, ?, ?, ?, ?)");
  const insertActivity = db.prepare(`
    INSERT INTO activity_events(recorded_at, kind, event_id, browser_session, elapsed, view, destination, control, subject)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING
  `);
  const queries = prepareActivityReport(db, now, thresholds);
  let missed = 0;
  let closed = false;

  const load = db.prepare("SELECT id, version, payload FROM workbench_checkpoints WHERE area = ? ORDER BY rowid");
  // 保留 SQLite INTEGER 的完整范围，使不支持的版本也能定位到原行。
  load.setReadBigInts(true);
  const save = db.prepare(`
    INSERT INTO workbench_checkpoints(area, id, version, payload) VALUES (?, ?, 1, ?)
    ON CONFLICT(area, id) DO UPDATE SET version = excluded.version, payload = excluded.payload
  `);

  function insert(event: Event) {
    const details = event.details ? JSON.stringify(event.details, (key, value: unknown) => {
      if (typeof value !== "string") return value;
      return credentialField(key) ? "[已隐藏凭据]" : scrubAuditText(value);
    }) : null;
    insertBusiness.run(now(), event.kind, event.flowId ?? null, event.attemptId ?? null, event.subject ?? null, details);
  }

  return {
    checkpoint<T extends object>(area: string): Checkpoint<T, Event> {
      return {
        load(validate, audit) {
          const items = load.all(area).map(({ id, version, payload }) => {
            const location = `area=${JSON.stringify(area)} id=${JSON.stringify(id)} version=${version}`;
            if (typeof id !== "string") throw Error(`无法读取工作台状态。${location} field=id`);
            if (version !== 1n) throw Error(`工作台状态版本不兼容。${location} field=version`);
            const invalidPayload = () => Error(`无法读取工作台状态。${location} field=payload`);
            if (typeof payload !== "string") throw invalidPayload();
            let item: unknown;
            try {
              item = JSON.parse(payload);
            } catch {
              throw invalidPayload();
            }
            if (!item || typeof item !== "object" || Array.isArray(item)) throw invalidPayload();
            let field: string | undefined;
            try {
              field = validate?.(item, { area, id, version: 1 });
            } catch {
              // 校验器的异常也可能携带原始载荷，只允许预定义的字段名出现在诊断中。
              throw invalidPayload();
            }
            if (field !== undefined) throw Error(`无法读取工作台状态。${location} field=${field}`);
            return item as T;
          });
          audit?.verify(items, queries.businessEvents(audit.kind));
          return items;
        },
        save(id, item, event) {
          if (closed) return false;
          try {
            db.exec("BEGIN IMMEDIATE");
            try {
              save.run(area, id, JSON.stringify(item));
              if (event) insert(event);
              db.exec("COMMIT");
              return true;
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }
          } catch {
            missed += 1;
            return false;
          }
        },
      };
    },
    readBusinessDetails: queries.readBusinessDetails,
    readFlowHistory: queries.readFlowHistory,
    record(event: Event) {
      if (closed) return false;
      try {
        insert(event);
        return true;
      } catch {
        missed += 1;
        return false;
      }
    },
    recordActivity(event: Activity) {
      try {
        const isClick = event.kind === "ui.click";
        insertActivity.run(now(), event.kind, event.id, event.session, event.elapsed, event.view, isClick ? null : event.destination,
          isClick ? event.control : null, isClick ? event.subject ?? null : null);
        return true;
      } catch {
        missed += 1;
        return false;
      }
    },
    report: (days: number) => queries.report(days, missed),
    close() { closed = true; db.close(); },
  };
}
