import type { TrialEvidenceInput } from "../../../src/audit/report.mts";

export type EvidenceRound = NonNullable<TrialEvidenceInput["baseline"]>;
export type EvidenceSample = EvidenceRound["samples"][number];
export type EvidenceEvent = EvidenceSample["events"][number];
type EvidenceAttempt = NonNullable<EvidenceSample["usage"]>[number]["direct"]["attempts"][number];

export function evidenceEvent(id: number, at: number, kind: string, details: unknown = null,
  attemptId: string | null = "private-attempt"): EvidenceEvent {
  return { source: "private-source", row: { id, at, kind, details, attemptId, version: 1,
    flowId: "private-flow", subject: "private-subject" } };
}

export function evidenceAttempt(id: string, tokens: number, overrides: Partial<EvidenceAttempt> = {}): EvidenceAttempt {
  return { id, origin: "host", stage: "development", startedAt: 1, status: "recorded", outcome: "completed",
    usage: { inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: tokens }, ...overrides };
}

export function evidenceSample(id: string, interventions: number, overrides: Partial<EvidenceSample> = {}): EvidenceSample {
  return { id, pairId: id, outcome: "passed", evidence: `private-result-${id}`, events: [],
    usage: [{ issue: 386, direct: { attempts: [] } }],
    metrics: {
      interventions: { value: interventions, definition: "private-intervention-rule", unit: "count", evidence: "private-interventions" },
      rework: { value: 2, definition: "private-rework-rule", unit: "count", evidence: "private-rework" },
      totalCost: { value: 30, definition: "private-cost-rule", unit: "CNY", evidence: "private-cost", complete: true },
      quality: { value: 95, definition: "private-quality-rule", unit: "percent", evidence: "private-quality" },
    }, ...overrides };
}

export function evidenceRound(id: string, samples: readonly EvidenceSample[], overrides: Partial<EvidenceRound> = {}): EvidenceRound {
  return { id, repository: "private-repository", scope: "private-scope", acceptanceVersion: "private-acceptance",
    acceptanceConditions: "private-conditions", fixed: { input: "private-input", model: "private-model", budget: "private-budget" },
    samples, ...overrides };
}

export function pairedEvidence(before = evidenceSample("private-pair", 10), after = evidenceSample("private-pair", 3)): TrialEvidenceInput {
  return { baseline: evidenceRound("private-before", [before]), trial: evidenceRound("private-after", [after]) };
}

export function withFinding(event: EvidenceEvent, reason: NonNullable<EvidenceEvent["finding"]>["reason"]): EvidenceEvent {
  return { ...event, finding: { reason, scope: "private-scope", policyVersion: "private-policy",
    links: { discovery: "private-discovery", experiment: "private-experiment", proposal: "private-proposal",
      issue: "private-issue", reverification: "private-reverification" } } };
}

export function recordedZeroSample(id: string, interventions: number): EvidenceSample {
  return evidenceSample(id, interventions, {
    events: [
      evidenceEvent(1, 10, "request.submitted", { queued: true }, null),
      evidenceEvent(2, 10, "flow.resumed", { reason: "admission-claimed" }),
      evidenceEvent(3, 10, "phase.started"),
    ],
    usage: [{ issue: 386, direct: { attempts: [evidenceAttempt("zero", 0)] } }],
  });
}
