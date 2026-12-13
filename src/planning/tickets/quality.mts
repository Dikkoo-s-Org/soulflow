import { QualityReviewError } from "./errors.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import type { Flow } from "../conversation/state.mts";
import { prepareVerifiedDraft } from "./quality/acceptance.mts";
import { findingFields, readFinding, reviewObject, ReviewQuoteMismatchError, type Finding } from "./quality/finding.mts";
import { planningDigest, type QualityPacket, type TicketSourceFinding } from "./quality/packet.mts";
import { dimensions, qualityBindingCurrent, qualityPolicyVersion, qualityReviewLimits, type QualityBinding } from "./quality/policy.mts";

export { acceptanceCriteria, batchAcceptanceSchema, prepareVerifiedDraft, readBatchAcceptance, readVerification, verificationSchema,
  type BatchAcceptance, type Verification } from "./quality/acceptance.mts";
export { ReviewFindingFormatError, type Quote } from "./quality/finding.mts";
export { planningDigest, qualityPacket, type DraftCorrection, type PlannedTicket, type PlannedTicketBatch,
  type QualityPacket, type QualityTicket, type TicketSourceFinding } from "./quality/packet.mts";
export { qualityBindingCurrent, qualityReviewLimits, type QualityBinding } from "./quality/policy.mts";
export { reviewTicketSources, ticketSourceReviewReferenceLimit, ticketSourceReviewSchema, withTicketSourceEvidence,
  type TicketSourcePacket, type TicketSourceReviewer } from "./quality/source-review.mts";

const details = { scope: "范围", evidence: "依据", verification: "验证" };

export type QualityReceipt = QualityBinding & {
  documents: { kind: string; id: string; version: number }[];
  checks: Record<(typeof dimensions)[number], Finding>;
  breakdown?: (Finding & { ticket: string })[];
  sourceChecks?: TicketSourceFinding[];
};
export type QualityReviewer = ((packet: QualityPacket, signal: AbortSignal, flowId?: string, correction?: string) =>
  Promise<string | undefined>) & { readonly correctQuoteMismatch?: boolean };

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

function readBreakdown(raw: unknown, packet: QualityPacket) {
  const remaining = new Set(packet.tickets.map(ticket => ticket.id));
  if (!Array.isArray(raw) || raw.length !== remaining.size) throw new QualityReviewError("质量复核缺少逐单拆分结论，可以重试。");
  return raw.map((row, index) => {
    const ticket = reviewObject(row)?.ticket;
    if (typeof ticket !== "string" || !remaining.delete(ticket)) throw new QualityReviewError("质量复核的逐单结论未对应本轮工单。");
    const finding = readFinding(row, packet, qualityReviewLimits.breakdownReferences, `breakdown[${index}]`);
    if (!finding.evidence.some(({ ref }) => ref === `ticket:${ticket}`)) {
      throw new QualityReviewError(`质量复核未引用 ${ticket} 的拆分依据。`);
    }
    return { ticket, ...finding };
  });
}

function readQualityReceipt(output: string | undefined, packet: QualityPacket, flowDigest: string, batchDigest: string): QualityReceipt {
  const parsed = reviewObject(JSON.parse(output ?? "null"));
  const planned = packet.tickets.some(ticket => ticket.delivery);
  const required = planned ? [...dimensions, "breakdown"] : dimensions;
  const missing = parsed && required.find(key => !Object.hasOwn(parsed, key));
  if (missing) throw new QualityReviewError(`质量复核未返回完整结果，缺少 ${missing}，可以重试。`);
  if (!parsed || Object.keys(parsed).length !== required.length) {
    throw new QualityReviewError("质量复核未返回完整结果，可以重试。");
  }
  const entries = dimensions.map(key => {
    const finding = readFinding(parsed[key], packet, qualityReviewLimits.references[key], key);
    if (finding.status === "pass" && key === "verification" && packet.planning.criteria.some(({ id }) =>
      !finding.evidence.some(item => item.ref === `batch-test:${id}` || item.ref.startsWith("test:") && item.ref.endsWith(`:${id}`)))) {
      throw new QualityReviewError("质量复核未给出每项验收的验证依据，可以重试。");
    }
    return [key, finding] as const;
  });
  if (entries.every(([, finding]) => finding.status === "pass")) {
    const reviewed = entries.flatMap(([, finding]) => finding.evidence);
    const related = packet.batchAcceptance.filter(item => item.owner === "related-issue");
    const supported = new Set(related.filter(item => reviewed.some(({ ref, quote }) => ref === `github:issue:${item.issue}`
      && (item.basis.includes(quote) || quote.includes(item.basis)))).map(item => item.issue));
    const missing = related.find(item => !supported.has(item.issue));
    if (missing) throw new QualityReviewError(`质量复核未引用 ${missing.criterion} 的关联 Issue 正文，可以重试。`);
  }
  const { source, documents } = packet.planning;
  return { policy: qualityPolicyVersion, flowDigest, batchDigest,
    documents: [source, ...documents].map(({ kind, id, version }) => ({ kind, id, version })),
    checks: Object.fromEntries(entries) as QualityReceipt["checks"],
    ...(planned ? { breakdown: readBreakdown(parsed.breakdown, packet) } : {}) };
}

export async function reviewQuality(packet: QualityPacket, payload: unknown, reviewer: QualityReviewer, signal: AbortSignal,
  flowId?: string): Promise<QualityReceipt> {
  const flowDigest = sha256Hex(JSON.stringify(packet.planning));
  const batchDigest = sha256Hex(JSON.stringify(payload));
  const generate = async (correction?: string) => {
    signal.throwIfAborted();
    const output = await reviewer(packet, signal, flowId, correction);
    signal.throwIfAborted();
    return output;
  };
  const parse = (output: string | undefined) => readQualityReceipt(output, packet, flowDigest, batchDigest);
  const initial = await generate();
  if (!reviewer.correctQuoteMismatch) return parse(initial);
  return prepareVerifiedDraft(correction => correction === undefined ? Promise.resolve(initial) : generate(correction),
    parse, error => error instanceof ReviewQuoteMismatchError ? error.message : undefined);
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

export function qualityBatchCurrent(receipt: QualityBinding | undefined, payload: unknown): receipt is QualityBinding {
  return !!receipt && qualityBindingCurrent(receipt) && receipt.batchDigest === sha256Hex(JSON.stringify(payload));
}

export function qualityCurrent(receipt: QualityReceipt | undefined, flow: Flow | undefined, payload: unknown) {
  return !!receipt && !!flow && receipt.flowDigest === planningDigest(flow) && qualityBatchCurrent(receipt, payload)
    && dimensions.every(key => receipt.checks?.[key]?.status === "pass")
    && (receipt.breakdown?.every(finding => finding.status === "pass") ?? true)
    && (receipt.sourceChecks?.every(finding => finding.status === "pass") ?? true);
}
