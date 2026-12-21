import { exactKeys } from "../integrity/fields.mts";
import { gitSha1Pattern } from "../connections/git/object-id.mts";
import { qualitySourcePath } from "../connections/git/sources.mts";
import { sha256HexPattern } from "../integrity/sha256.mts";
import { uuidPattern } from "../audit/checkpoint-validation.mts";

export type Draft = {
  repo: string; issue: number; pull: number; head: string; packetId: string;
  summary: string; criteria: readonly { criterion: string; summary: string }[];
};
export type Content = { title: string; category: string; body: string };
export type Entry = Content & {
  id: string; version: number; source: string; status: "pending" | "approved" | "rejected" | "withdrawn";
  author: "owner" | "souflow"; reason: string; at: Date;
};
export type ResearchPath = { revision: string; path: string };
export type ResearchPermission = ResearchPath & { id: string; version: number; repositoryId: string };
export type PlanningPermission = ResearchPermission & { generation: number; action: "authorize" | "revoke" };
export type PlanningCommand = { id: string; version: number; generation: number } & (
  | { action: "authorize-planning"; reference: ResearchPath }
  | { action: "revoke-planning" });
export type PlanningUseScope = { flowId: string; attemptId: string; phase: string; artifactId: string; artifactVersion: number };
export type PlanningUseEvent = {
  state: "matched" | "sent" | "skipped" | "adopted" | "discarded" | "unknown";
  reason?: "no-match" | "lookup-failed" | "encoder-unavailable" | "encoding-failed" | "ranking-failed" | "timeout-or-cancelled"
    | "project-mismatch" | "public-identity-unverified" | "permission-changed" | "already-frozen" | "duplicate-path"
    | "source-unavailable" | "source-unrelated" | "budget" | "handoff-unavailable" | "handoff-receipt-failed"
    | "missing-receipt" | "not-referenced" | "unmatched-receipt" | "invalid-evidence"
    | "irrelevant" | "conflicting" | "insufficient";
  revision?: string;
  path?: string;
  planLine?: number;
  sourceLine?: number;
  at?: string;
};
export type Command = PlanningCommand | ({ id: string; version: number } & (
  | { action: "create" | "revise"; content: Content; reason: string }
  | { action: "agent-review"; decision: "approve" | "reject"; reason: string }
  | { action: "authorize"; reference: ResearchPath }
  | { action: "approve" | "reject" | "withdraw" | "revoke" }));

const manualId = (value: string) => uuidPattern.test(value) && value[14] === "4" && /[89ab]/.test(value.charAt(19));
export const isEntryId = (value: unknown): value is string =>
  typeof value === "string" && (manualId(value) || sha256HexPattern.test(value));
const text = (value: unknown, limit: number): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= limit && !/[\uD800-\uDFFF]/u.test(value) && !value.includes("\0");

export function parseCommand(value: unknown): Command | undefined {
  if (!value || typeof value !== "object" || !("action" in value) || !("id" in value) || !isEntryId(value.id)
    || !("version" in value) || typeof value.version !== "number" || !Number.isSafeInteger(value.version)) return;
  const { action, id, version } = value;
  const fields = ["action", "id", "version"];
  if (action === "create" ? version !== 0 || !manualId(id) : version < 1) return;
  if (action === "agent-review") {
    if (!exactKeys(value, [...fields, "decision", "reason"]) || !("decision" in value)
      || (value.decision !== "approve" && value.decision !== "reject")
      || !("reason" in value) || !text(value.reason, 220) || /[\r\n\u2028\u2029]/u.test(value.reason)) return;
    return { action, id, version, decision: value.decision, reason: value.reason.trim() };
  }
  if (action === "revoke-planning") {
    return exactKeys(value, [...fields, "generation"]) && "generation" in value
      && typeof value.generation === "number" && Number.isSafeInteger(value.generation) && value.generation > 0
      ? { action, id, version, generation: value.generation } : undefined;
  }
  if (action === "authorize" || action === "authorize-planning") {
    const keys = [...fields, "revision", "path", "confirmed"];
    if (action === "authorize-planning") keys.push("generation");
    if (!exactKeys(value, keys)
      || !("confirmed" in value) || value.confirmed !== true
      || !("revision" in value) || typeof value.revision !== "string" || !gitSha1Pattern.test(value.revision)
      || !("path" in value) || typeof value.path !== "string" || !qualitySourcePath(value.path)
      || !value.path.split("/").every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part))) return;
    const reference = { revision: value.revision, path: value.path };
    if (action === "authorize") return { action, id, version, reference };
    if (!("generation" in value) || typeof value.generation !== "number"
      || !Number.isSafeInteger(value.generation) || value.generation < 0) return;
    return { action, id, version, generation: value.generation, reference };
  }
  if (action === "approve" || action === "withdraw" || action === "reject" || action === "revoke") {
    return exactKeys(value, fields) ? { action, id, version } : undefined;
  }
  if ((action !== "create" && action !== "revise") || !exactKeys(value, [...fields, "content", "reason"])
    || !("reason" in value) || !text(value.reason, 240) || !("content" in value)) return;
  const content = value.content;
  if (!content || typeof content !== "object" || !exactKeys(content, ["title", "category", "body"])
    || !("title" in content) || !text(content.title, 120) || !("category" in content) || !text(content.category, 40)
    || !("body" in content) || !text(content.body, 6000)) return;
  return { action, id, version, reason: value.reason.trim(),
    content: { title: content.title.trim(), category: content.category.trim(), body: content.body.trim() } };
}

export type Snapshot = Omit<Entry, "at" | "version">;

export function projectDraft(draft: Draft): Snapshot {
  const summary = [draft.summary, ...draft.criteria.map(item => `${item.criterion} · ${item.summary}`)].join("\n");
  const body = summary.length <= 6000 ? summary : `${summary.slice(0, 5980).replace(/[\uD800-\uDBFF]$/, "")}\n…摘要过长，请核对原回执`;
  return {
    id: draft.packetId, source: `Issue #${draft.issue} · PR #${draft.pull} · ${draft.head}`,
    title: `工单 #${draft.issue} 的交付经验`, category: "交付复核",
    body,
    status: "pending", author: "souflow", reason: "根据当前双审摘要整理，待本人核对",
  };
}

export function nextEntry(command: Command, current?: Entry): Snapshot | undefined {
  if ("generation" in command) return;
  const { action, id, version } = command;
  if (version !== (current?.version ?? 0)) return;
  if (action === "create" || action === "revise") {
    return { id, ...command.content, source: current?.source ?? command.reason, reason: command.reason, status: "pending", author: "owner" };
  }
  const requiredStatus = action === "withdraw" || action === "authorize" || action === "revoke" ? "approved" : "pending";
  if (!current || current.status !== requiredStatus) return;
  if (action === "agent-review") {
    const approved = command.decision === "approve";
    return { ...current, status: approved ? "approved" : "rejected", author: "souflow",
      reason: (approved ? "Agent 代审通过 · " : "Agent 代审退回 · ") + command.reason };
  }
  const decision = {
    authorize: { status: "approved", reason: "本人授权在调研中引用公开源码" },
    revoke: { status: "approved", reason: "本人撤销调研引用许可" },
    approve: { status: "approved", reason: "本人批准" },
    reject: { status: "rejected", reason: "本人退回" },
    withdraw: { status: "withdrawn", reason: "本人撤回" },
  } as const;
  return { ...current, ...decision[action], author: "owner" };
}

export const isCurrent = (id: string, sources: ReadonlySet<string>) => manualId(id) || sources.has(id);
