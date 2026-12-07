import type { SourceHandoff } from "../../execution/issue/source-handoff.mts";
import type { TicketSourceFinding } from "../../planning/tickets/quality.mts";

export type HandoffRelease = {
  id: string;
  releasedAt: number;
  planVersion: number;
  upstream: { issue: number; pull: number; mergeCommit: string }[];
  executionRevision: string;
};

export type IssueHandoffState = {
  sourceHandoff?: {
    proof: SourceHandoff; finding: TicketSourceFinding;
    upstreamIssueRevisions?: { issue: number; issueRevision: string }[];
  };
  handoffRelease?: HandoffRelease;
  handoffReleaseNotRequired?: true;
  sourceRefresh?: { revision: string; state: "reviewing" | "blocked" | "passed"; woken?: true; amendmentId?: string };
};
