import { createHash } from "node:crypto";
import { scrubAuditText } from "../audit/redaction.mts";
import type { Flow } from "./conversation-flow.mts";
import { ticketDeliveryLines, type TicketDelivery } from "./ticket-delivery.mts";
import { type TicketDraft, validateTicketPlan } from "./validate-ticket-plan.mts";

const version = 1;
const kinds = ["research", "requirements", "technology", "prd", "development-plan"] as const;
const dimensions = ["scope", "evidence", "verification"] as const;
const details = { scope: "范围", evidence: "依据", verification: "验证" };
export const qualityReviewLimits = {
  summaryCharacters: 500,
  quoteMinCharacters: 2,
  quoteCharacters: 240,
  references: { scope: 6, evidence: 6, verification: 24 },
  breakdownReferences: 3,
} as const;
const requiredUpstream = {
  research: ["request"], requirements: ["research"], technology: ["requirements"], prd: ["requirements"],
  "development-plan": ["prd", "technology"],
} as const;

export type Verification = { criterion: string; procedure: string; expected: string };
export type BatchAcceptance = Verification & (
  { owner: "batch"; issue: null; basis: null } | { owner: "related-issue"; issue: number; basis: string });
export type QualityTicket = TicketDraft & {
  title: string; instructions: string; validation: readonly Verification[]; paths: readonly string[];
  sources?: readonly string[]; issue?: { revision: string; text: string }; delivery?: TicketDelivery;
};
export type PlannedTicket = QualityTicket & { delivery: TicketDelivery };
export type PlannedTicketBatch = { tickets: PlannedTicket[]; batchAcceptance: BatchAcceptance[] };
export type DraftCorrection = { findings: string; tickets: readonly QualityTicket[]; batchAcceptance: readonly BatchAcceptance[] };
export type Quote = { ref: string; quote: string };
type Finding = { status: "pass" | "block"; summary: string; evidence: Quote[] };
export type QualityReceipt = {
  policy: number; flowDigest: string; batchDigest: string;
  documents: { kind: string; id: string; version: number }[];
  checks: Record<(typeof dimensions)[number], Finding>;
  breakdown?: (Finding & { ticket: string })[];
  sourceChecks?: TicketSourceFinding[];
};
export type QualityBinding = Pick<QualityReceipt, "policy" | "flowDigest" | "batchDigest">;
export type QualityReviewer = (packet: QualityPacket, signal: AbortSignal, flowId?: string) => Promise<string | undefined>;
export const verificationSchema = {
  type: "array", items: { type: "object", additionalProperties: false, required: ["criterion", "procedure", "expected"],
    properties: { criterion: { type: "string" }, procedure: { type: "string" }, expected: { type: "string" } } },
};
export const batchAcceptanceSchema = { type: "array", items: {
  ...verificationSchema.items,
  required: [...verificationSchema.items.required, "owner", "issue", "basis"],
  properties: { ...verificationSchema.items.properties, owner: { type: "string", enum: ["batch", "related-issue"] },
    issue: { type: ["integer", "null"] }, basis: { type: ["string", "null"] } },
} };

const hash = (item: unknown) => createHash("sha256").update(JSON.stringify(item)).digest("hex");

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function acceptanceCriteria(flow: Flow) {
  const text = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
    ?.sections.find(section => section.title === "验收条件")?.text ?? "";
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((text, i) => ({ id: `AC-${i + 1}`, text }));
}

class VerificationMappingError extends Error {}

