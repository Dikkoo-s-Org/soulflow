import type { EventOf } from "../../audit/contracts.mts";
import type { ArtifactVersion, Flow, PhaseTarget } from "./state.mts";
import type { PhaseOutputFailureReason } from "./phase-io.mts";

export type PhaseFailureReason = PhaseOutputFailureReason | "execution-failed";

type DocumentRevision = {
  previousVersion: number; version: number; upstream: readonly ArtifactVersion[]; archivedDrafts: ArtifactVersion[];
};
type AdmissionPhase = { phaseOrdinal: number; requestVersion: number; targetVersion: number };

export type ConversationDetails = {
  "request.submitted": { text: string; status?: Flow["status"]; mode?: Flow["mode"]; requestVersion?: number; scopeSha256?: string };
  "phase.started": AdmissionPhase | undefined;
  "phase.completed": { planning?: NonNullable<Flow["planning"]>; artifacts: readonly PhaseTarget[]; clarificationInputs?: { cardId: string; questionId: string }[] };
  "flow.finished": {
    status: Flow["status"] | "reset";
    phase?: string | undefined;
    reason?: "restart" | "before-claim-failed" | PhaseFailureReason;
  };
  "flow.resumed": { completedPhases: number } | { action: "replan"; previousRevision?: string | undefined; retainedArtifacts?: number | undefined }
    | ({ action: "admission-claimed" } & AdmissionPhase);
  "plan.revised": DocumentRevision;
  "prd.revised": DocumentRevision;
};

export type ConversationEvent = EventOf<ConversationDetails>;
