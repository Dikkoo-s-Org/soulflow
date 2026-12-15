import type { Artifact, Flow, Phase, PhaseTarget, StoredFlow, ReplanFeedback, WorkflowAdmission, DiscoveredIssue } from "./state.mts";
export type { Artifact, ArtifactVersion, ClarificationOrigin, DiscoveredIssue, Flow, Phase, PhaseTarget, StoredFlow } from "./state.mts";
import { createHash, randomUUID } from "node:crypto";
import type { Checkpoint, RecordEvents } from "../../audit/contracts.mts";
import type { ConversationEvent, PhaseFailureReason } from "./events.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import type { ProjectContext } from "../project-context.mts";
import { storedFlowField } from "./checkpoint.mts";
import { buildPhaseOutput, checkDocumentAcceptance, nextTargets, readDocumentEvidence, selectPlanningRound, stripDocumentEvidence } from "./phase-output.mts";
import { evaluateResearchReport } from "./research-evaluation.mts";
import type { ResearchEvaluator } from "./state.mts";
import { definitions, maxArtifactTextLength, phaseAt } from "./phases.mts";
import { createConversationQueue } from "./queue.mts";
import { validatePhaseValues } from "./phase-io.mts";

export { clarificationOrigin } from "./phase-output.mts";
export { isWorkflowRequestId } from "./checkpoint.mts";
export { maxArtifactTextLength, phases } from "./phases.mts";
export { makePhasePrompt, readPhaseOutput } from "./phase-io.mts";

export type PhaseRunResult = readonly string[] | PhaseFailureReason | "interrupted" | undefined;

type RunPhase = (flow: Flow, phase: Phase, targets: readonly PhaseTarget[], planText?: string) => Promise<PhaseRunResult>;

function documentVersion(flow: Flow, kind: "prd" | "development-plan") {
  return flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === kind);
}

function usesPrd(plan: Artifact, prd: Artifact) {
  return plan.upstream.some(parent => parent.id === prd.id && parent.version === prd.version);
}

export function currentDevelopmentPlan(flow: Flow) {
  const plan = documentVersion(flow, "development-plan");
  const prd = documentVersion(flow, "prd");
  if (plan && (!prd || usesPrd(plan, prd))) return plan;
}

export function readPlanRevision(input: unknown) {
  if (!input || typeof input !== "object" || !("version" in input) || !("text" in input)) return;
  const { version, text } = input;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return;
  if (typeof text !== "string" || text.length > maxArtifactTextLength || !text.trim()) return;
  const prdVersion = "prdVersion" in input ? input.prdVersion : undefined;
  if (prdVersion !== undefined && (typeof prdVersion !== "number" || !Number.isSafeInteger(prdVersion) || prdVersion < 1)) return;
  return { version, text: text.trim(), prdVersion };
}

