import { randomUUID } from "node:crypto";
import { isListOf, isPositiveInteger, isRecord, isText } from "../audit/checkpoint-validation.mts";
import type { Checkpoint } from "../audit/contracts.mts";
import { scrubAuditText } from "../audit/redaction.mts";
import type { AccountAssignment } from "./codex/accounts/dispatch.mts";

type Target = {
  title: string;
  task: string;
  flowId?: string | undefined;
  batchId?: string;
  ticketId?: string;
  planVersion?: number;
  accountAssignment?: AccountAssignment;
};
type Outcome = "completed" | "failed" | "interrupted" | "needs-reconciliation";
type Session = Target & {
  id: string;
  status: "connecting" | "running" | "waiting" | Outcome;
  startedAt: number;
  connectedAt?: number;
  threadId?: string;
  model?: string;
  accountRef?: string;
  finishedAt?: number;
};
const recentLimit = 24;
const activeStates = ["connecting", "running", "waiting"];
const recentStates = ["completed", "failed", "interrupted", "needs-reconciliation"];
type DispatchMonitorState = { active: Session[]; recent: Session[] };
const stateId = "sessions";

function validStoredSession(value: unknown, states: readonly string[]) {
  return isRecord(value) && isText(value.id) && isText(value.title) && isText(value.task)
    && isText(value.status) && states.includes(value.status) && isPositiveInteger(value.startedAt)
    && [value.connectedAt, value.finishedAt, value.planVersion].every(item => item === undefined || isPositiveInteger(item))
    && [value.flowId, value.batchId, value.ticketId, value.threadId, value.model, value.accountRef]
      .every(item => item === undefined || isText(item))
    && (value.accountAssignment === undefined || isRecord(value.accountAssignment)
      && isText(value.accountAssignment.label) && isText(value.accountAssignment.reason)
      && (value.accountAssignment.plan === undefined || isText(value.accountAssignment.plan))
      && (value.accountAssignment.remaining === undefined || Number.isFinite(value.accountAssignment.remaining))
      && Number.isSafeInteger(value.accountAssignment.active) && isPositiveInteger(value.accountAssignment.capacity));
}

function invalidMonitorState(payload: unknown, { id }: { id: string }) {
  if (id !== stateId) return "id";
  if (!isRecord(payload)) return "payload";
  if (!isListOf(payload.active, item => validStoredSession(item, activeStates))) return "active";
  if (!isListOf(payload.recent, item => validStoredSession(item, recentStates))) return "recent";
}

const overviewLimit = 6;
const priority = { running: 0, queued: 1, blocked: 2, failed: 2, ready: 3, revoked: 3 };
type OverviewJob = {
  status: keyof typeof priority;
  queuedAt?: number | undefined;
  startedAt?: number | undefined;
  finishedAt?: number | undefined;
};

export function dispatchOverview<Local extends OverviewJob, Remote extends OverviewJob>(local: Local[], remote: Remote[]) {
  const recent = (job: OverviewJob) => job.finishedAt ?? job.startedAt ?? job.queuedAt ?? 0;
  // 本机按批次创建顺序返回，远端快照已经由新到旧。旧记录缺少时间时保持各自的顺序。
  return [...local.slice().reverse(), ...remote]
    .sort((a, b) => priority[a.status] - priority[b.status] || recent(b) - recent(a))
    .slice(0, overviewLimit);
}

export function createDispatchMonitor(host: string, now = Date.now, store?: Checkpoint<DispatchMonitorState>) {
  const active = new Map<string, Session>();
  const saved = store?.load(invalidMonitorState)[0];
  // 上次进程的活动记录只用于展示。没有终态回执时，保留开始信息并标为中断。
  const interrupted = (saved?.active ?? []).map(session => ({ ...session, status: "interrupted" as const }));
  const recent = [...interrupted, ...(saved?.recent ?? [])]
    .sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
    .slice(0, recentLimit);
  let dirty = interrupted.length > 0;

  function flush() {
    if (dirty && store?.save(stateId, { active: [...active.values()].map(storedSession), recent: recent.map(storedSession) })) {
      dirty = false;
    }
  }

  function changed() {
    if (!store) return;
    dirty = true;
    flush();
  }

  flush();
  return {
    begin(target: Target) {
      const session: Session = { ...target, title: scrubAuditText(target.title), task: scrubAuditText(target.task),
        id: randomUUID(), status: "connecting", startedAt: now() };
      active.set(session.id, session);
      changed();
      function updateIdentity(field: "model" | "accountRef", value: string) {
        if (!active.has(session.id)) return;
        // 同值也可能是上次保存失败后的首次重报，交给共享的脏标记决定是否重试。
        if (session[field] === value) return flush();
        session[field] = value;
        changed();
      }
      return {
        connected(threadId: string) {
          if (!active.has(session.id)) return;
          session.threadId = threadId;
          session.connectedAt = now();
          session.status = "running";
          changed();
        },
        model(model: string) { updateIdentity("model", model); },
        account(accountRef: string) { updateIdentity("accountRef", accountRef); },
        assignAccount(assignment: AccountAssignment) {
          if (!active.has(session.id)) return;
          session.accountAssignment = assignment;
          changed();
        },
        waiting(waiting: boolean) {
          if (!active.has(session.id) || !session.threadId) return;
          const status = waiting ? "waiting" : "running";
          if (session.status === status) return;
          session.status = status;
          changed();
        },
        finish(outcome: Outcome) {
          if (!active.delete(session.id)) return;
          session.status = outcome;
          session.finishedAt = now();
          recent.unshift(session);
          if (recent.length > recentLimit) recent.pop();
          changed();
        },
      };
    },
    snapshot() {
      flush();
      return {
        hosts: [{
          name: host,
          kind: "local",
          active: Array.from(active.values(), copySession),
          recent: recent.map(copySession),
        }],
        observedAt: now(),
      };
    },
  };
}

function copySession(session: Session): Session {
  return { ...session, ...(session.accountAssignment ? { accountAssignment: { ...session.accountAssignment } } : {}) };
}

function storedSession(session: Session): Session {
  const safe = copySession(session);
  if (safe.model) safe.model = scrubAuditText(safe.model);
  if (safe.accountRef) safe.accountRef = scrubAuditText(safe.accountRef);
  if (safe.threadId) safe.threadId = scrubAuditText(safe.threadId);
  const account = safe.accountAssignment;
  if (account) {
    account.label = scrubAuditText(account.label);
    account.reason = scrubAuditText(account.reason);
    if (account.plan) account.plan = scrubAuditText(account.plan);
  }
  return safe;
}

export type DispatchMonitor = ReturnType<typeof createDispatchMonitor>;
