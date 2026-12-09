import { isWorkflowRequestId } from "../../planning/conversation/checkpoint.mts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Checkpoint } from "../../audit/contracts.mts";
import { qualitySourceFileBytes } from "../../config/runtime.mts";
import { readTicketFiles } from "../../connections/git/ticket-files.mts";
import { deliveryPath } from "../../delivery/plan.mts";
import { validateTicketPlan } from "../../planning/tickets/validate.mts";
import type { BusinessEvent } from "../business-events.mts";

type TicketDraftInput = { id: string; files: string[]; criteria: string[]; dependsOn: string[] };
type DraftBatchInput = { revision: string; tickets: TicketDraftInput[] };
type StoredDraftBatch = {
  id: string;
  repository: string;
  owner: string;
  status: "pending-review";
  input: DraftBatchInput;
};

export function isRevision(value: unknown): value is string {
  return typeof value === "string" && value.length === 40 && /^[a-f0-9]+$/i.test(value);
}

export function isTicketId(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value);
}

function draftObject(value: unknown, fields: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) return;
  return value as Record<string, unknown>;
}

function textList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string" && item.trim().length > 0);
}

function numberedTickets(tickets: readonly TicketDraftInput[]) {
  let ordinal = 0;
  return tickets.map(ticket => ({
    ...ticket,
    criteria: ticket.criteria.map(text => ({ id: String(++ordinal), text })),
  }));
}

function readDraftBatch(value: unknown): DraftBatchInput | { error: string } {
  const batch = draftObject(value, ["revision", "tickets"]);
  if (!batch) return { error: "批次只接受 revision 和 tickets 字段。" };
  if (!isRevision(batch.revision)) return { error: "revision 须为完整的 40 位 Git 提交。" };
  if (!Array.isArray(batch.tickets) || !batch.tickets.length) return { error: "tickets 须为非空工单列表。" };
  const tickets: TicketDraftInput[] = [];
  for (const [index, entry] of batch.tickets.entries()) {
    const ticket = draftObject(entry, ["id", "files", "criteria", "dependsOn"]);
    if (!ticket) return { error: `tickets[${index}] 只接受 id、files、criteria 和 dependsOn 字段。` };
    const { id, files, criteria, dependsOn } = ticket;
    if (!isTicketId(id)) return { error: `tickets[${index}].id 无效。` };
    if (!textList(files) || !files.length) return { error: `工单 ${id} 的 files 须为非空路径列表。` };
    for (const path of files) {
      if (path.trim() !== path || !deliveryPath.test(path) || path.split("/").some(part => !part || part.startsWith("."))) {
        return { error: `工单 ${id} 的 files 路径 ${JSON.stringify(path)} 超出允许的编辑范围。` };
      }
    }
    if (!textList(criteria) || !criteria.length) return { error: `工单 ${id} 的 criteria 须为非空验收条件列表。` };
    if (!textList(dependsOn) || !dependsOn.every(isTicketId)) return { error: `工单 ${id} 的 dependsOn 须为工单 ID 列表。` };
    tickets.push({ id, files, criteria, dependsOn });
  }
  const plan = numberedTickets(tickets).map(({ id, criteria, dependsOn }) => ({ id, dependsOn, criteria: criteria.map(item => item.id) }));
  const errors = validateTicketPlan(plan.flatMap(ticket => ticket.criteria), plan);
  if (errors.length) return { error: `工单 id 或 dependsOn 校验失败（${errors.join("、")}）。` };
  return { revision: batch.revision.toLowerCase(), tickets };
}

function draftContents({ revision, tickets }: DraftBatchInput) {
  return JSON.stringify([revision, tickets.map(({ id, files, criteria, dependsOn }) => [id, files, criteria, dependsOn])]);
}

function draftReceipt(batch: StoredDraftBatch) {
  return {
    batchId: batch.id, owner: batch.owner, revision: batch.input.revision,
    tickets: numberedTickets(batch.input.tickets).map(ticket => ({ ...ticket, status: batch.status })),
  };
}

export function createTicketDrafts(workspace: string, store: Checkpoint<StoredDraftBatch, BusinessEvent>) {
  const repository = resolve(workspace);
  const index = new Map<string, StoredDraftBatch>();
  const byId = new Map<string, StoredDraftBatch>();
  const key = (owner: string, revision: string, id: string) => JSON.stringify([repository, owner, revision, id]);
  const remember = (batch: StoredDraftBatch) => {
    byId.set(batch.id, batch);
    for (const ticket of batch.input.tickets) index.set(key(batch.owner, batch.input.revision, ticket.id), batch);
  };
  const batches = store.load((value, location) => {
    const batch = value as Partial<StoredDraftBatch>;
    if (batch.id !== location.id || !isWorkflowRequestId(batch.id)) return "id";
    if (batch.repository !== repository) return "repository";
    if (typeof batch.owner !== "string" || batch.owner === "reviewer" || !/^[a-z][a-z0-9_-]{0,31}$/.test(batch.owner)) return "owner";
    if (batch.status !== "pending-review") return "status";
    const input = readDraftBatch(batch.input);
    if ("error" in input || input.revision !== batch.input?.revision) return "input";
  });
  for (const batch of batches) {
    if (batch.input.tickets.some(ticket => index.has(key(batch.owner, batch.input.revision, ticket.id)))) {
      throw Error(`无法恢复重复的工单草稿索引。批次 ${batch.id}`);
    }
    remember(batch);
  }
  const error = (status: number, message: string) => ({ status, body: { error: message } });

  return {
    batch(owner: string, id: string) {
      const batch = byId.get(id);
      return batch?.owner === owner ? draftReceipt(batch) : undefined;
    },
    get(owner: string, revision: string, id: string) {
      const batch = index.get(key(owner, revision, id));
      if (!batch) return;
      const { tickets, ...receipt } = draftReceipt(batch);
      return { ...receipt, ticket: tickets.find(ticket => ticket.id === id) };
    },
    async save(owner: string, value: unknown) {
      const input = readDraftBatch(value);
      if ("error" in input) return error(422, input.error);
      const { revision, tickets } = input;
      const paths = [...new Set(tickets.flatMap(ticket => ticket.files))];
      const files = await readTicketFiles(repository, revision, paths);
      if (files.kind === "invalid-revision") return error(422, "revision 须指向绑定仓库中的完整 Git 提交。");
      if (files.kind === "unreadable") return error(503, "暂时无法核对工单源码。");
      const { sizes } = files;
      const fileLimit = qualitySourceFileBytes();
      for (const ticket of tickets) {
        for (const path of ticket.files) {
          const size = sizes.get(path);
          if (size === undefined || size > fileLimit) {
            return error(422, `工单 ${ticket.id} 的 files 路径 ${JSON.stringify(path)} 须指向该提交中未超限的普通文件。`);
          }
        }
      }

      // Git 返回后同步检查索引并提交，确保并发请求看见已成功持久化的批次。
      const overlap = tickets.map(ticket => index.get(key(owner, revision, ticket.id))).find(batch => batch !== undefined);
      if (overlap) {
        if (draftContents(overlap.input) !== draftContents(input)) return error(409, "批次与已保存的工单草稿冲突。");
        return { status: 200, body: draftReceipt(overlap) };
      }
      const batch: StoredDraftBatch = { id: randomUUID(), repository, owner, status: "pending-review", input };
      if (!store.save(batch.id, batch)) return error(503, "暂时无法保存工单草稿。");
      remember(batch);
      return { status: 200, body: draftReceipt(batch) };
    },
  };
}