export function readVerification(raw: unknown, criteria: readonly string[], ticket?: string, allowed?: readonly string[]) {
  const subject = ticket ? `工单 ${ticket} ` : "";
  if (allowed && criteria.some(id => !allowed.includes(id))) {
    throw new VerificationMappingError(`工单校验未通过：${subject}验收编号必须从本轮资料原样选择：${allowed.join("、")}。`);
  }
  const invalidMapping = () => new VerificationMappingError(
    `工单校验未通过：${subject}每项验收引用需要一条验证步骤和预期结果。按 criteria 中的编号原样填写，且每个编号只出现一次：${criteria.join("、") || "空"}。`);
  if (!Array.isArray(raw) || raw.length !== criteria.length || new Set(criteria).size !== criteria.length) {
    throw invalidMapping();
  }
  const seen = new Set(criteria);
  return raw.map(item => {
    const { criterion, procedure, expected } = object(item) ?? {};
    if (typeof criterion !== "string" || !seen.delete(criterion)) throw invalidMapping();
    if (typeof procedure !== "string" || !procedure.trim() || procedure.length > 500
      || typeof expected !== "string" || !expected.trim() || expected.length > 300) {
      throw new VerificationMappingError(`工单校验未通过：${subject}${criterion} 缺少有效验证步骤或预期结果。`);
    }
    return { criterion, procedure: scrubAuditText(procedure.trim()), expected: scrubAuditText(expected.trim()) };
  });
}

export function readBatchAcceptance(raw: unknown, flow: Flow, criteria: readonly string[]): BatchAcceptance[] {
  const invalid = () => new VerificationMappingError("工单校验未通过：每项整批或关联 Issue 验收需要唯一编号、步骤和预期。关联 Issue 必须逐字引用本轮冻结的已读正文，整批验收的 issue 和 basis 填 null。");
  if (!Array.isArray(raw) || raw.length > criteria.length) throw invalid();
  const allowed = new Set(criteria);
  return raw.map(item => {
    const { criterion, owner, issue, basis } = object(item) ?? {};
    if (typeof criterion !== "string" || !allowed.delete(criterion)) throw invalid();
    const [verification] = readVerification([item], [criterion]);
    if (!verification) throw invalid();
    if (owner === "batch" && issue === null && basis === null) return { ...verification, owner, issue, basis };
    if (owner !== "related-issue" || typeof issue !== "number" || !Number.isSafeInteger(issue)
      || typeof basis !== "string" || basis.trim().length < qualityReviewLimits.quoteMinCharacters || basis.length > qualityReviewLimits.quoteCharacters
      || !flow.project?.relatedIssues?.some(source => source.number === issue && source.status === "read"
        && source.source.body?.includes(basis) && /^[a-f0-9]{64}$/.test(source.source.revision ?? ""))) throw invalid();
    return { ...verification, owner, issue, basis };
  });
}

export async function prepareVerifiedDraft<T>(generate: (feedback?: string) => Promise<string | undefined>,
  parse: (output: string | undefined) => T, extraFeedback?: (error: unknown) => string | undefined): Promise<T> {
  try {
    return parse(await generate());
  } catch (error) {
    const feedback = error instanceof VerificationMappingError ? error.message : extraFeedback?.(error);
    if (feedback === undefined) throw error;
    // 修正一次并重新运行全部解析器，模型仍只看到同一份计划、仓库版本和允许范围。
    return parse(await generate(feedback));
  }
}

