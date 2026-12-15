import type { ClarificationOrigin } from "../planning/conversation/state.mts";
import type { DecisionQuestion } from "./questions.mts";

export type Status = "pending" | "submitted" | "acknowledged" | "closed" | "expired" | "uncertain";
export type DecisionCard = {
  id: string;
  kind?: "code-review" | "github-authorization";
  session: string;
  title: string;
  flowId?: string;
  attemptId?: string;
  clarificationOrigin?: ClarificationOrigin;
  prompt: string;
  questions: readonly (DecisionQuestion & { allowSameScopeRepair?: boolean })[];
  status: Status;
  terminalSavePending?: true;
  answers?: Record<string, string>;
  timeline: { label: string; at: string }[];
};
