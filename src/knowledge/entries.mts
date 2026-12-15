import { exactKeys } from "../integrity/fields.mts";

export type Draft = {
  repo: string; issue: number; pull: number; head: string; packetId: string;
  summary: string; criteria: readonly { criterion: string; summary: string }[];
};
export type Content = { title: string; category: string; body: string };
export type Entry = Content & {
  id: string; version: number; source: string; status: "pending" | "approved" | "rejected" | "withdrawn";
  author: "owner" | "souflow"; reason: string; at: Date;
};
export type Command = { id: string; version: number } & (
  | { action: "create" | "revise"; content: Content; reason: string }
  | { action: "approve" | "reject" | "withdraw" });

const manualId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const receiptId = /^[a-f0-9]{64}$/;
export const isEntryId = (value: unknown): value is string =>
  typeof value === "string" && (manualId.test(value) || receiptId.test(value));
const text = (value: unknown, limit: number): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= limit && !/[\uD800-\uDFFF]/u.test(value) && !value.includes("\0");

export function parseCommand(value: unknown): Command | undefined {
  if (!value || typeof value !== "object" || !("action" in value) || !("id" in value) || !isEntryId(value.id)
    || !("version" in value) || typeof value.version !== "number" || !Number.isSafeInteger(value.version)) return;
  const { action, id, version } = value;
  const fields = ["action", "id", "version"];
  if (action === "create" ? version !== 0 || !manualId.test(id) : version < 1) return;
  if (action === "approve" || action === "withdraw" || action === "reject") {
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
  const { action, id, version } = command;
  if (version !== (current?.version ?? 0)) return;
  if (action === "create" || action === "revise") {
    return { id, ...command.content, source: current?.source ?? command.reason, reason: command.reason, status: "pending", author: "owner" };
  }
  if (!current || (action === "withdraw" ? current.status !== "approved" : current.status !== "pending")) return;
  const decision = {
    approve: { status: "approved", reason: "本人批准" },
    reject: { status: "rejected", reason: "本人退回" },
    withdraw: { status: "withdrawn", reason: "本人撤回" },
  } as const;
  return { ...current, ...decision[action], author: "owner" };
}

export const isCurrent = (id: string, sources: ReadonlySet<string>) => manualId.test(id) || sources.has(id);
