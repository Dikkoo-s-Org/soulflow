import { maxAcceptanceCriteria } from "./policy.mts";
import { gitObjectIdPattern } from "../../../connections/git/object-id.mts";
import { TicketValidationError } from "../errors.mts";
import { sha256Hex } from "../../../integrity/sha256.mts";
import type { Flow } from "../../conversation/state.mts";
import { directPlanCurrent } from "../../conversation/phase-io.mts";
import { briefCurrent, goalRequirements, usesBrief } from "../../conversation/goal.mts";
import { ticketDeliveryLines, type TicketDelivery } from "../delivery.mts";
import { type TicketDraft, validateTicketPlan } from "../validate.mts";
import { acceptanceCriteria, readBatchAcceptance, readVerification, type BatchAcceptance, type Verification } from "./acceptance.mts";
import type { Finding } from "./finding.mts";

const kinds = ["research", "requirements", "technology", "prd", "development-plan"] as const;
const requiredUpstream = {
  research: ["request"], requirements: ["research"], technology: ["requirements"], prd: ["requirements"],
  "development-plan": ["prd", "technology"],
} as const;

export type QualityTicket = TicketDraft & {
  title: string; instructions: string; validation: readonly Verification[]; paths: readonly string[];
  createFiles?: readonly string[];
  sources?: readonly string[]; issue?: { revision: string; text: string }; delivery?: TicketDelivery;
};
export type PlannedTicket = QualityTicket & { delivery: TicketDelivery };
export type PlannedTicketBatch = { tickets: PlannedTicket[]; batchAcceptance: BatchAcceptance[] };
export type DraftCorrection = { findings: string; tickets: readonly QualityTicket[]; batchAcceptance: readonly BatchAcceptance[] };

function planningDocuments(flow: Flow) {
  if (flow.status !== "ready" || flow.source.kind !== "request" || !flow.source.id || !Number.isSafeInteger(flow.source.version) || flow.source.version < 1
    || flow.source.upstream.length || !flow.prompt.trim()) throw new TicketValidationError("工单校验未通过：缺少有效原始需求。");
  const artifacts = flow.outputs.flatMap(output => output.artifacts);
  if (flow.goal || flow.planning?.route === "goal") {
    const basis = goalRequirements(flow);
    if (!basis) throw new TicketValidationError("工单校验未通过：委托、验收或冻结版本已变化。");
    return { source: flow.source, request: flow.prompt, clarifications: flow.clarifications,
      documents: [...artifacts, basis], criteria: acceptanceCriteria(flow), project: flow.project, goal: flow.goal };
  }
  if (flow.direct) {
    if (!directPlanCurrent(flow) || flow.direct.blocked || !flow.direct.material) {
      throw new TicketValidationError("工单校验未通过：原始开发依据或冻结版本已变化。");
    }
    return { source: flow.source, request: flow.prompt, clarifications: flow.clarifications,
      documents: artifacts, criteria: acceptanceCriteria(flow), project: flow.project, direct: flow.direct };
  }
  const byKind = new Map<string, { id: string; version: number }>([["request", flow.source]]);
  const ids = new Set([flow.source.id]);
  const brief = usesBrief(flow.planning);
  if ((brief || flow.brief) && !briefCurrent(flow)) throw new TicketValidationError("工单校验未通过：交付依据已变化。");
  const required = brief ? kinds.filter(kind => kind === "research" || kind === "requirements"
    || kind === "technology" && flow.planning?.route === "delivery-design") : kinds;
  const documents = required.map(kind => {
    const found = artifacts.filter(item => item.kind === kind);
    const artifact = found[0];
    const upstream = requiredUpstream[kind].map(input => byKind.get(input));
    if (found.length !== 1 || !artifact || !artifact.id || ids.has(artifact.id) || !Number.isSafeInteger(artifact.version)
      || artifact.version < 1 || !artifact.sections.length || artifact.sections.some(section => !section.text.trim())
      || artifact.upstream.length !== upstream.length
      || upstream.some(parent => !parent || artifact.upstream.filter(item => item.id === parent.id && item.version === parent.version).length !== 1)) {
      throw new TicketValidationError(`工单校验未通过：${kind} 的当前版本、正文或上游引用不完整。`);
    }
    byKind.set(kind, artifact);
    ids.add(artifact.id);
    return artifact;
  });
  const drafts = artifacts.filter(item => item.kind === "ticket-drafts");
  const plan = byKind.get("development-plan");
  if (drafts.length > 1 || drafts.some(draft => !draft.id || ids.has(draft.id) || !Number.isSafeInteger(draft.version) || draft.version < 1
    || draft.upstream.length !== 1 || draft.upstream[0]?.id !== plan?.id || draft.upstream[0]?.version !== plan?.version)) {
    throw new TicketValidationError("工单校验未通过：草稿引用的开发计划已经变化。");
  }
  return { source: flow.source, request: flow.prompt, clarifications: flow.clarifications, documents: [...documents, ...drafts],
    criteria: acceptanceCriteria(flow), project: flow.project, ...(brief ? { sourceSha256: flow.brief?.sourceSha256 } : {}) };
}

