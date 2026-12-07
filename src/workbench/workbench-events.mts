import type { EventOf } from "../audit/contracts.mts";
import type { CodexOutcome } from "../execution/codex-command-attempt.mts";
import type { Run } from "../execution/local-dispatch.mts";
import type { ClarificationOrigin } from "../planning/conversation-flow.mts";
import type { ConversationDetails } from "../planning/conversation-events.mts";
import type { Status } from "../decisions/decision-card.mts";
import type { Member } from "./members.mts";

export type WorkbenchDetails = {
  "decision.opened": { phase?: string | undefined; count: number; origin?: ClarificationOrigin };
  "decision.answered": { answers: Record<string, string | undefined>; origin?: ClarificationOrigin };
  "decision.updated": { status: Status };
  "demo.reset": { flowIds: string[] };
  "attempt.started": { phase?: string | undefined; status?: "slot-assigned" };
  "attempt.finished": { outcome: CodexOutcome };
  "model.started": { model: string; phase?: string | undefined };
  "member.denied": { actor: string; action: string };
  "member.revised": { actor: string; document: string; version: number; plan?: number };
  "acceptance.decided": { decision: "submitted" | "returned" | "accepted"; actor: Member; at: string; note: string; plan: Run["plan"];
    revision?: string | undefined; artifacts: { ticketId: string; artifactId?: string | undefined; patchSha256?: string | undefined }[] };
};

export type WorkbenchEvent = EventOf<WorkbenchDetails>;
export type DecisionEvent = EventOf<Pick<WorkbenchDetails, "decision.opened" | "decision.answered" | "decision.updated">>;
export type MemberEvent = EventOf<Pick<WorkbenchDetails, "member.denied" | "member.revised">>;
export type AcceptanceEvent = EventOf<Pick<WorkbenchDetails, "acceptance.decided">>;

export type CodexInboxEvent = EventOf<Pick<WorkbenchDetails, "attempt.started" | "attempt.finished" | "model.started"> &
  Pick<ConversationDetails, "request.submitted">> | DecisionEvent;
