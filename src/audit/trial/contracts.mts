import type { FlowHistoryRow } from "../contracts.mts";

export const trialReasons = ["planning-wait", "validation-failed", "redispatch", "evidence-gap"] as const;
export const linkNames = ["discovery", "experiment", "proposal", "issue", "reverification"] as const;
export const metricNames = ["interventions", "rework", "totalCost", "quality"] as const;
export const tokenFields = ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningOutputTokens", "totalTokens"] as const;
export type MetricName = typeof metricNames[number];
type TrialMetric = Readonly<{
  value: number;
  definition: string;
  unit: "count" | "minutes" | "CNY" | "USD" | "score" | "percent";
  evidence: string;
  complete?: boolean;
  direction?: "higher" | "lower";
}>;
export type TrialAttempt = Readonly<{
  id: string;
  origin: "host" | "device";
  stage: string;
  startedAt: number;
  status: "recorded" | "missing" | "running" | "saving";
  outcome?: "completed" | "failed" | "interrupted" | "needs-reconciliation";
  usage?: Readonly<Record<typeof tokenFields[number], number>>;
}>;
export type TrialEvent = Readonly<{
  source: string;
  row: Readonly<FlowHistoryRow>;
  finding?: Readonly<{
    reason: typeof trialReasons[number];
    scope: string;
    policyVersion: string;
    links: Readonly<Partial<Record<typeof linkNames[number], string>>>;
  }>;
  // 人工等待必须由提供方明确标注待处理事件和响应所指向的事件。
  human?: Readonly<{ role: "pending"; evidence: string } | { role: "response"; pendingId: number; evidence: string }>;
}>;
type TrialSample = Readonly<{
  id: string;
  pairId: string;
  outcome: "passed" | "failed";
  evidence: string;
  events: readonly TrialEvent[];
  usage?: readonly Readonly<{
    issue: number;
    direct: Readonly<{ attempts: readonly TrialAttempt[] }>;
    shared?: Readonly<{ flowId: string; attempts: readonly TrialAttempt[] }>;
  }>[];
  metrics: Readonly<Partial<Record<MetricName, TrialMetric>>>;
}>;
export type TrialRound = Readonly<{
  id: string;
  repository: string;
  scope: string;
  acceptanceVersion: string;
  acceptanceConditions: string;
  fixed?: Readonly<Partial<Record<"input" | "model" | "budget", string>>>;
  samples: readonly TrialSample[];
}>;
export type BehaviorCheck = Readonly<{
  pairId: string;
  kind: string;
  expected: number;
}>;
export type TrialEvidenceInput = Readonly<{
  behaviorChecks?: readonly BehaviorCheck[];
  baseline?: TrialRound;
  trial?: TrialRound;
  currentRulesVersion?: string;
  rollbackVersions?: readonly Readonly<{
    version: string;
    rulesVersion: string;
    compliant: boolean;
    verified: boolean;
    complianceEvidence: string;
    verificationEvidence: string;
  }>[];
}>;
