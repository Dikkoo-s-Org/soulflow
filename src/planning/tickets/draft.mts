import { maxAcceptanceCriteria } from "./quality/policy.mts";
import { TicketValidationError } from "./errors.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { dispatchTicketOutputBytes } from "../../config/runtime.mts";
import { deliveryPlanMaxFiles, validateCreateFiles } from "../../delivery/plan.mts";
import { currentDevelopmentPlan, type Flow } from "../conversation/flow.mts";
import { batchAcceptanceSchema, readVerification, verificationSchema, type Verification } from "./quality/acceptance.mts";
import type { QualityTicket } from "./quality/packet.mts";
import { readTicketDelivery, ticketDeliverySchema, type TicketDelivery, validateDeliveryOrder } from "./delivery.mts";
import { ancestorsOf, type TicketDraft, validateTicketPlan } from "./validate.mts";

export const minEditPaths = 1;
const localCodeMaxEditPaths = 4;
export const maxEditPaths = (github: boolean) => github ? deliveryPlanMaxFiles : localCodeMaxEditPaths;
const string = { type: "string" };
const strings = { type: "array", items: string };

export type DispatchKind = "report" | "code";
export type CreateFilesPolicy = Pick<Parameters<typeof validateCreateFiles>[0], "isAllowed" | "maxFiles">;

function allowsCreateFiles(kind: DispatchKind, github: boolean,
  policy?: Partial<CreateFilesPolicy>): policy is CreateFilesPolicy {
  return kind === "code" && github && typeof policy?.isAllowed === "function"
    && typeof policy.maxFiles === "number" && Number.isSafeInteger(policy.maxFiles) && policy.maxFiles >= 0;
}
type Difficulty = "routine" | "advanced";
type ModelRoute = { difficulty: Difficulty; reason: string; requestedModel: string };
export type ModelRouting = Record<Difficulty, string>;
export type Ticket = TicketDraft & { title: string; instructions: string; sources: readonly string[]; editPaths?: readonly string[];
  createFiles?: readonly string[]; validation?: readonly Verification[]; modelRoute?: ModelRoute; delivery?: TicketDelivery };

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function parse(text: string | undefined) {
  try { return text ? object(JSON.parse(text)) : undefined; } catch { return undefined; }
}

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && !!value.trim();
}

const maxTicketDependencies = 24;
function identifiers(value: unknown, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= limit && value.every(id => typeof id === "string" && /^[A-Z][A-Z0-9-]{0,23}$/.test(id));
}

export function ticketSchema(kind: DispatchKind, routeModels: boolean, review: boolean, github: boolean,
  createPolicy?: Partial<CreateFilesPolicy>) {
  const properties = {
    id: string, title: string, instructions: string, criteria: strings, dependsOn: strings, sources: strings,
    ...(kind === "code" ? { editPaths: { ...strings, minItems: minEditPaths, maxItems: maxEditPaths(github) } } : {}),
    ...(allowsCreateFiles(kind, github, createPolicy) ? { createFiles: { ...strings, maxItems: createPolicy.maxFiles } } : {}),
    ...(review ? { validation: verificationSchema } : {}),
    ...(github ? { delivery: ticketDeliverySchema } : {}),
    ...(routeModels ? { difficulty: { type: "string", enum: ["routine", "advanced"] }, routingReason: string } : {}),
  };
  return {
    type: "object", additionalProperties: false, required: github ? ["tickets", "batchAcceptance"] : ["tickets"],
    properties: { tickets: { type: "array", items: {
      type: "object", additionalProperties: false, required: Object.keys(properties), properties,
    } }, ...(github ? { batchAcceptance: batchAcceptanceSchema } : {}) },
  };
}

export class RetryableTicketDraftError extends TicketValidationError {}

export function assertTicketOutputSize(bytes: number, maxBytes: number) {
  if (bytes > maxBytes) throw new TicketValidationError(`工单校验未通过：返回的工单方案超过传输字节上限（${bytes} / ${maxBytes} 字节）。`);
}

