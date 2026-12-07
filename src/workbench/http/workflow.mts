import { isWorkflowRequestId, maxArtifactTextLength, readPlanRevision } from "../../planning/conversation/flow.mts";
import type { WorkbenchHttpOptions } from "./options.mts";
import { jsonMetadataBudget, readJson, type WorkbenchRequest } from "./request.mts";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { Checkpoint } from "../../audit/contracts.mts";
import { qualitySourceFileBytes, qualitySourceGitTimeoutMs } from "../../config/runtime.mts";
import { deliveryPath } from "../../delivery/plan.mts";
import { validateTicketPlan } from "../../planning/tickets/validate.mts";
import type { BusinessEvent } from "../business-events.mts";

const execGit = promisify(execFile);

type TicketDraftInput = { id: string; files: string[]; criteria: string[]; dependsOn: string[] };
type DraftBatchInput = { revision: string; tickets: TicketDraftInput[] };
type StoredDraftBatch = {
  id: string;
  repository: string;
  owner: string;
  status: "pending-review";
  input: DraftBatchInput;
};

function isRevision(value: unknown): value is string {
  return typeof value === "string" && value.length === 40 && /^[a-f0-9]+$/i.test(value);
}

function isTicketId(value: unknown): value is string {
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
  const git = (args: string[]) => execGit("git", ["-C", repository, "--literal-pathspecs", ...args], {
    timeout: qualitySourceGitTimeoutMs(), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
  });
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
      const type = await git(["cat-file", "-t", revision]).catch(() => undefined);
      if (type?.stdout.trim() !== "commit") return error(422, "revision 须指向绑定仓库中的完整 Git 提交。");

      const paths = [...new Set(tickets.flatMap(ticket => ticket.files))];
      const tree = await git(["ls-tree", "--full-tree", "-z", "-l", revision, "--", ...paths]).catch(() => undefined);
      if (!tree) return error(503, "暂时无法核对工单源码。");
      const sizes = new Map<string, number>();
      for (const entry of tree.stdout.split("\0")) {
        const match = /^100(?:644|755) blob [a-f0-9]+ +(\d+)\t([^\0]+)$/.exec(entry);
        if (match?.[1] && match[2]) sizes.set(match[2], Number(match[1]));
      }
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

function allowTicketDrafts({ member, allowed, send }: WorkbenchRequest, action: string) {
  if (member) return allowed("implementer", action);
  send(403, { error: "请以实施成员身份登录。" });
  return false;
}

export function routeTicketDraftGet(context: WorkbenchRequest, drafts: WorkbenchHttpOptions["ticketDrafts"]) {
  const match = /^\/api\/ticket-drafts\/([^/]+)\/([^/]+)$/.exec(context.path);
  if (!match) return;
  if (!allowTicketDrafts(context, "ticket-draft.read")) return true;
  const { send, githubActor } = context;
  if (!drafts) return send(503, { error: "工单草稿需要持久化工作台。" });
  const [, revision, id] = match;
  if (!isRevision(revision) || !isTicketId(id)) return send(422, { error: "请提供完整的 revision 和有效的工单 ID。" });
  const result = drafts.get(githubActor, revision.toLowerCase(), id);
  return result ? send(200, result) : send(404, { error: "未找到该工单草稿。" });
}

type WorkflowRoutes = Pick<WorkbenchHttpOptions,
  "audit" | "codexLimit" | "demo" | "codex" | "flows" | "issuePlanning" | "issueAmendments" | "replanFeedback" | "planRevision" | "ticketDrafts"
> & { promptBodyBytes: number; promptMaxLength: number };

export async function routeWorkflowPost(context: WorkbenchRequest, options: WorkflowRoutes) {
  const { request, path, member, githubActor, allowed, send, state } = context;
  const { audit, codexLimit, demo, codex, flows, issuePlanning, issueAmendments, replanFeedback, planRevision, promptBodyBytes, promptMaxLength, ticketDrafts } = options;
  if (path === "/api/ticket-drafts") {
    if (!allowTicketDrafts(context, "ticket-draft.save")) return true;
    if (!ticketDrafts) return send(503, { error: "工单草稿需要持久化工作台。" });
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const result = await ticketDrafts.save(githubActor, body.value);
    return send(result.status, result.body);
  }
  if (path === "/api/workflows" || (codex && path === "/api/sessions")) {
    if (!allowed("implementer", "request.start")) return true;
    const body = await readJson(request, promptBodyBytes);
    if ("status" in body) return send(body.status, { error: body.error });
    const input = body.value as { prompt?: unknown; requestId?: unknown } | null;
    const prompt = input?.prompt;
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > promptMaxLength) {
      return send(422, { error: `请填写不超过 ${promptMaxLength} 字的需求。` });
    }
    if (path === "/api/workflows") {
      if (input && Object.hasOwn(input, "requestId")) {
        if (!isWorkflowRequestId(input.requestId)) return send(422, { error: "请提交有效的请求标识。" });
        if (!member) return send(403, { error: "请以工作台成员身份登录。" });
        const result = flows.admit(prompt, githubActor, input.requestId);
        if (result.status === 202) return send(202, result.receipt);
        return send(result.status, {
          error: result.status === 409 ? "该请求标识已用于不同的需求内容。" : "暂时无法保存需求。",
        });
      }
      const flow = !codex || codex.canBegin() ? flows.begin(prompt.trim(), codex ? githubActor : undefined) : undefined;
      if (flow === null) return send(503, { error: "暂时无法保存需求。" });
      return flow ? send(200, { ...state(), flowId: flow.id }) : send(409, {
        ...state(), error: "进行中的需求已达上限，请先处理待决策事项。",
      });
    }
    const status = codex?.begin(prompt.trim()) ?? 404;
    return send(status, status === 200 ? state() : {
      ...state(),
      error: status === 409 ? `已有 ${codexLimit} 条会话进行中。` : "无法启动 Codex 会话。",
    });
  }
  if (!codex && path === "/api/demo/reset") {
    audit.record({ kind: "demo.reset", details: { flowIds: flows.list().filter(flow => flow.status === "running").map(flow => flow.id) } });
    demo.reset();
    flows.reset();
    return send(200, state());
  }
  const resumeFlow = /^\/api\/workflows\/([a-f0-9-]+)\/resume$/.exec(path)?.[1];
  if (resumeFlow && codex) {
    if (!allowed("implementer", "flow.resume", resumeFlow)) return true;
    const flow = flows.list().find(item => item.id === resumeFlow);
    if (!flow) return send(404, { error: "需求对话不存在。" });
    const ownsReplan = !flow.replan || flow.requestedBy === githubActor;
    const status = ownsReplan && codex.canBegin() ? flows.resume(flow, githubActor) : 409;
    return status === 200 ? send(200, { ...state(), flowId: flow.id }) : send(status, {
      ...state(), error: status === 503 ? "暂时无法保存规划状态。" : "需求当前不可恢复，或进行中的会话已达上限。",
    });
  }
  const replanFlow = /^\/api\/workflows\/([a-f0-9-]+)\/replan$/.exec(path)?.[1];
  if (replanFlow && codex) {
    if (!allowed("implementer", "flow.replan", replanFlow)) return true;
    const flow = flows.list().find(item => item.id === replanFlow);
    const feedback = flow && replanFeedback(flow, githubActor, member);
    const status = flow && feedback && codex.canBegin() ? flows.replan(flow, feedback, githubActor) : flow ? 409 : 404;
    return status === 200 ? send(200, { ...state(), flowId: replanFlow }) : send(status, {
      ...state(), error: status === 503 ? "暂时无法保存重规划状态。" : "当前对话无法重新规划，请核对批次和授权状态。",
    });
  }
  const retrySelection = /^\/api\/workflows\/([a-f0-9-]+)\/github-selection\/retry$/.exec(path)?.[1];
  const amendmentFlow = /^\/api\/workflows\/([a-f0-9-]+)\/github-amendments$/.exec(path)?.[1];
  if (amendmentFlow && issueAmendments) {
    if (!allowed("implementer", "github.amendment.prepare", amendmentFlow)) return true;
    const flow = flows.list().find(item => item.id === amendmentFlow && item.requestedBy === githubActor);
    if (!flow) return send(404, { error: "需求对话不存在。" });
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const status = issueAmendments.submit(flow.id, githubActor, body.value);
    return send(status, status === 200 ? state() : { error: status === 422 ? "请固定原批次、失败尝试、两个源码版本、测试范围和验证步骤。"
      : status === 503 ? "暂时无法保存修订。" : "原工单或修订版本已变化，请核对原对话。" });
  }
  if (retrySelection && issuePlanning) {
    if (!allowed("implementer", "github.selection.retry", retrySelection)) return true;
    const flow = flows.list().find(item => item.id === retrySelection && item.requestedBy === githubActor);
    if (!flow) return send(404, { error: "需求对话不存在。" });
    return flows.retryIssueSelection(flow) ? send(200, state()) : send(409, { error: "当前选单无法重试。" });
  }
  const retryPublication = /^\/api\/workflows\/([a-f0-9-]+)\/github-publication\/resume$/.exec(path)?.[1];
  if (retryPublication && issuePlanning) {
    if (!allowed("implementer", "github.publication.resume", retryPublication)) return true;
    const flow = flows.list().find(item => item.id === retryPublication && item.requestedBy === githubActor);
    if (!flow) return send(404, { error: "需求对话不存在。" });
    const status = await issuePlanning.resumePublication(flow, githubActor);
    return status === 200 ? send(200, state()) : send(status, { ...state(), error: "GitHub 建单或认领回执仍待核对。" });
  }
  const revisionRoute = /^\/api\/workflows\/([a-f0-9-]+)\/(plan|prd)\/revise$/.exec(path);
  const revisionFlow = revisionRoute?.[1];
  if (revisionFlow) {
    const isPrd = revisionRoute?.[2] === "prd";
    const label = isPrd ? "PRD" : "开发计划";
    const target = planRevision(revisionFlow, isPrd ? "prd" : "development-plan", githubActor, member);
    if ("status" in target) return send(target.status, { error: target.error });
    const body = await readJson(request, jsonMetadataBudget + 6 * maxArtifactTextLength);
    if ("status" in body) return send(body.status, { error: body.error });
    const revision = readPlanRevision(body.value);
    if (!revision) return send(422, { error: `请填写有效版本和 1 到 ${maxArtifactTextLength} 字的${label}内容。` });
    const status = target.save(revision);
    return status === 200 ? send(200, state()) : send(status, {
      ...state(),
      error: status === 409 ? "文档或引用的 PRD 版本已变更，或当前批次仍在执行、待验收或已通过。"
        : status === 503 ? `暂时无法保存${label}。` : `${label}内容没有变化。`,
    });
  }
}