function planningDocuments(flow: Flow) {
  if (flow.status !== "ready" || flow.source.kind !== "request" || !flow.source.id || !Number.isSafeInteger(flow.source.version) || flow.source.version < 1
    || flow.source.upstream.length || !flow.prompt.trim()) throw Error("工单校验未通过：缺少有效原始需求。");
  const artifacts = flow.outputs.flatMap(output => output.artifacts);
  const byKind = new Map<string, { id: string; version: number }>([["request", flow.source]]);
  const ids = new Set([flow.source.id]);
  const documents = kinds.map(kind => {
    const found = artifacts.filter(item => item.kind === kind);
    const artifact = found[0];
    const upstream = requiredUpstream[kind].map(input => byKind.get(input));
    if (found.length !== 1 || !artifact || !artifact.id || ids.has(artifact.id) || !Number.isSafeInteger(artifact.version)
      || artifact.version < 1 || !artifact.sections.length || artifact.sections.some(section => !section.text.trim())
      || artifact.upstream.length !== upstream.length
      || upstream.some(parent => !parent || artifact.upstream.filter(item => item.id === parent.id && item.version === parent.version).length !== 1)) {
      throw Error(`工单校验未通过：${kind} 的当前版本、正文或上游引用不完整。`);
    }
    byKind.set(kind, artifact);
    ids.add(artifact.id);
    return artifact;
  });
  const drafts = artifacts.filter(item => item.kind === "ticket-drafts");
  const plan = byKind.get("development-plan");
  if (drafts.length > 1 || drafts.some(draft => !draft.id || ids.has(draft.id) || !Number.isSafeInteger(draft.version) || draft.version < 1
    || draft.upstream.length !== 1 || draft.upstream[0]?.id !== plan?.id || draft.upstream[0]?.version !== plan?.version)) {
    throw Error("工单校验未通过：草稿引用的开发计划已经变化。");
  }
  return { source: flow.source, request: flow.prompt, clarifications: flow.clarifications, documents: [...documents, ...drafts],
    criteria: acceptanceCriteria(flow), project: flow.project };
}

export function planningDigest(flow: Flow) {
  try { return hash(planningDocuments(flow)); } catch { return undefined; }
}

