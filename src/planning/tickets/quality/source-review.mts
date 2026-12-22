import { TicketValidationError } from "../errors.mts";
import { sha256Hex } from "../../../integrity/sha256.mts";
import { prepareVerifiedDraft } from "./acceptance.mts";
import { findingFields, readFinding, ReviewFindingFormatError } from "./finding.mts";
import type { QualityPacket, QualityTicket, TicketSourceFinding } from "./packet.mts";
import { qualityReviewLimits } from "./policy.mts";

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
export type TicketSourceUsage = { issue: number } | { draftKey: string };
export type TicketSourceReviewer = (packet: TicketSourcePacket, signal: AbortSignal, correction?: string, flowId?: string,
  usage?: TicketSourceUsage) => Promise<string | undefined>;

export function withTicketSourceEvidence(packet: QualityPacket, sourceChecks: readonly TicketSourceFinding[]): QualityPacket {
  const findings = Object.fromEntries(sourceChecks.map(check => [`source-check:${check.ticket}`,
    [check.summary, ...check.evidence.map(({ ref, quote }) => `${ref} · ${quote}`)].join("\n")]));
  return { ...packet, sourceChecks, references: { ...packet.references, ...findings } };
}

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

type TicketSourceContext = Pick<QualityPacket, "revision" | "tickets"> & {
  planning: Pick<QualityPacket["planning"], "documents" | "criteria">;
};

export async function reviewTicketSources(batch: TicketSourceContext, ticket: QualityTicket,
  sources: Record<string, string>, reviewer: TicketSourceReviewer, signal: AbortSignal,
  handoff?: TicketSourcePacket["handoff"], flowId?: string, usage?: TicketSourceUsage): Promise<TicketSourceFinding> {
  const paths = [...new Set([...ticket.paths, ...(ticket.sources ?? [])])];
  const missing = paths.filter(path => !Object.hasOwn(sources, path));
  if (missing.length) throw new TicketValidationError(`工单校验未通过：${ticket.id} 的固定源码未完整读入（${missing.join("、")}）。`);
  const references = Object.fromEntries(paths.map(path => [`repo:${path}`, sources[path] ?? ""]));
  const packet: TicketSourcePacket = { revision: batch.revision, ticket, references, ...(handoff ? { handoff } : {}),
    plan: batch.planning.documents.find(document => document.kind === "development-plan")
      ?? batch.planning.documents.find(document => document.kind === "requirements"),
    upstream: batch.tickets.filter(parent => ticket.dependsOn.includes(parent.id)),
    criteria: batch.planning.criteria.filter(item => ticket.criteria.includes(item.id)) };
  try {
    const finding = await prepareVerifiedDraft(async correction => {
      signal.throwIfAborted();
      const output = await reviewer(packet, signal, correction, flowId, usage);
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
    return { ...finding, ticket: ticket.id, revision: batch.revision, paths, sourceDigest: sha256Hex(JSON.stringify(references)) };
  } catch (error) {
    if (error instanceof ReviewFindingFormatError) {
      throw new ReviewFindingFormatError(`工单 ${ticket.id} 的源码复核输出无效。${error.message}`);
    }
    throw error;
  }
}
