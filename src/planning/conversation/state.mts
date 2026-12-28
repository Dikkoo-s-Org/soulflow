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
  researchEvaluation?: ResearchEvaluation;
};

export type ResearchJudgment = "supported" | "refuted" | "conflicting" | "empty" | "insufficient";
export type ResearchComparisonDimension = "candidates" | "counterexamples" | "migrationCost" | "constraints" | "validation";
export type ResearchCheck = { judgment: "covered" | "missing" | "not-applicable"; reason: string; followUp: string };
export type ResearchSource = {
  id: string; repository: string | null; path: string; revision: string | null; sha256: string | null;
  declaredStatus: "read" | "unavailable"; status: "read" | "unavailable"; text?: string;
};
export type ResearchReport = { id: string; version: number; sha256: string; sections: readonly Section[];
  references?: { evidence: readonly PlanningEvidence[]; conclusions: readonly PlanningConclusion[] } };
export type ResearchEvaluationInput = {
  flowId: string; rules: "research-content-v1"; question: { id: string; text: string };
  report: ResearchReport; sources: readonly ResearchSource[];
};
export type ResearchConclusion = {
  id: string; questionId: string;
  locator: { section: number; start: number; end: number; quote: string };
  nature: "fact" | "inference" | "recommendation"; judgment: ResearchJudgment;
  evidence: { sourceId: string; revision: string | null; sha256: string | null;
    status: "read" | "unavailable"; quote: string | null; relation: "supports" | "refutes" | "context";
    location?: { start: number; end: number; sha256: string } }[];
  reason: string; followUp: string;
  checks: Record<ResearchComparisonDimension, ResearchCheck> | null;
};
export type ResearchRun = {
  kind: "controlled" | "model"; model: string | null; budget: string | null;
  elapsedMs: number | null; timeoutMs: number | null; usage: unknown; cost: number | null;
};
export type ResearchEvaluation = ResearchEvaluationInput & {
  state: "evaluated" | "missing-sources" | "failed" | "invalid";
  questionType?: "answer" | "selection"; conclusions: readonly ResearchConclusion[];
  run?: ResearchRun; failure?: string;
};
export type ResearchEvaluator = {
  readSources(flow: Flow): Promise<unknown>;
  evaluate(input: ResearchEvaluationInput): Promise<{ receipt: unknown; run: ResearchRun; failed?: boolean }>;
};
export type ResearchReplaySample = {
  id: string; category: "repository" | "public-comparison" | "cross-discipline";
  split: "development" | "holdout" | "retired-holdout"; usedForTuning: boolean;
  repositoryRevision: string; input: ResearchEvaluationInput; model: string | null; budget: string | null;
  rerun: string;
};
export type ResearchHumanJudgment = {
  sampleId: string; report: { id: string; version: number; sha256: string }; conclusionId: string;
  locator: ResearchConclusion["locator"];
  judgment: ResearchJudgment; assessor: string; recordedAt: string;
  provenance: "synthetic" | "independent-human";
};
export type ReplanFeedback = { batchId: string; findings: string; sourcePaths?: readonly string[] };
export type DiscoveredIssue = Readonly<{ repo: string; number: number }>;

export type TaskConclusionReference = Readonly<{
  reportId: string;
  reportVersion: number;
  reportSha256: string;
  conclusionId: string | null;
}>;
export type TaskEvidenceBinding = Readonly<{
  task: string;
  dependsOn: readonly string[];
  conclusions: readonly TaskConclusionReference[];
}>;
export type TaskEvidenceScope = Readonly<{ task: string; dependsOn: readonly string[] }>;
export type TaskEvidenceObservation = TaskConclusionReference & Readonly<{
  evaluationState: ResearchEvaluation["state"] | "missing";
  nature?: ResearchConclusion["nature"];
  judgment?: ResearchJudgment;
}>;
export type TaskEvidenceWait = Readonly<{
  task: string;
  via: readonly string[];
  reference: TaskConclusionReference;
  reason: string;
  followUp: string;
}>;
export type TaskEvidenceState = Readonly<{
  task: string;
  dependsOn: readonly string[];
  status: "ready" | "waiting";
  conclusions: readonly TaskEvidenceObservation[];
  waits: readonly TaskEvidenceWait[];
}>;

export type EvidenceTask = TaskEvidenceState & {
  criteria: readonly string[];
  revision: number;
  approved?: number;
  // 沿依赖继承原始引用，补证后仍用原始定位关联同一结论的不同版本。
  sources: readonly TaskConclusionReference[];
};
export type BatchEvidence = {
  bindings: readonly TaskEvidenceBinding[];
  history: readonly {
    revision: number;
    at: number;
    operation: "bind" | "supplement" | "approve";
    tasks: readonly EvidenceTask[];
    supplement?: { reference: TaskConclusionReference; artifact: Artifact };
  }[];
  starts: readonly { task: string; version: string; id: string; reservedAt: number; thread?: string; confirmedAt?: number }[];
};

export type Phase = (typeof phases)[number];
export type PlanningRound = {
  route: PlanningRoute;
  steps: readonly PlanningStep[];
  researchVersion: number;
  reason: string;
  completed: number;
  formalDelivery?: true;
};
// 原始材料直接形成开发依据时，单独记录来源，避免把它表示为模型生成的调研或 PRD。
export type DirectPreparation = {
  repo: string;
  revision: string;
  planSha256: string;
  sourceSha256: string;
  issue?: number;
  issueRevision?: string;
  blocked?: string;
  material?: {
    instructions: string;
    paths: string[];
    dependencies: number[];
    validation: { criterion: string; procedure: string; expected: string }[];
  };
};
export type RequestMode = "normal" | "discussion";
export function isRequestMode(value: unknown): value is RequestMode {
  return value === "normal" || value === "discussion";
}

export type Flow = {
  id: string;
  readonly mode?: RequestMode;
  brief?: { planSha256: string; requestSha256: string; sourceSha256: string };
  direct?: DirectPreparation;
  goal?: {
    planSha256: string;
    sourceSha256: string;
    validation: { criterion: string; source: string; procedure: string; expected: string }[];
  };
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
export type WorkflowAdmission = {
  memberId: string; requestId: string; promptSha256: string; mode?: RequestMode; attempt?: AdmissionAttempt;
};
export type StoredFlow = { flow: Flow; planText?: string; admission?: WorkflowAdmission; scopeSha256?: string };
