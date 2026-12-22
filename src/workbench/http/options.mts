import type { Server } from "node:http";
import type { openActivityStore } from "../../audit/store.mts";
import type { inputLimits as readInputLimits } from "../../config/workbench.mts";
import type { createCodeWorkerPool } from "../../execution/code-worker/pool.mts";
import type { createLocalDispatch } from "../../local-dispatch/batch.mts";
import type { IntakeBatch } from "../../local-dispatch/intake.mts";
import type { createRemoteHandoff } from "../../execution/remote/handoff.mts";
import type { createConversationFlows, Flow } from "../../planning/conversation/flow.mts";
import type { createAcceptance } from "../acceptance.mts";
import type { BusinessEvent } from "../business-events.mts";
import type { createCodexInbox } from "../decisions/inbox.mts";
import type { createConversationDelivery } from "../conversation/delivery.mts";
import type { createDecisionDemo, DecisionCard } from "../decisions/demo.mts";
import type { createIssueDispatch } from "../issue/dispatch.mts";
import type { IssueUsage } from "../issue/usage.mts";
import type { createMembers, Member } from "../members.mts";
import type { createPlanRevision } from "../plan-revision.mts";
import type { createPrePrAmendments } from "../issue/amendment/record.mts";
import type { createRemoteWorkerIngress } from "../device/ingress.mts";

type SnapshotFlow = ReturnType<ReturnType<typeof createConversationFlows>["list"]>[number];
type SnapshotRun = ReturnType<ReturnType<typeof createLocalDispatch>["list"]>[number];
type TicketDraftAccess = {
  batch(owner: string, id: string): IntakeBatch | undefined;
  get(owner: string, revision: string, id: string): object | undefined;
  save(owner: string, input: unknown): Promise<{ status: number; body: object }>;
};

export type WorkbenchSnapshot = {
  mode?: string;
  active?: number;
  flowId?: string;
  inputLimits: ReturnType<typeof readInputLimits>;
  member?: Pick<Member, "id" | "label" | "login">;
  requests: DecisionCard[];
  flows: (SnapshotFlow & {
    canReplan?: boolean;
    readonly preparationUsage?: Readonly<Partial<ReturnType<IssueUsage["preparation"]>>>;
    selectionPlanProblem?: NonNullable<SnapshotFlow["project"]>["plan"]["readFailure"];
    readonly planningQuestions: Readonly<{ cards: number; questions: number; pendingCards: number }>;
  })[];
  dispatches: (SnapshotRun & { acceptance?: ReturnType<ReturnType<typeof createAcceptance>["history"]> })[];
  issuePlans?: ReturnType<ReturnType<typeof createConversationDelivery>["statuses"]>;
  deliveryReviews?: {
    flowId: string;
    reviews: ReturnType<ReturnType<typeof createIssueDispatch>["reviewStatus"]>;
  }[];
  phases: string[];
  githubEnabled: boolean;
  acceptanceNoteMaxLength: number;
  planMaxLength: number;
};

export type WorkbenchHttpOptions = {
  content?: ReturnType<typeof import("./content.mts").contentEndpoint>;
  knowledge?: import("../../knowledge/store.mts").Knowledge;
  address: string;
  getAddress: () => ReturnType<Server["address"]>;
  memberFor: ReturnType<typeof createMembers> | undefined;
  workspace: string | undefined;
  audit: ReturnType<typeof openActivityStore<BusinessEvent>>;
  codexLimit: number;
  inputLimits: ReturnType<typeof readInputLimits>;
  demo: ReturnType<typeof createDecisionDemo>;
  codex: ReturnType<typeof createCodexInbox> | undefined;
  inbox: ReturnType<typeof createDecisionDemo> | ReturnType<typeof createCodexInbox>;
  flows: ReturnType<typeof createConversationFlows>;
  dispatch: ReturnType<typeof createLocalDispatch> | undefined;
  acceptance: ReturnType<typeof createAcceptance> | undefined;
  github: ReturnType<typeof createIssueDispatch> | undefined;
  projectCandidates?: ReturnType<typeof import("../issue/discovery.mts").createProjectCandidateReader> | undefined;
  issuePlanning: ReturnType<typeof createConversationDelivery> | undefined;
  issueAmendments: ReturnType<typeof createPrePrAmendments> | undefined;
  remoteLink: {
    code: ReturnType<typeof createCodeWorkerPool> | undefined;
    handoff: ReturnType<typeof createRemoteHandoff>;
    ingress: Pick<ReturnType<typeof createRemoteWorkerIngress>, "endpoint">;
    cert: string;
    timing: { pollMs: number; requestTimeoutMs: number };
  } | undefined;
  snapshot: (member?: Member) => WorkbenchSnapshot;
  dispatchStatus: (member?: Member) => object | undefined;
  replanFeedback: (flow: Flow, actor: string, member?: Member) => Parameters<ReturnType<typeof createConversationFlows>["replan"]>[1] | undefined;
  planRevision: ReturnType<typeof createPlanRevision>;
  ticketDrafts?: TicketDraftAccess | undefined;
};