export function createConversationFlows(runPhase: RunPhase, limit: number, record?: RecordEvents<ConversationEvent>,
  loadProject?: (flow: Flow) => Promise<ProjectContext>, store?: Checkpoint<StoredFlow, ConversationEvent>,
  offerDelivery?: ((flow: Flow, planText?: string, retry?: boolean) => boolean) & {
    handlesTickets?: (flow: Flow, planText?: string) => boolean;
  },
  readClarifications?: (flowId: string) => NonNullable<Flow["clarifications"]>, researchEvaluator?: ResearchEvaluator) {
  const flows: Flow[] = [];
  const planTexts = new Map<string, string>();
  const admissions = new Map<string, { flow: Flow; admission: WorkflowAdmission }>();
  const onReady = offerDelivery && ((flow: Flow, planText?: string, retry?: boolean) =>
    flow.planning?.route !== "research-only" && offerDelivery(flow, planText, retry));

  function save(flow: Flow, event: ConversationEvent, admission = admissions.get(flow.id)?.admission) {
    if (store) {
      const planText = planTexts.get(flow.id);
      return store.save(flow.id, { flow, ...(planText ? { planText } : {}), ...(admission ? { admission } : {}) }, event);
    }
    record?.(event);
    return true;
  }

  // 先读完并校验整区，避免后面的坏行导致前面的运行中对话被部分改写。
  const storedFlows = store?.load(storedFlowField) ?? [];
  // 不同对话可能占用同一受理键，逐行结构校验无法发现这种损坏。
  const restoredKeys = new Set<string>();
  for (const { flow, admission } of storedFlows) {
    if (!admission) continue;
    const key = JSON.stringify([admission.memberId, admission.requestId]);
    if (restoredKeys.has(key)) {
      throw Error(`无法恢复重复的受理记录。area="flows" id=${JSON.stringify(flow.id)} field=admission.requestId`);
    }
    restoredKeys.add(key);
  }
  for (const { flow, planText, admission } of storedFlows) {
    if (admission) admissions.set(flow.id, { flow, admission });
    if (planText) planTexts.set(flow.id, planText);
    if (flow.status === "running") {
      flow.status = "interrupted";
      const attempt = admission?.attempt;
      if (!save(flow, { kind: "flow.finished", flowId: flow.id, attemptId: attempt?.id,
        details: { status: flow.status, reason: "restart",
          ...(attempt && !attempt.started ? { reconciliation: "start-unconfirmed" } : {}) } })) {
        throw Error("无法恢复规划状态。");
      }
    }
    flows.push(flow);
  }

  function claimAdmission(flowId: string) {
    const entry = admissions.get(flowId);
    if (entry?.flow.status !== "queued" || entry.admission.attempt) return;
    const { flow, admission } = entry;
    const phaseOrdinal = flow.outputs.length;
    const phase = phaseAt(phaseOrdinal, flow.planning);
    const target = phase && nextTargets(flow, phase)[0];
    if (!phase || !target) return;
    const attempt = { id: randomUUID(), phaseOrdinal, requestVersion: flow.source.version,
      targetVersion: target.version, started: false };
    const details = { action: "admission-claimed" as const, phaseOrdinal, requestVersion: attempt.requestVersion,
      targetVersion: attempt.targetVersion };
    const updated = { ...admission, attempt };
    if (!save({ ...flow, status: "running" }, { kind: "flow.resumed", flowId, attemptId: attempt.id,
      subject: phase.title, details }, updated)) return;
    flow.status = "running";
    entry.admission = updated;
    return attempt.id;
  }

  function confirmAdmissionStart(flowId: string, attemptId: string) {
    const entry = admissions.get(flowId);
    const attempt = entry?.admission.attempt;
    if (entry?.flow.status !== "running" || !attempt || attempt.id !== attemptId || attempt.started) return false;
    const { phaseOrdinal, requestVersion, targetVersion } = attempt;
    const phase = phaseAt(phaseOrdinal, entry.flow.planning);
    if (!phase || phaseOrdinal !== entry.flow.outputs.length || requestVersion !== entry.flow.source.version) return false;
    const updated = { ...entry.admission, attempt: { ...attempt, started: true } };
    if (!save(entry.flow, { kind: "phase.started", flowId, attemptId, subject: phase.title,
      details: { phaseOrdinal, requestVersion, targetVersion } }, updated)) return false;
    entry.admission = updated;
    return true;
  }

  async function run(flow: Flow, admitted = false) {
    let phaseTitle: string | undefined;
    let failureReason: PhaseFailureReason | undefined;
    try {
      if (loadProject && !flow.project) {
        const context = await loadProject(flow);
        if (!flows.includes(flow)) return;
        flow.project = context.evidence;
        if (context.planText) planTexts.set(flow.id, context.planText);
      }
      for (let ordinal = flow.outputs.length; ; ordinal += 1) {
        const phase = phaseAt(ordinal, flow.planning);
        if (!phase) break;
        phaseTitle = phase.title;
        const answers = readClarifications?.(flow.id);
        if (answers?.length) flow.clarifications = answers;
        const targets = nextTargets(flow, phase);
        if (!admitted && !save(flow, { kind: "phase.started", flowId: flow.id, subject: phase.title })) throw Error();
        const result = await runPhase(flow, phase, targets, planTexts.get(flow.id));
        if (!flows.includes(flow)) return;
        const entry = admitted ? admissions.get(flow.id) : undefined;
        const attempt = entry?.admission.attempt;
        if (admitted && !attempt) return;
        if ((attempt && !attempt.started) || result === "interrupted") {
          flow.status = "interrupted";
          return;
        }
        const adaptiveResearch = ordinal === 0 && typeof result !== "string" && result !== undefined
          && result.length === phase.fields.length + 1;
        const values = typeof result === "string" || result === undefined
          ? result ?? "missing-output"
          : validatePhaseValues(phase, adaptiveResearch ? result.slice(0, -1) : result);
        if (typeof values === "string") {
          flow.status = "failed";
          failureReason = values;
          return;
        }
        // 路径和调研产物一起保存，恢复时沿用原判断及其产物版本。
        const research = adaptiveResearch && targets.find(target => target.kind === "research");
        const planning = research ? selectPlanningRound(flow, research.version, result.at(-1), () =>
          offerDelivery?.handlesTickets?.(flow, planTexts.get(flow.id)) === true)
          : flow.planning && { ...flow.planning, completed: ordinal + 1 };
        // 产物记录发给这一阶段的旧答案，以及本阶段在原会话内确认的新答复。
        const confirmed = readClarifications?.(flow.id) ?? flow.clarifications ?? [];
        if (confirmed.length) flow.clarifications = confirmed;
        const { output, clarificationInputs } = buildPhaseOutput(flow, phase, targets, values, confirmed, !!store);
        const researchArtifact: Artifact | undefined = output.artifacts.find(artifact => artifact.kind === "research");
        if (researchArtifact && researchEvaluator) {
          researchArtifact.researchEvaluation = await evaluateResearchReport(flow, researchArtifact, researchEvaluator);
          if (!flows.includes(flow)) return;
        }
        // 报告与对应版本的评价通过同一次检查点保存，不先发布未绑定的通过状态。
        const next = { ...flow, outputs: [...flow.outputs, output], ...(planning ? { planning } : {}) };
        const admission = entry?.admission;
        if (admission) next.status = "queued";
        const savedAdmission = admission && {
          memberId: admission.memberId, requestId: admission.requestId, promptSha256: admission.promptSha256,
        };
        if (!save(next, {
          kind: "phase.completed", flowId: flow.id, attemptId: attempt?.id, subject: phase.title,
          details: { artifacts: targets, ...(clarificationInputs.length ? { clarificationInputs } : {}),
            ...(research && planning ? { planning } : {}) },
        }, savedAdmission)) throw Error();
        if (entry && savedAdmission) entry.admission = savedAdmission;
        Object.assign(flow, next);
      }
      const clarifications = readClarifications?.(flow.id);
      if (clarifications?.length) flow.clarifications = clarifications;
      flow.status = "ready";
    } catch {
      if (!admitted || flow.status !== "queued") flow.status = "interrupted";
    } finally {
      const attempt = admitted ? admissions.get(flow.id)?.admission.attempt : undefined;
      if (flows.includes(flow) && flow.status !== "queued" && !save(flow, {
        kind: "flow.finished", flowId: flow.id, attemptId: attempt?.id,
        details: { status: flow.status, phase: phaseTitle,
          ...(failureReason ? { reason: failureReason } : {}),
          ...(attempt && !attempt.started ? { reconciliation: "start-unconfirmed" } : {}) },
      })) flow.status = "interrupted";
      if (flow.status === "ready") onReady?.(flow, planTexts.get(flow.id));
    }
  }

  const queue = createConversationQueue(flows, limit, run, flow => {
    const updated = { ...flow, status: "interrupted" as const };
    try {
      save(updated, { kind: "flow.finished", flowId: flow.id,
        details: { status: updated.status, reason: "before-claim-failed" } });
    } finally {
      flow.status = updated.status;
    }
  });
  const { atLimit, launch, wakeQueued } = queue;

  function newFlow(input: string, status: "queued" | "running", requestedBy?: string): Flow {
    const prompt = store ? scrubAuditText(input) : input;
    const id = randomUUID();
    return {
      id, prompt, title: [...(prompt.split("\n")[0] ?? prompt)].slice(0, 32).join(""),
      source: { id: `${id}/request`, version: 1, kind: "request", upstream: [] },
      status, outputs: [], ...(requestedBy ? { requestedBy } : {}),
    };
  }

  return {
    list: () => flows,
    managesAdmission: queue.managesAdmission,
    claimAdmission,
    confirmAdmissionStart,
    wakeQueued,
    setParked: queue.setParked,
    openQueue: queue.openQueue,
    closeQueue: queue.closeQueue,
    retryIssueSelection(flow: Flow) { return flow.status === "ready" && onReady?.(flow, planTexts.get(flow.id), true); },
    reopenReady() {
      for (const flow of flows) if (flow.status === "ready") onReady?.(flow, planTexts.get(flow.id));
    },
    begin(input: string, requestedBy?: string) {
      if (atLimit()) return;
      const flow = newFlow(input, "running", requestedBy);
      if (!save(flow, { kind: "request.submitted", flowId: flow.id, subject: flow.source.id, details: { text: flow.prompt } })) return null;
      flows.push(flow);
      launch(flow);
      return flow;
    },
    admit(input: string, memberId: string, requestId: string, discoveredIssue?: DiscoveredIssue):
      { status: 202; receipt: { flowId: string; status: Flow["status"] } } | { status: 409 | 503 } {
      if (!store) return { status: 503 };
      // 保留原文的 UTF-16 码元，避免脱敏或编码替换让不同请求得到同一摘要。
      const promptSha256 = createHash("sha256").update(input, "utf16le").digest("hex");
      for (const { flow, admission } of admissions.values()) {
        if (admission.memberId !== memberId || admission.requestId !== requestId) continue;
        if (admission.promptSha256 !== promptSha256 || flow.discoveredIssue?.repo !== discoveredIssue?.repo
          || flow.discoveredIssue?.number !== discoveredIssue?.number) return { status: 409 };
        wakeQueued();
        return { status: 202, receipt: { flowId: flow.id, status: flow.status } };
      }

      const flow = newFlow(input, "queued", memberId);
      if (discoveredIssue) flow.discoveredIssue = discoveredIssue;
      const admission = { memberId, requestId, promptSha256 };
      try {
        if (!save(flow, { kind: "request.submitted", flowId: flow.id, subject: flow.source.id,
          details: { text: flow.prompt, status: flow.status, ...(discoveredIssue ? { discoveredIssue } : {}) } }, admission)) return { status: 503 };
      } catch {
        return { status: 503 };
      }
      admissions.set(flow.id, { flow, admission });
      flows.push(flow);
      wakeQueued();
      return { status: 202, receipt: { flowId: flow.id, status: flow.status } };
    },
    resume(flow: Flow, actor?: string): 200 | 409 | 503 {
      if (flow.status !== "interrupted") return 409;
      const admission = admissions.get(flow.id)?.admission;
      if (admission ? admission.memberId !== actor || admission.attempt : atLimit()) return 409;
      const status = admission ? "queued" : "running";
      if (!save({ ...flow, status }, { kind: "flow.resumed", flowId: flow.id,
        details: { completedPhases: flow.outputs.length } })) return 503;
      flow.status = status;
      if (admission) wakeQueued();
      else launch(flow);
      return 200;
    },
    replan(flow: Flow, feedback: ReplanFeedback, actor?: string): 200 | 409 | 503 {
      if (!flows.includes(flow) || flow.status !== "ready" || !loadProject || atLimit() || !currentDevelopmentPlan(flow)
        || (flow.requestedBy && flow.requestedBy !== actor) || !feedback.findings.trim()) return 409;
      const { project, planning, ...current } = flow;
      const previousRevision = project?.repository?.revision;
      const updated: Flow = { ...current, status: "running", outputs: [],
        planHistory: [...(flow.planHistory ?? []), ...flow.outputs.flatMap(output => output.artifacts)],
        ...(planning ? { planningHistory: [...(flow.planningHistory ?? []), planning] } : {}),
        replan: { batchId: feedback.batchId, findings: scrubAuditText(feedback.findings),
          ...(feedback.sourcePaths?.length ? { sourcePaths: feedback.sourcePaths } : {}),
          ...(previousRevision ? { previousRevision } : {}) },
        ...(actor ? { requestedBy: actor } : {}) };
      const planText = planTexts.get(flow.id);
      planTexts.delete(flow.id);
      if (!save(updated, { kind: "flow.resumed", flowId: flow.id, subject: feedback.batchId,
        details: { action: "replan", previousRevision, retainedArtifacts: updated.planHistory?.length } })) {
        if (planText) planTexts.set(flow.id, planText);
        return 503;
      }
      Object.assign(flow, updated);
      delete flow.project;
      delete flow.planning;
      launch(flow);
      return 200;
    },
    reviseDocument(flow: Flow, kind: "prd" | "development-plan",
      revision: NonNullable<ReturnType<typeof readPlanRevision>>): 200 | 409 | 422 | 503 {
      const document = documentVersion(flow, kind);
      if (!flows.includes(flow) || flow.status !== "ready" || !document || document.version !== revision.version) return 409;
      const prd = documentVersion(flow, "prd");
      const newerPrd = kind === "development-plan" && prd && !usesPrd(document, prd) ? prd : undefined;
      if (kind === "development-plan" && ((revision.prdVersion !== undefined && prd?.version !== revision.prdVersion)
        || (newerPrd && revision.prdVersion !== newerPrd.version))) return 409;
      const text = store ? scrubAuditText(revision.text) : revision.text;
      const effectiveText = stripDocumentEvidence(text);
      if (!effectiveText) return 422;
      if (!newerPrd && stripDocumentEvidence(document.sections[0]?.text ?? "") === effectiveText) return 422;

      const replaces = { id: document.id, version: document.version };
      const upstream = newerPrd ? document.upstream.map(parent => parent.id === newerPrd.id
        ? { id: newerPrd.id, version: newerPrd.version } : parent) : document.upstream;
      const revised = checkDocumentAcceptance({ ...document, version: document.version + 1, replaces, upstream,
        ...readDocumentEvidence([{ title: definitions[kind].fields[0], text }], document.repositorySource,
          document.conclusions ?? [], flow.project?.planningSources?.files.filter(file => file.status === "read").map(file => file.path) ?? []) },
      [...flow.outputs.flatMap(output => output.artifacts), ...(flow.planHistory ?? [])], flow);
      const oldDrafts = flow.outputs.flatMap(output => output.artifacts).filter(artifact => artifact.kind === "ticket-drafts");
      // 旧草稿引用的是原计划，留在历史中，避免显示为改版后的执行依据。
      const planHistory = [...(flow.planHistory ?? []), document, ...oldDrafts];
      const outputs = flow.outputs.map(output => ({
        ...output, artifacts: output.artifacts.filter(artifact => artifact.kind !== "ticket-drafts")
          .map(artifact => artifact === document ? revised : artifact),
      })).filter(output => output.artifacts.length > 0);
      if (!save({ ...flow, planHistory, outputs }, { kind: kind === "prd" ? "prd.revised" : "plan.revised", flowId: flow.id, subject: document.id,
        details: { previousVersion: document.version, version: revised.version, upstream,
          archivedDrafts: oldDrafts.map(({ id, version }) => ({ id, version })) } })) return 503;
      Object.assign(flow, { planHistory, outputs });
      if (kind === "development-plan") onReady?.(flow, planTexts.get(flow.id));
      return 200;
    },
    reset() {
      for (const flow of flows) {
        if (flow.status === "running") record?.({ kind: "flow.finished", flowId: flow.id, details: { status: "reset" } });
      }
      flows.length = 0;
      admissions.clear();
      planTexts.clear();
    },
    settled: queue.settled,
  };
}
