import type { EventOf } from "../../audit/contracts.mts";
import type { IssuePull } from "../../connections/issue-tracker.mts";
import type { AccountAssignment } from "../execution-contracts.mts";
import type { DeliveryFailure } from "../execution-contracts.mts";
import type { ApprovedPrePrAmendment, Claim } from "./state.mts";

type GitHubIssuePayload = Partial<NonNullable<Claim["approval"]>> & {
  action: string; actor?: string; requestId?: string; githubAccount?: string; session?: string | undefined; phase?: Claim["phase"];
  batch?: string; ticket?: string; number?: number | undefined; artifact?: string;
  branch?: string; head?: string | undefined; pull?: number | undefined;
  ci?: IssuePull["ci"]; merge?: IssuePull["mergeCommit"]; state?: IssuePull["state"];
  failure?: Omit<DeliveryFailure, "candidatePatch"> & { candidatePatch?: never };
  retryCount?: number; patchCheck?: DeliveryFailure["patchIssue"];
  reviewFix?: Claim["reviewFix"]; repairContinuation?: Claim["repairContinuation"]; deviceWait?: Claim["deviceWait"];
  roundId?: string;
  repair?: NonNullable<Claim["reviewRepairs"]>[number] | undefined; acceptance?: Claim["repairAcceptance"];
  codexAccount?: AccountAssignment | undefined; workerAttempt?: string | undefined; recoveredAttempt?: string | undefined;
  sourceHandoff?: Claim["sourceHandoff"]; sourceRefresh?: Claim["sourceRefresh"]; original?: string | undefined;
  amendment?: ApprovedPrePrAmendment | undefined; amendmentId?: string | undefined;
  localCandidate?: Claim["localCandidateRecovery"];
  workerRepairDecision?: Claim["workerRepairDecision"];
};

export type GitHubIssueEvent = EventOf<{ "github.issue": GitHubIssuePayload }>;
