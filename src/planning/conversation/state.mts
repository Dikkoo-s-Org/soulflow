import type { definitions, phases, PlanningRoute, PlanningStep } from "./phases.mts";
import type { ProjectEvidence } from "../project-context.mts";

type DraftKind = keyof typeof definitions;
export type ArtifactKind = "request" | DraftKind;
export type ArtifactVersion = Readonly<{ id: string; version: number }>;
type ArtifactTrace<K extends ArtifactKind = ArtifactKind> = ArtifactVersion & Readonly<{
  kind: K;
  upstream: readonly ArtifactVersion[];
}>;
export type PhaseTarget = ArtifactTrace<DraftKind> & { replaces?: ArtifactVersion };
type Section = { title: string; text: string };
type ClarificationLink = { cardId: string; questionId: string };
export type ClarificationOrigin = {
  request: ArtifactVersion;
  requirements?: ArtifactVersion;
  phase: string;
  revision?: string;
};
export type EvidenceSource =
  | { kind: "code"; repo: string; revision: string; path: string; line: number; endLine?: number }
  | { kind: "web"; url: string; accessedAt: string }
  | { kind: "paper"; identifier: string; url?: string }
  | { kind: "experiment"; revision: string; record: string; command: string; result: string };
export type PlanningEvidence = { id: string; visibility: "public"; source: EvidenceSource };
export type PlanningConclusion = {
  id: string;
  visibility: "public";
  sectionIndex: number;
  text: string;
  judgment: "fact" | "inference" | "recommendation" | "unverified";
  evidenceIds: readonly string[];
  conditions?: string;
  limitations?: string;
};
export type EvidenceDiagnostic = {
  code: "missing" | "duplicate" | "invalid" | "stale" | "acceptance-mismatch" | "acceptance-missing" | "acceptance-duplicate" | "acceptance-order";
  id: string;
  sectionIndex: number;
};
export type Artifact = PhaseTarget & {
  sections: readonly Section[];
  clarificationInputs?: readonly ClarificationLink[];
  repositorySource?: { repo: string; revision: string };
  evidence?: readonly PlanningEvidence[];
  conclusions?: readonly PlanningConclusion[];
  evidenceDiagnostics?: readonly EvidenceDiagnostic[];
  evidenceStatus?: "verified" | "unverified" | "missing";
  acceptanceIds?: readonly string[];
};
export type ReplanFeedback = { batchId: string; findings: string; sourcePaths?: readonly string[] };
export type DiscoveredIssue = Readonly<{ repo: string; number: number }>;

export type Phase = (typeof phases)[number];
export type PlanningRound = {
  route: PlanningRoute;
  steps: readonly PlanningStep[];
  researchVersion: number;
  reason: string;
  completed: number;
  formalDelivery?: true;
};
export type Flow = {
  id: string;
  planning?: PlanningRound;
  planningHistory?: readonly PlanningRound[];
  prompt: string;
  title: string;
  requestedBy?: string;
  source: ArtifactTrace<"request">;
  status: "queued" | "running" | "ready" | "failed" | "interrupted";
  outputs: { title: string; artifacts: readonly Artifact[] }[];
  planHistory?: readonly Artifact[];
  project?: ProjectEvidence;
  replan?: ReplanFeedback & { previousRevision?: string };
  discoveredIssue?: DiscoveredIssue;
  clarifications?: readonly (ClarificationLink & { question: string; answer: string; origin?: ClarificationOrigin })[];
};

type AdmissionAttempt = {
  id: string;
  phaseOrdinal: number;
  requestVersion: number;
  targetVersion: number;
  started: boolean;
};
export type WorkflowAdmission = { memberId: string; requestId: string; promptSha256: string; attempt?: AdmissionAttempt };
export type StoredFlow = { flow: Flow; planText?: string; admission?: WorkflowAdmission };