export function readDispatchTickets(text: string | undefined, criteria: readonly string[], evidence: ReadonlySet<string>,
  kind: DispatchKind = "report", routing?: ModelRouting, review = false, ticketOutputMaxBytes = dispatchTicketOutputBytes(),
  github = false, editable = evidence, outsideTickets = new Set<string>(),
  createPolicy?: Partial<CreateFilesPolicy>): Ticket[] {
  if (text) assertTicketOutputSize(Buffer.byteLength(text), ticketOutputMaxBytes);
  const candidates = parse(text)?.tickets;
  if (!Array.isArray(candidates)) throw new TicketValidationError("返回的工单结构无效。");
  const policy = allowsCreateFiles(kind, github, createPolicy) ? createPolicy : undefined;
  const creationRequests = new Map<string, unknown>();
  const tickets = candidates.map(candidate => {
    const item = object(candidate);
    if (!item || typeof item.id !== "string" || !identifiers([item.id], 1)) throw new TicketValidationError("返回的工单 ID 无效。");
    if (!boundedText(item.title, 100) || !boundedText(item.instructions, 2000)) throw new TicketValidationError("返回的工单标题或说明无效。");
    if (!identifiers(item.criteria, maxAcceptanceCriteria) || !identifiers(item.dependsOn, maxTicketDependencies)) throw new TicketValidationError("返回的工单验收引用或依赖 ID 无效。");
    const sources = item.sources;
    if (!Array.isArray(sources) || sources.length > 4 || new Set(sources).size !== sources.length
      || (kind === "report" && !sources.length && !item.dependsOn.length)
      || !sources.every(path => typeof path === "string" && evidence.has(path))) {
      if (github) {
        throw new RetryableTicketDraftError(`工单校验未通过：${item.id} 的 sources 只能从冻结版本的 availableSources 逐字选取最多 4 个不同路径，无资料时填空数组。`);
      }
      throw new TicketValidationError("工单校验未通过（资料必须引用冻结版本中的普通文件或前置报告）。");
    }
    const ticket: Ticket = { id: item.id, title: item.title, instructions: item.instructions, criteria: item.criteria, dependsOn: item.dependsOn, sources };
    if (review) ticket.validation = readVerification(item.validation, ticket.criteria, ticket.id, criteria);
    if (github) ticket.delivery = readTicketDelivery(item.delivery, ticket.id, ticket.dependsOn);
    if (routing) {
      const { difficulty, routingReason } = item;
      if ((difficulty !== "routine" && difficulty !== "advanced") || !boundedText(routingReason, 240)) {
        throw new TicketValidationError("返回的工单缺少有效的任务难度或理由。");
      }
      ticket.modelRoute = { difficulty, reason: scrubAuditText(routingReason), requestedModel: routing[difficulty] };
    }
    // 未开放的入口仍兼容旧草稿的空清单，报告工单也必须先检查该字段。
    if (!policy && item.createFiles !== undefined && (!Array.isArray(item.createFiles) || item.createFiles.length !== 0)) {
      throw new TicketValidationError("工单校验未通过（当前入口未获准提交新建文件清单）。");
    }
    if (kind === "report") return ticket;
    const paths = item.editPaths;
    const limit = maxEditPaths(github);
    if (!Array.isArray(paths) || paths.length < minEditPaths || paths.length > limit) {
      throw new TicketValidationError(`工单校验未通过（代码工单必须列出 ${minEditPaths} 到 ${limit} 个编辑文件）。`);
    }
    const approvedPaths = new Set<string>();
    for (const path of paths) {
      if (typeof path !== "string" || !editable.has(path) || path.split("/").some(part => part.startsWith(".")) || approvedPaths.has(path.toLowerCase())) {
        throw new TicketValidationError("工单校验未通过（编辑文件必须来自冻结的仓库，且不能被重复分配）。");
      }
      approvedPaths.add(path.toLowerCase());
    }
    if (policy && item.createFiles !== undefined) creationRequests.set(ticket.id, item.createFiles);
    return { ...ticket, editPaths: paths };
  });
  const errors = validateTicketPlan(criteria.filter(criterion => !outsideTickets.has(criterion)), tickets);
  if (errors.length) {
    const message = `工单校验未通过（${errors.join("，")}）。`;
    if (github && errors.every(error => /^(missing-criteria|uncovered|unknown-criterion):/.test(error))) {
      throw new RetryableTicketDraftError(`${message} 每张新工单须填写它能独立验证的验收编号及步骤。一个编号可以由多张新工单各验证一部分，但不能同时归到新工单和另行验收。支持性改动可以并入交付该用户结果的工单，原计划验收条件必须完整保留。`);
    }
    throw new TicketValidationError(message);
  }
  if (github) {
    validateDeliveryOrder(tickets);
    const owners = new Map<string, string>();
    for (const ticket of tickets) {
      for (const path of ticket.editPaths ?? []) {
        const key = path.toLowerCase();
        const owner = owners.get(key);
        if (owner) {
          throw new RetryableTicketDraftError(
            `工单校验未通过：编辑文件重复分配。${path} 同时分给了 ${owner} 和 ${ticket.id}。整批 GitHub 工单（含串行工单）的编辑路径必须互斥。把该文件分给一个工单，让其他工单复用它交付的接口，并保留各自的验收与真实依赖。不得移除原计划验收项或添加冻结清单外的文件。`,
          );
        }
        owners.set(key, ticket.id);
      }
    }
    if (policy && creationRequests.size) {
      // 无论工单依赖和返回顺序如何，新建路径都要避开本批所有已用路径。
      const files = [...owners.keys()];
      const sourcePaths = tickets.flatMap(ticket => ticket.sources);
      for (const ticket of tickets) {
        const createFiles = validateCreateFiles({
          createFiles: creationRequests.get(ticket.id), files, sourcePaths,
          isAllowed: path => policy.isAllowed(path), maxFiles: policy.maxFiles,
        });
        if (!createFiles.length) continue;
        ticket.createFiles = createFiles;
        files.push(...createFiles);
      }
    }
  } else if (kind === "code") {
    const byId = new Map(tickets.map(ticket => [ticket.id, ticket]));
    const ancestry = new Map(tickets.map(ticket => [ticket.id, ancestorsOf(ticket, byId)]));
    for (const [index, ticket] of tickets.entries()) {
      const paths = new Set(ticket.editPaths?.map(path => path.toLowerCase()));
      for (const earlier of tickets.slice(0, index)) {
        if (earlier.editPaths?.some(path => paths.has(path.toLowerCase()))
          && !ancestry.get(earlier.id)?.includes(ticket) && !ancestry.get(ticket.id)?.includes(earlier)) {
          throw new TicketValidationError("工单校验未通过（可并行执行的工单不能重复分配编辑文件）。");
        }
      }
    }
  }
  return tickets;
}


export function qualityTickets(jobs: readonly Ticket[]): QualityTicket[] {
  return jobs.map(job => ({ id: job.id, title: scrubAuditText(job.title), instructions: scrubAuditText(job.instructions),
    criteria: job.criteria, dependsOn: job.dependsOn, sources: job.sources, validation: job.validation ?? [], paths: job.editPaths ?? [],
    ...(job.createFiles?.length ? { createFiles: job.createFiles } : {}),
    ...(job.delivery ? { delivery: job.delivery } : {}) }));
}

export function planFor(flow: Flow) {
  if (flow.status !== "ready") return;
  const artifacts = flow.outputs.flatMap(output => output.artifacts);
  const plan = currentDevelopmentPlan(flow);
  const criteria = artifacts.find(artifact => artifact.kind === "requirements")?.sections.find(section => section.title === "验收条件")?.text;
  if (plan && criteria) return { plan, criteria };
}
