import { isListOf, isPositiveInteger, isRecord, isText } from "../../audit/checkpoint-validation.mts";
import type { CheckpointRow } from "../../audit/contracts.mts";
import type { BatchAcceptance, QualityReceipt, QualityTicket, TicketSourceFinding } from "../../planning/tickets/quality.mts";
import type { Selection } from "../../planning/github-selection.mts";

export type IssueProposal = {
  id: string; flowId: string; actor: string; planId: string; version: number; base: string;
  items: Selection[]; status: "selecting" | "reviewing" | "blocked" | "pending" | "authorizing" | "submitted" | "declined" | "empty" | "uncertain";
  createdAt: number; approvedAt?: number;
  drafts?: QualityTicket[];
  batchAcceptance?: BatchAcceptance[];
  sourceReviewRequired?: boolean;
  sourceHandoff?: boolean;
  sourceFindings?: TicketSourceFinding[];
  sourceError?: string;
  corrected?: boolean;
  published?: number[];
  quality?: QualityReceipt; error?: string;
  failureReason?: "missing-batch-sources" | "other";
};

const proposalStatuses = new Set<IssueProposal["status"]>([
  "selecting", "reviewing", "blocked", "pending", "authorizing", "submitted", "declined", "empty", "uncertain",
]);

function isStoredVerification(value: unknown) {
  return isRecord(value) && isText(value.criterion) && isText(value.procedure) && isText(value.expected);
}

function isStoredSelection(item: unknown) {
  return isRecord(item) && isPositiveInteger(item.number) && isText(item.revision) && isText(item.reason)
    && isText(item.title) && isText(item.instructions) && isText(item.issueText)
    && isListOf(item.criteria, isText) && isListOf(item.validation, isStoredVerification)
    && isListOf(item.files, isText) && isListOf(item.dependsOn, isPositiveInteger)
    && (item.sourcePaths === undefined || isListOf(item.sourcePaths, isText));
}

function isStoredDraft(ticket: unknown) {
  return isRecord(ticket) && isText(ticket.id) && isText(ticket.title) && isText(ticket.instructions)
    && isListOf(ticket.paths, isText) && isListOf(ticket.dependsOn, isText)
    && isListOf(ticket.criteria, isText) && isListOf(ticket.validation, isStoredVerification)
    && (ticket.sources === undefined || isListOf(ticket.sources, isText))
    && (ticket.delivery === undefined || (isRecord(ticket.delivery) && isListOf(ticket.delivery.prerequisites, isRecord)));
}

export function storedProposalField(value: unknown, { id }: CheckpointRow): string | undefined {
  if (!isRecord(value) || !id || value.id !== id) return "id";
  for (const field of ["flowId", "actor", "planId", "base"] as const) {
    if (!isText(value[field]) || !value[field]) return field;
  }
  if (!isPositiveInteger(value.version)) return "version";
  if (!isText(value.status) || !proposalStatuses.has(value.status as IssueProposal["status"])) return "status";
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return "createdAt";
  if (value.approvedAt !== undefined && (typeof value.approvedAt !== "number" || !Number.isFinite(value.approvedAt))) return "approvedAt";
  if (value.error !== undefined && !isText(value.error)) return "error";
  if (value.failureReason !== undefined && value.failureReason !== "missing-batch-sources" && value.failureReason !== "other") {
    return "failureReason";
  }
  if (!isListOf(value.items, isStoredSelection)) return "items";
  if (value.drafts !== undefined && !isListOf(value.drafts, isStoredDraft)) return "drafts";
  if (value.published !== undefined && !isListOf(value.published, isPositiveInteger)) return "published";
  for (const field of ["batchAcceptance", "sourceFindings"] as const) {
    if (value[field] !== undefined && !isListOf(value[field], isRecord)) return field;
  }
  const quality = value.quality;
  if (quality !== undefined && (!isRecord(quality) || !isPositiveInteger(quality.policy)
    || !isText(quality.flowDigest) || !isText(quality.batchDigest)
    || (quality.breakdown !== undefined && !isListOf(quality.breakdown, isRecord))
    || (quality.sourceChecks !== undefined && !isListOf(quality.sourceChecks, isRecord)))) return "quality";
  return undefined;
}
