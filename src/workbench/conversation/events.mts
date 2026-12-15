import type { EventOf } from "../../audit/contracts.mts";
import type { PrePrAmendment } from "../../delivery/issue/state.mts";
import type { BatchAcceptance, QualityReceipt, QualityTicket, TicketSourceFinding } from "../../planning/tickets/quality.mts";
import type { Selection } from "../../planning/github-selection.mts";
import type { IssueProposal } from "./proposal.mts";

type GitHubSelectionDetails =
  | { action: "pre-pr-amendment-requested"; amendment: PrePrAmendment }
  | { action: "pre-pr-amendment-approved" | "pre-pr-amendment-declined"; amendment: PrePrAmendment; actor: string }
  | (Pick<IssueProposal, "actor" | "status" | "planId" | "version" | "base"> & {
      repairAuthorization?: string; approvedAt?: number | undefined; quality?: QualityReceipt | undefined; reason?: string | undefined;
      issues: (Pick<Selection, "number" | "files" | "dependsOn"> & { sourcePaths?: Selection["sourcePaths"] })[];
      drafts?: (Pick<QualityTicket, "id" | "dependsOn" | "paths"> & { delivery?: QualityTicket["delivery"] })[];
      published?: number[] | undefined; batchAcceptance?: BatchAcceptance[]; corrected?: true;
      sourceHandoff?: true; sourceFindings?: TicketSourceFinding[]; sourceError?: string;
    });

export type ConversationDeliveryDetails = {
  "github.selection": GitHubSelectionDetails;
};

export type ConversationDeliveryEvent = EventOf<ConversationDeliveryDetails>;