export function planningDigest(flow: Flow) {
  try { return sha256Hex(JSON.stringify(planningDocuments(flow))); } catch { return undefined; }
}

export function qualityPacket(flow: Flow, revision: string, id: string, tickets: readonly QualityTicket[],
  sources: Readonly<Record<string, string>> = {}, batchAcceptance: readonly BatchAcceptance[] = []) {
  const planning = planningDocuments(flow);
  const criteria = planning.criteria.map(item => item.id);
  const direct = flow.direct;
  if (direct?.material) {
    const material = direct.material;
    const outside = tickets.some(ticket => [...ticket.paths, ...(ticket.createFiles ?? [])]
      .some(path => !material.paths.includes(path)));
    if (outside || (direct.issue !== undefined && (tickets.length !== 1 || tickets[0]?.id !== String(direct.issue)
      || tickets[0]?.issue?.revision !== direct.issueRevision || batchAcceptance.length))) {
      throw new TicketValidationError("工单校验未通过：工单或文件超出原始开发依据的范围。");
    }
  }
  const accepted = readBatchAcceptance(batchAcceptance, flow, criteria);
  const outsideTickets = new Set(accepted.map(item => item.criterion));
  const errors = validateTicketPlan(criteria.filter(item => !outsideTickets.has(item)), tickets);
  if (errors.length || planning.criteria.length > maxAcceptanceCriteria || !gitObjectIdPattern.test(revision)
    || (flow.project?.repository && flow.project.repository.revision !== revision)) {
    throw new TicketValidationError(`工单校验未通过：${errors.join("、") || "验收项或仓库版本不匹配"}。`);
  }
  for (const ticket of tickets) readVerification(ticket.validation, ticket.criteria, ticket.id);
  // 批次中的结构工单引用当前计划，即使改版后旧的文字草稿已移入历史。
  const references = Object.fromEntries([
    ["request", planning.request],
    ...(planning.clarifications ?? []).map(({ cardId, questionId, question, answer }) =>
      [`clarification:${cardId}:${questionId}`, `${question}\n${answer}`]),
    ...planning.documents.map(artifact => [artifact.kind, artifact.sections.map(section => section.text).join("\n")]),
    ...planning.criteria.map(({ id, text }) => [`criterion:${id}`, text]),
    ...(planning.project?.relatedIssues ?? []).flatMap(issue => issue.status === "read"
      ? [[`github:issue:${issue.number}`, [issue.source.title, issue.source.body].filter(Boolean).join("\n")]] : []),
    ...(planning.project?.relatedPullRequests ?? []).map(pr =>
      [`github:pr:${pr.number}`, [pr.source.title, pr.source.body, pr.mergeCommit].filter(Boolean).join("\n")]),
    ...tickets.flatMap(ticket => [
      [`ticket:${ticket.id}`, [ticket.title, ticket.instructions, ...(ticket.delivery ? ticketDeliveryLines(ticket.delivery) : [])].join("\n")],
      ...ticket.validation.map(({ criterion, procedure, expected }) => [`test:${ticket.id}:${criterion}`, `${procedure}\n${expected}`]),
      ...(ticket.issue ? [[`issue:${ticket.id}`, ticket.issue.text]] : []),
    ]),
    ...accepted.map(({ criterion, procedure, expected }) => [`batch-test:${criterion}`, `${procedure}\n${expected}`]),
    ...Object.entries(sources).map(([path, text]) => [`repo:${path}`, text]),
  ]);
  return { planning, references, revision, id, tickets, batchAcceptance: accepted };
}

export type QualityPacket = ReturnType<typeof qualityPacket> & { sourceChecks?: readonly TicketSourceFinding[] };

export type TicketSourceFinding = Finding & { ticket: string; revision: string; paths: string[]; sourceDigest: string };