export function qualityPacket(flow: Flow, revision: string, id: string, tickets: readonly QualityTicket[],
  sources: Readonly<Record<string, string>> = {}, batchAcceptance: readonly BatchAcceptance[] = []) {
  const planning = planningDocuments(flow);
  const criteria = planning.criteria.map(item => item.id);
  const accepted = readBatchAcceptance(batchAcceptance, flow, criteria);
  const outsideTickets = new Set(accepted.map(item => item.criterion));
  const errors = validateTicketPlan(criteria.filter(item => !outsideTickets.has(item)), tickets);
  if (errors.length || planning.criteria.length > 24 || !/^[a-f0-9]{40,64}$/.test(revision)
    || (flow.project?.repository && flow.project.repository.revision !== revision)) {
    throw Error(`工单校验未通过：${errors.join("、") || "验收项或仓库版本不匹配"}。`);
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
export type TicketSourcePacket = {
  revision: string; ticket: QualityTicket; criteria: QualityPacket["planning"]["criteria"];
  plan: QualityPacket["planning"]["documents"][number] | undefined;
  upstream: readonly QualityTicket[];
  references: Record<string, string>;
  handoff?: {
    original: string;
    changedPaths: readonly string[];
    verifiedUpstream?: readonly { issue: number; pull: number; mergeCommit: string; paths: readonly string[] }[];
    authorizedTestPaths?: readonly string[];
  };
};
export type TicketSourceFinding = Finding & { ticket: string; revision: string; paths: string[]; sourceDigest: string };
export type TicketSourceReviewer = (packet: TicketSourcePacket, signal: AbortSignal, correction?: string, flowId?: string) => Promise<string | undefined>;

export function withTicketSourceEvidence(packet: QualityPacket, sourceChecks: readonly TicketSourceFinding[]): QualityPacket {
  const findings = Object.fromEntries(sourceChecks.map(check => [`source-check:${check.ticket}`,
    [check.summary, ...check.evidence.map(({ ref, quote }) => `${ref} · ${quote}`)].join("\n")]));
  return { ...packet, sourceChecks, references: { ...packet.references, ...findings } };
}

const findingFields = {
  status: { type: "string", enum: ["pass", "block"] }, summary: { type: "string" },
  evidence: { type: "array", items: { type: "object", additionalProperties: false, required: ["ref", "quote"],
    properties: { ref: { type: "string" }, quote: { type: "string" } } } },
};
export function ticketSourceReviewReferenceLimit(packet: Pick<TicketSourcePacket, "handoff">) {
  return Math.max(qualityReviewLimits.breakdownReferences,
    new Set([...(packet.handoff?.changedPaths ?? []), ...(packet.handoff?.authorizedTestPaths ?? [])]).size);
}

export function ticketSourceReviewSchema(references: string[], referenceLimit: number) {
  const quote = findingFields.evidence.items;
  return {
    type: "object", additionalProperties: false, required: Object.keys(findingFields),
    properties: {
      ...findingFields,
      summary: { type: "string", minLength: 1, maxLength: qualityReviewLimits.summaryCharacters },
      evidence: { type: "array", minItems: 1, maxItems: referenceLimit, items: { ...quote, properties: {
        ref: { type: "string", enum: references },
        quote: { type: "string", minLength: qualityReviewLimits.quoteMinCharacters, maxLength: qualityReviewLimits.quoteCharacters },
      } } },
    },
  };
}

export function qualityReviewSchema(ticketBreakdown: boolean) {
  const finding = { type: "object", additionalProperties: false, required: Object.keys(findingFields), properties: findingFields };
  const properties = {
    ...Object.fromEntries(dimensions.map(key => [key, finding])),
    ...(ticketBreakdown ? { breakdown: { type: "array", items: { ...finding,
      required: ["ticket", ...finding.required], properties: { ticket: { type: "string" }, ...findingFields } } } } : {}),
  };
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

export function qualityReviewOutputBytes(packet: QualityPacket) {
  const longest = Object.keys(packet.references).reduce((key, next) =>
    Buffer.byteLength(JSON.stringify(next)) > Buffer.byteLength(JSON.stringify(key)) ? next : key, "");
  // 用需要六字节转义的字符估算上限，并为模型输出的缩进留出空间。
  const finding = (count: number) => ({ status: "block", summary: "\0".repeat(qualityReviewLimits.summaryCharacters),
    evidence: Array.from({ length: count }, () => ({ ref: longest, quote: "\0".repeat(qualityReviewLimits.quoteCharacters) })) });
  const documents = Object.fromEntries(dimensions.map(dimension => [dimension, finding(qualityReviewLimits.references[dimension])]));
  const breakdown = packet.tickets.some(ticket => ticket.delivery)
    ? packet.tickets.map(ticket => ({ ticket: ticket.id, ...finding(qualityReviewLimits.breakdownReferences) })) : undefined;
  return Buffer.byteLength(JSON.stringify({ ...documents, breakdown }, undefined, 2));
}

export class ReviewFindingFormatError extends Error {}

function readFinding(value: unknown, packet: Pick<QualityPacket, "references">, referenceLimit: number): Finding {
  const row = object(value);
  if (!row) throw new ReviewFindingFormatError("质量复核需要返回 JSON 对象。");
  if (row.status !== "pass" && row.status !== "block") {
    throw new ReviewFindingFormatError("质量复核 status 必须为 pass 或 block。");
  }
  if (typeof row.summary !== "string" || !row.summary.trim()) {
    throw new ReviewFindingFormatError("质量复核 summary 必须为非空字符串。");
  }
  if (row.summary.length > qualityReviewLimits.summaryCharacters) {
    throw new ReviewFindingFormatError(`质量复核 summary 超长（${row.summary.length} / ${qualityReviewLimits.summaryCharacters} 字符）。`);
  }
  if (!Array.isArray(row.evidence) || !row.evidence.length || row.evidence.length > referenceLimit) {
    const count = Array.isArray(row.evidence) ? `，本次返回 ${row.evidence.length} 条` : "";
    throw new ReviewFindingFormatError(`质量复核结论缺少依据。evidence 必须是包含 1 至 ${referenceLimit} 条引用的数组${count}。`);
  }
  const evidence = row.evidence.map((entry, index) => {
    const { ref, quote } = object(entry) ?? {};
    if (typeof ref !== "string" || !Object.hasOwn(packet.references, ref)) {
      throw new ReviewFindingFormatError(`质量复核引用无法在本轮资料找到。evidence[${index}].ref 必须是 references 中的键。`);
    }
    if (typeof quote !== "string" || quote.trim().length < qualityReviewLimits.quoteMinCharacters
      || quote.length > qualityReviewLimits.quoteCharacters) {
      throw new ReviewFindingFormatError(
        `质量复核 evidence[${index}].quote 长度须为 ${qualityReviewLimits.quoteMinCharacters} 至 ${qualityReviewLimits.quoteCharacters} 字符。`);
    }
    if (!packet.references[ref]?.includes(quote)) {
      throw new ReviewFindingFormatError(`质量复核引用无法在本轮资料找到。evidence[${index}].quote 必须逐字出现在 ref 对应的正文。`);
    }
    return { ref, quote: scrubAuditText(quote) };
  });
  return { status: row.status, summary: scrubAuditText(row.summary), evidence };
}

export async function reviewTicketSources(batch: QualityPacket, ticket: QualityTicket,
  sources: Record<string, string>, reviewer: TicketSourceReviewer, signal: AbortSignal,
  handoff?: TicketSourcePacket["handoff"], flowId?: string): Promise<TicketSourceFinding> {
  const paths = [...new Set([...ticket.paths, ...(ticket.sources ?? [])])];
  const missing = paths.filter(path => !Object.hasOwn(sources, path));
  if (missing.length) throw Error(`工单校验未通过：${ticket.id} 的固定源码未完整读入（${missing.join("、")}）。`);
  const references = Object.fromEntries(paths.map(path => [`repo:${path}`, sources[path] ?? ""]));
  const packet: TicketSourcePacket = { revision: batch.revision, ticket, references, ...(handoff ? { handoff } : {}),
    plan: batch.planning.documents.find(document => document.kind === "development-plan"),
    upstream: batch.tickets.filter(parent => ticket.dependsOn.includes(parent.id)),
    criteria: batch.planning.criteria.filter(item => ticket.criteria.includes(item.id)) };
  try {
    const finding = await prepareVerifiedDraft(async correction => {
      signal.throwIfAborted();
      const output = await reviewer(packet, signal, correction, flowId);
      signal.throwIfAborted();
      return output;
    }, raw => {
      if (!raw?.trim()) throw new ReviewFindingFormatError("质量复核未返回结构化输出。");
      let value: unknown;
      try { value = JSON.parse(raw); }
      catch { throw new ReviewFindingFormatError("质量复核未返回可解析的 JSON 结论。"); }
      const finding = readFinding(value, packet, ticketSourceReviewReferenceLimit(packet));
      if (finding.status === "pass" && handoff?.changedPaths.some(path => !finding.evidence.some(({ ref }) => ref === `repo:${path}`))) {
        throw new ReviewFindingFormatError("质量复核缺少已变更交接路径的逐字依据。每条变更路径至少引用一次。");
      }
      if (finding.status === "pass" && handoff?.authorizedTestPaths?.some(path => !finding.evidence.some(({ ref }) => ref === `repo:${path}`))) {
        throw new ReviewFindingFormatError("质量复核缺少补充授权测试路径的逐字依据。每条补充路径至少引用一次。");
      }
      return finding;
    }, error => error instanceof ReviewFindingFormatError ? error.message : undefined);
    return { ...finding, ticket: ticket.id, revision: batch.revision, paths, sourceDigest: hash(references) };
  } catch (error) {
    if (error instanceof ReviewFindingFormatError) {
      throw new ReviewFindingFormatError(`工单 ${ticket.id} 的源码复核输出无效。${error.message}`);
    }
    throw error;
  }
}

function readBreakdown(raw: unknown, packet: QualityPacket) {
  const remaining = new Set(packet.tickets.map(ticket => ticket.id));
  if (!Array.isArray(raw) || raw.length !== remaining.size) throw Error("质量复核缺少逐单拆分结论，可以重试。");
  return raw.map(row => {
    const ticket = object(row)?.ticket;
    if (typeof ticket !== "string" || !remaining.delete(ticket)) throw Error("质量复核的逐单结论未对应本轮工单。");
    const finding = readFinding(row, packet, qualityReviewLimits.breakdownReferences);
    if (!finding.evidence.some(({ ref }) => ref === `ticket:${ticket}`)) {
      throw Error(`质量复核未引用 ${ticket} 的拆分依据。`);
    }
    return { ticket, ...finding };
  });
}

export async function reviewQuality(packet: QualityPacket, payload: unknown, reviewer: QualityReviewer, signal: AbortSignal,
  flowId?: string): Promise<QualityReceipt> {
  const flowDigest = hash(packet.planning);
  const batchDigest = hash(payload);
  const output = await reviewer(packet, signal, flowId);
  signal.throwIfAborted();
  const parsed = object(JSON.parse(output ?? "null"));
  const planned = packet.tickets.some(ticket => ticket.delivery);
  if (!parsed || Object.keys(parsed).length !== dimensions.length + Number(planned)) {
    throw Error("质量复核未返回完整结果，可以重试。");
  }
  const entries = dimensions.map(key => {
    const finding = readFinding(parsed[key], packet, qualityReviewLimits.references[key]);
    if (finding.status === "pass" && key === "verification" && packet.planning.criteria.some(({ id }) =>
      !finding.evidence.some(item => item.ref === `batch-test:${id}` || item.ref.startsWith("test:") && item.ref.endsWith(`:${id}`)))) {
      throw Error("质量复核未给出每项验收的验证依据，可以重试。");
    }
    return [key, finding] as const;
  });
  if (entries.every(([, finding]) => finding.status === "pass")) {
    const reviewed = entries.flatMap(([, finding]) => finding.evidence);
    const related = packet.batchAcceptance.filter(item => item.owner === "related-issue");
    const supported = new Set(related.filter(item => reviewed.some(({ ref, quote }) => ref === `github:issue:${item.issue}`
      && (item.basis.includes(quote) || quote.includes(item.basis)))).map(item => item.issue));
    const missing = related.find(item => !supported.has(item.issue));
    if (missing) throw Error(`质量复核未引用 ${missing.criterion} 的关联 Issue 正文，可以重试。`);
  }
  const { source, documents } = packet.planning;
  return { policy: version, flowDigest, batchDigest,
    documents: [source, ...documents].map(({ kind, id, version }) => ({ kind, id, version })),
    checks: Object.fromEntries(entries) as QualityReceipt["checks"],
    ...(planned ? { breakdown: readBreakdown(parsed.breakdown, packet) } : {}) };
}

export function qualityBlock(receipt: QualityReceipt) {
  const documents = dimensions.flatMap(key => {
    const check = receipt.checks[key];
    return check.status === "block" ? [`${details[key]}：${check.summary}`] : [];
  });
  const tickets = receipt.breakdown?.filter(finding => finding.status === "block").map(finding => `${finding.ticket}：${finding.summary}`) ?? [];
  const sources = receipt.sourceChecks?.filter(finding => finding.status === "block").map(finding => `${finding.ticket} 源码：${finding.summary}`) ?? [];
  return [...documents, ...tickets, ...sources].join("\n");
}

export function qualityCurrent(receipt: QualityReceipt | undefined, flow: Flow | undefined, payload: unknown) {
  return !!receipt && qualityBindingCurrent(receipt) && !!flow && receipt.flowDigest === planningDigest(flow)
    && receipt.batchDigest === hash(payload) && dimensions.every(key => receipt.checks?.[key]?.status === "pass")
    && (receipt.breakdown?.every(finding => finding.status === "pass") ?? true)
    && (receipt.sourceChecks?.every(finding => finding.status === "pass") ?? true);
}

export function qualityBindingCurrent(binding: QualityBinding | undefined) {
  return !!binding && binding.policy === version && /^[a-f0-9]{64}$/.test(binding.flowDigest)
    && /^[a-f0-9]{64}$/.test(binding.batchDigest);
}
