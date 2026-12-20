import type { QualityTicket } from "../../planning/tickets/quality.mts";
import type { DeliverySpec } from "../plan.mts";
import type { QualityBinding } from "../quality-receipt.mts";

export type PrePrAmendment = {
  id: string; flowId: string; actor: string; requestId: string; issue: number; version: number;
  issueRevision: string; attemptId: string; blockedRevision: string; revision: string;
  testFiles: string[]; validation: QualityTicket["validation"];
};
export type ApprovedPrePrAmendment = PrePrAmendment & { approvedAt: number };

export type IssueAuthorizationState = {
  requestId: string; claimedBy: string; account: string;
  delivery?: DeliverySpec;
  approval?: { flowId: string; planId: string; version: number; issueRevision: string; quality?: QualityBinding };
  claimUncertain?: boolean;
  prePrAmendments?: ApprovedPrePrAmendment[];
  workerRepairDecision?: { binding: string; attemptId: string; actor: string; decision: "approved" | "declined"; at: number };
};
