import type { Artifact, Flow, Phase, PhaseTarget, StoredFlow, ReplanFeedback, WorkflowAdmission, DiscoveredIssue, RequestMode } from "./state.mts";
export type { Artifact, ArtifactVersion, ClarificationOrigin, DiscoveredIssue, Flow, Phase, PhaseTarget, StoredFlow } from "./state.mts";
import { sha256Hex, sha256HexPattern } from "../../integrity/sha256.mts";
import { randomUUID } from "node:crypto";
import type { Checkpoint, RecordEvents } from "../../audit/contracts.mts";
import type { ConversationEvent, PhaseFailureReason } from "./events.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import type { ProjectContext } from "../project-context.mts";
import { admissionDigest, scopeDigest, storedFlowField, verifySubmissions } from "./checkpoint.mts";
import { bindBrief, briefCurrent, deliveryRound, goalRequirements, prepareGoal, usesBrief } from "./goal.mts";
import { buildPhaseOutput, checkDocumentAcceptance, discussionRestricted, nextTargets, readDocumentEvidence, selectPlanningRound, stripDocumentEvidence, trimDocument } from "./phase-output.mts";
import { evaluateResearchReport, isStoredResearchEvaluation, researchReport } from "./research-evaluation.mts";
import type { ResearchEvaluator, TaskConclusionReference, TaskEvidenceBinding, TaskEvidenceObservation,
  TaskEvidenceScope, TaskEvidenceState, TaskEvidenceWait } from "./state.mts";
import { definitions, maxArtifactTextLength, phaseAt } from "./phases.mts";
import { createConversationQueue } from "./queue.mts";
import { directPlanCurrent, prepareDirectPlan, validatePhaseValues } from "./phase-io.mts";

export { clarificationOrigin } from "./phase-output.mts";
export { isWorkflowRequestId } from "./checkpoint.mts";
export { isRequestMode } from "./state.mts";
export { maxArtifactTextLength, phases } from "./phases.mts";
export { makePhasePrompt, readPhaseOutput } from "./phase-io.mts";

export type PhaseRunResult = readonly string[] | PhaseFailureReason | "interrupted" | undefined;

export type PhaseContinuation = {
  current(): string | undefined;
  reopen(confirmed: NonNullable<Flow["clarifications"]>): boolean;
};

type RunPhase = (flow: Flow, phase: Phase, targets: readonly PhaseTarget[], planText?: string,
  continuation?: PhaseContinuation) => Promise<PhaseRunResult>;

function documentVersion(flow: Flow, kind: "requirements" | "prd" | "development-plan") {
  return flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === kind);
}

function usesPrd(plan: Artifact, prd: Artifact) {
  return plan.upstream.some(parent => parent.id === prd.id && parent.version === prd.version);
}

export function currentDevelopmentPlan(flow: Flow) {
  if (flow.goal || flow.brief || usesBrief(flow.planning) || flow.planning?.route === "goal") return;
  if (flow.direct && (flow.direct.blocked || !directPlanCurrent(flow))) return;
  const plan = documentVersion(flow, "development-plan");
  const prd = documentVersion(flow, "prd");
  if (plan && (!prd || usesPrd(plan, prd))) return plan;
}

export function currentGitHubBasis(flow: Flow, planText?: string) {
  if (flow.brief || usesBrief(flow.planning)) {
    return flow.status === "ready" && briefCurrent(flow, planText) ? documentVersion(flow, "requirements") : undefined;
  }
  if (flow.goal || flow.planning?.route === "goal") {
    return flow.status === "ready" ? goalRequirements(flow, planText) : undefined;
  }
  return currentDevelopmentPlan(flow);
}

export function readPlanRevision(input: unknown) {
  if (!input || typeof input !== "object" || !("version" in input) || !("text" in input)) return;
  const { version, text } = input;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return;
  if (typeof text !== "string" || text.length > maxArtifactTextLength || !text.trim()) return;
  const prdVersion = "prdVersion" in input ? input.prdVersion : undefined;
  if (prdVersion !== undefined && (typeof prdVersion !== "number" || !Number.isSafeInteger(prdVersion) || prdVersion < 1)) return;
  return { version, text: trimDocument(text), prdVersion };
}

// 此结果只描述证据依赖，不能充当认领、批准或模型启动许可。
export function inspectTaskEvidence(flow: Flow, scope: readonly TaskEvidenceScope[], input: unknown):
  { bindings: readonly TaskEvidenceBinding[]; tasks: readonly TaskEvidenceState[] } {
  const object = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();
  const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
  function fail(message: string): never {
    throw Error(`任务证据绑定无效：${message}`);
  }
  const expected = new Map(scope.map(task => [task.task, task]));
  if (!scope.length || expected.size !== scope.length || scope.some(task => !text(task.task)
    || !Array.isArray(task.dependsOn) || new Set(task.dependsOn).size !== task.dependsOn.length
    || task.dependsOn.some(parent => !text(parent) || !expected.has(parent) || parent === task.task))) {
    fail("原批次任务或依赖不可核对。");
  }
  if (!Array.isArray(input) || input.length !== scope.length) fail("必须提交完整任务集合。");
  const entries = input as unknown[];
  const supplied = new Map<string, TaskEvidenceBinding>();
  const reports = flow.outputs.flatMap(output => output.artifacts).filter(artifact => artifact.kind === "research");
  const byReport = new Map(reports.map(report => [report.id, report]));
  if (byReport.size !== reports.length) fail("当前调研报告不唯一。");
  for (const value of entries) {
    if (!object(value) || !exact(value, ["task", "dependsOn", "conclusions"]) || !text(value.task)
      || !expected.has(value.task) || supplied.has(value.task)
      || !Array.isArray(value.dependsOn) || !Array.isArray(value.conclusions)) {
      fail("存在漏项、重复任务、未知任务或缺少显式依赖。");
    }
    const entry = value as Record<string, unknown> & { task: string; dependsOn: unknown[]; conclusions: unknown[] };
    const task = expected.get(entry.task);
    if (!task || entry.dependsOn.length !== task.dependsOn.length
      || new Set(entry.dependsOn).size !== entry.dependsOn.length
      || entry.dependsOn.some(parent => !text(parent) || !task.dependsOn.includes(parent))) {
      fail("依赖必须完整匹配原批次；无依赖也须显式提交空数组。");
    }
    const references: TaskConclusionReference[] = [];
    const seen = new Set<string>();
    for (const candidate of entry.conclusions) {
      if (!object(candidate) || !exact(candidate, ["reportId", "reportVersion", "reportSha256", "conclusionId"])
        || !text(candidate.reportId) || typeof candidate.reportVersion !== "number"
        || !Number.isSafeInteger(candidate.reportVersion) || candidate.reportVersion < 1
        || typeof candidate.reportSha256 !== "string" || !sha256HexPattern.test(candidate.reportSha256)
        || candidate.conclusionId !== null && !text(candidate.conclusionId)) {
        fail("结论引用必须明确包含报告、版本、摘要和结论标识。");
      }
      const reference = candidate as unknown as TaskConclusionReference;
      const artifact = byReport.get(reference.reportId);
      if (!artifact || artifact.version !== reference.reportVersion
        || researchReport(artifact).sha256 !== reference.reportSha256) fail("报告不存在或版本不符。");
      const evaluation = artifact.researchEvaluation;
      const conclusion = evaluation?.conclusions.find(item => item.id === reference.conclusionId);
      if (reference.conclusionId === null ? !!evaluation?.conclusions.length : !conclusion) {
        fail("结论不存在；只有报告尚无结论时才能显式引用空结论。");
      }
      const key = JSON.stringify([reference.reportId, reference.reportVersion, reference.reportSha256, reference.conclusionId]);
      if (seen.has(key)) fail("同一任务重复引用结论。");
      seen.add(key);
      references.push({ reportId: reference.reportId, reportVersion: reference.reportVersion,
        reportSha256: reference.reportSha256, conclusionId: reference.conclusionId });
    }
    supplied.set(entry.task, { task: entry.task, dependsOn: [...task.dependsOn], conclusions: references });
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function checkCycle(id: string) {
    if (visiting.has(id)) fail("依赖形成循环。");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const parent of expected.get(id)?.dependsOn ?? []) checkCycle(parent);
    visiting.delete(id);
    visited.add(id);
  }
  for (const task of scope) checkCycle(task.task);
  const bindings = scope.map(task => {
    const binding = supplied.get(task.task);
    if (!binding) return fail("必须提交完整任务集合。");
    return binding;
  });
  const states = new Map<string, TaskEvidenceState>();
  function inspect(id: string): TaskEvidenceState {
    const cached = states.get(id);
    if (cached) return cached;
    const binding = supplied.get(id);
    if (!binding) return fail("依赖任务不存在。");
    const conclusions: TaskEvidenceObservation[] = [];
    const waits: TaskEvidenceWait[] = [];
    for (const reference of binding.conclusions) {
      const artifact = byReport.get(reference.reportId);
      if (!artifact) return fail("报告不存在。");
      const evaluation = artifact.researchEvaluation;
      const valid = evaluation && isStoredResearchEvaluation(evaluation, artifact, flow);
      const evaluationState = !evaluation ? "missing" as const : !valid ? "invalid" as const : evaluation.state;
      const conclusion = valid ? evaluation.conclusions.find(item => item.id === reference.conclusionId) : undefined;
      conclusions.push({ ...reference, evaluationState,
        ...(conclusion ? { nature: conclusion.nature, judgment: conclusion.judgment } : {}) });
      const missingComparison = evaluation?.questionType === "selection" && conclusion?.checks
        ? Object.values(conclusion.checks).some(check => check.judgment === "missing") : false;
      // 报告汇总可能包含其他结论缺失的来源，只沿本条引用判断。
      const comparable = evaluationState === "evaluated" || evaluationState === "missing-sources"
        && conclusion?.evidence.every(evidence => evidence.status === "read");
      if (!comparable || !conclusion || conclusion.judgment !== "supported" || missingComparison) {
        const reason = !comparable ? `报告评价状态为 ${evaluationState}。`
          : !conclusion ? "没有可核对的结论。"
            : missingComparison ? "选型结论仍有未完成的比较检查。" : `结论评价为 ${conclusion.judgment}。`;
        waits.push({ task: id, via: [id], reference: { ...reference }, reason,
          followUp: conclusion?.followUp ?? "补充可核对来源并完成服务端独立评价；之后重新复核和批准受影响任务。" });
      }
    }
    for (const parent of binding.dependsOn) {
      for (const wait of inspect(parent).waits) {
        if (!waits.some(item => item.task === wait.task && item.reference === wait.reference)) {
          waits.push({ ...wait, via: [id, ...wait.via] });
        }
      }
    }
    const state: TaskEvidenceState = { task: id, dependsOn: [...binding.dependsOn],
      status: waits.length ? "waiting" : "ready", conclusions, waits };
    states.set(id, state);
    return state;
  }
  return { bindings, tasks: scope.map(task => inspect(task.task)) };
}

export function createConversationFlows(runPhase: RunPhase, limit: number, record?: RecordEvents<ConversationEvent>,
  loadProject?: (flow: Flow) => Promise<ProjectContext>, store?: Checkpoint<StoredFlow, ConversationEvent>,
  offerDelivery?: ((flow: Flow, planText?: string, retry?: boolean) => boolean) & {
    handlesTickets?: (flow: Flow, planText?: string) => boolean;
    directTarget?: (flow: Flow, planText: string) => { issue?: number } | undefined;
  },
  readClarifications?: (flowId: string) => NonNullable<Flow["clarifications"]>, researchEvaluator?: ResearchEvaluator) {
  const flows: Flow[] = [];
  const planTexts = new Map<string, string>();
  const admissions = new Map<string, { flow: Flow; admission: WorkflowAdmission }>();
  const mayOffer = (flow: Flow) => flow.mode !== "discussion" && flow.planning?.route !== "research-only"
    && (!!flow.discoveredIssue || !discussionRestricted(flow.prompt));
  const onReady = offerDelivery && ((flow: Flow, planText?: string, retry?: boolean) =>
    mayOffer(flow) && offerDelivery(flow, planText, retry));

  function save(flow: Flow, event: ConversationEvent, admission = admissions.get(flow.id)?.admission) {
    if (store) {
      const planText = planTexts.get(flow.id);
      const scope = flow.mode ? { scopeSha256: scopeDigest(flow, admission) } : {};
      const item = { flow, ...(planText ? { planText } : {}), ...(admission ? { admission } : {}), ...scope };
      return store.save(flow.id, item, event.kind === "request.submitted"
        ? { ...event, details: { ...event.details, ...scope } } : event);
    }
    record?.(event);
    return true;
  }

  // 先读完并校验整区，避免后面的坏行导致前面的运行中对话被部分改写。
  const storedFlows = store?.load(storedFlowField, { kind: "request.submitted", verify: verifySubmissions }) ?? [];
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

  // 阶段结束与释放领取记录必须同时落库。保存失败或启动未确认时仍由原尝试占有。
  function saveSettledPhase(flow: Flow, event: ConversationEvent, entry?: { admission: WorkflowAdmission }) {
    if (!entry) return save(flow, event);
    const { attempt: _settled, ...admission } = entry.admission;
    if (!save(flow, event, admission)) return false;
    entry.admission = admission;
    return true;
  }

  async function run(flow: Flow, admitted = false) {
    let phaseTitle: string | undefined;
    let failureReason: PhaseFailureReason | undefined;
    let terminalSaved = false;
    try {
      if (loadProject && !flow.project) {
        const context = await loadProject(flow);
        if (!flows.includes(flow)) return;
        flow.project = context.evidence;
        if (context.planText) planTexts.set(flow.id, context.planText);
      }
      // 只有正式受理队列可以直接整理材料。尚未调用模型，不创建模型领取、启动或完成回执。
      const planText = planTexts.get(flow.id);
      const entry = admitted ? admissions.get(flow.id) : undefined;
      if (entry && mayOffer(flow)
        && !entry.admission.attempt && flow.status === "queued" && !flow.outputs.length
        && !flow.planning && !flow.direct && planText?.trim() && entry.admission.promptSha256 === admissionDigest(flow.prompt)) {
        const target = offerDelivery?.directTarget?.(flow, planText);
        const prepared = target && prepareDirectPlan(flow, sha256Hex(planText), target.issue);
        if (prepared) {
          const next: Flow = { ...flow, ...prepared, status: "ready" };
          if (!save(next, { kind: "flow.finished", flowId: flow.id, details: { status: "ready" } })) return;
          Object.assign(flow, next);
          terminalSaved = true;
          return;
        }
      }
      for (let ordinal = flow.outputs.length; ; ordinal += 1) {
        const phase = phaseAt(ordinal, flow.planning);
        if (!phase) break;
        phaseTitle = phase.title;
        const answers = readClarifications?.(flow.id);
        if (answers?.length) flow.clarifications = answers;
        const targets = nextTargets(flow, phase);
        if (!admitted && !save(flow, { kind: "phase.started", flowId: flow.id, subject: phase.title })) throw Error();
        const entry = admitted ? admissions.get(flow.id) : undefined;
        const requestVersion = flow.source.version;
        const targetVersions = JSON.stringify(targets);
        function current() {
          if (!flows.includes(flow) || flow.status !== "running" || flow.outputs.length !== ordinal
            || flow.source.version !== requestVersion || !phase || phaseAt(ordinal, flow.planning)?.title !== phase.title
            || JSON.stringify(nextTargets(flow, phase)) !== targetVersions) return;
          if (!admitted) return flow.id;
          const claim = entry?.admission.attempt;
          if (entry?.flow !== flow || admissions.get(flow.id) !== entry || !claim?.started
            || claim.phaseOrdinal !== ordinal || claim.requestVersion !== requestVersion
            || claim.targetVersion !== targets[0]?.version || entry.admission.memberId !== flow.requestedBy) return;
          return claim.id;
        }
        const result = await runPhase(flow, phase, targets, planTexts.get(flow.id), {
          current,
          reopen(confirmed) {
            if (!current() || !confirmed.length) return false;
            const answers = readClarifications?.(flow.id) ?? [...(flow.clarifications ?? []), ...confirmed];
            if (!confirmed.every(item => answers.some(answer => answer.cardId === item.cardId
              && answer.questionId === item.questionId && answer.question === item.question && answer.answer === item.answer
              && JSON.stringify(answer.origin) === JSON.stringify(item.origin)))) return false;
            const next: Flow = { ...flow, clarifications: answers, status: entry ? "queued" : "running" };
            if (entry) {
              // 保留原受理键及当前调度任务。下一次取得共享执行位时重新领取同一阶段。
              if (!saveSettledPhase(next, { kind: "flow.resumed", flowId: flow.id,
                details: { completedPhases: ordinal } }, entry)) return false;
            } else if (!save(next, { kind: "phase.started", flowId: flow.id, subject: phase.title })) return false;
            Object.assign(flow, next);
            return true;
          },
        });
        if (!flows.includes(flow)) return;
        const attempt = entry?.admission.attempt;
        if (admitted && !attempt) return;
        if ((attempt && !attempt.started) || result === "interrupted") {
          if (attempt?.started && current() === attempt.id) {
            terminalSaved = saveSettledPhase({ ...flow, status: "interrupted" }, {
              kind: "flow.finished", flowId: flow.id, attemptId: attempt.id,
              details: { status: "interrupted", phase: phaseTitle },
            }, entry);
          }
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
        const research = (adaptiveResearch || flow.mode === "discussion") && targets.find(target => target.kind === "research");
        const decision = adaptiveResearch ? result.at(-1) : undefined;
        const planning = research ? selectPlanningRound(flow, research.version, decision, () =>
          offerDelivery?.handlesTickets?.(flow, planTexts.get(flow.id)) === true)
          : flow.planning && { ...flow.planning, completed: ordinal + 1 };
        // 产物记录发给这一阶段的旧答案，以及本阶段在原会话内确认的新答复。
        const confirmed = readClarifications?.(flow.id) ?? flow.clarifications ?? [];
        if (confirmed.length) flow.clarifications = confirmed;
        const { output, clarificationInputs } = buildPhaseOutput(flow, phase, targets, values, confirmed, !!store);
        const next: Flow = { ...flow, outputs: [...flow.outputs, output], ...(planning ? { planning } : {}) };
        if (research && planning && planning.route !== "research-only" && entry && planText?.trim()
          && entry.admission.promptSha256 === admissionDigest(flow.prompt)
          && (planning.formalDelivery || offerDelivery?.handlesTickets?.(flow, planText))) {
          const target = offerDelivery?.directTarget?.(flow, planText);
          if (target) {
            const goal = target.issue === undefined && prepareGoal(next, decision, planText);
            if (goal) Object.assign(next, goal);
            else next.planning = deliveryRound(flow, planning, decision, target.issue);
          }
        }
        const researchArtifact = output.artifacts.find(artifact => artifact.kind === "research");
        if (usesBrief(next.planning) && planText && entry) {
          next.brief = bindBrief(next, sha256Hex(planText), admissionDigest(entry.admission.requestId));
        }
        // 中间调查仅作未核实材料，真正交付的调研报告仍绑定独立评价。
        if (researchArtifact && researchEvaluator && !next.goal && !next.brief) {
          researchArtifact.researchEvaluation = await evaluateResearchReport(flow, researchArtifact, researchEvaluator);
          if (!flows.includes(flow)) return;
        }
        if (entry) next.status = "queued";
        if (!saveSettledPhase(next, {
          kind: "phase.completed", flowId: flow.id, attemptId: attempt?.id, subject: phase.title,
          details: { artifacts: targets, ...(clarificationInputs.length ? { clarificationInputs } : {}),
            ...(research && next.planning ? { planning: next.planning } : {}) },
        }, entry)) throw Error();
        Object.assign(flow, next);
      }
      const clarifications = readClarifications?.(flow.id);
      if (clarifications?.length) flow.clarifications = clarifications;
      flow.status = "ready";
    } catch {
      if (!admitted || flow.status !== "queued") flow.status = "interrupted";
    } finally {
      const attempt = admitted ? admissions.get(flow.id)?.admission.attempt : undefined;
      if (!terminalSaved && flows.includes(flow) && flow.status !== "queued" && !save(flow, {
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

  function newFlow(input: string, status: "queued" | "running", mode: RequestMode, requestedBy?: string): Flow {
    const prompt = store ? scrubAuditText(input) : input;
    const id = randomUUID();
    return {
      id, prompt, title: [...(prompt.split("\n")[0] ?? prompt)].slice(0, 32).join(""),
      source: { id: `${id}/request`, version: 1, kind: "request", upstream: [] },
      status, outputs: [], ...(requestedBy ? { requestedBy } : {}), ...(store || mode === "discussion" ? { mode } : {}),
    };
  }

  const service = {
    list: () => flows,
    async evaluateSupplement(flow: Flow, artifact: Artifact) {
      if (!researchEvaluator || !flows.includes(flow) || flow.status !== "ready") return;
      return evaluateResearchReport(flow, artifact, researchEvaluator);
    },
    admissionOpen: () => !!store && queue.isOpen(),
    managesAdmission: queue.managesAdmission,
    planningStarted(flowId: string) {
      const entry = admissions.get(flowId);
      return entry?.flow.status === "running" ? entry.admission.attempt?.started : undefined;
    },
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
    begin(input: string, requestedBy?: string, mode: RequestMode = "normal") {
      if (atLimit()) return;
      const flow = newFlow(input, "running", mode, requestedBy);
      if (!save(flow, { kind: "request.submitted", flowId: flow.id, subject: flow.source.id,
        details: { text: flow.prompt, mode, requestVersion: flow.source.version } })) return null;
      flows.push(flow);
      launch(flow);
      return flow;
    },
    admit(input: string, memberId: string, requestId: string, discoveredIssue?: DiscoveredIssue, mode: RequestMode = "normal"):
      { status: 202; receipt: { flowId: string; status: Flow["status"] } } | { status: 409 | 503 } {
      if (!store) return { status: 503 };
      if (discoveredIssue && mode === "discussion") return { status: 409 };
      const promptSha256 = admissionDigest(input);
      for (const { flow, admission } of admissions.values()) {
        if (admission.memberId !== memberId || admission.requestId !== requestId) continue;
        if ((admission.mode ?? "normal") !== mode || admission.promptSha256 !== promptSha256 || flow.discoveredIssue?.repo !== discoveredIssue?.repo
          || flow.discoveredIssue?.number !== discoveredIssue?.number) return { status: 409 };
        wakeQueued();
        return { status: 202, receipt: { flowId: flow.id, status: flow.status } };
      }

      const flow = newFlow(input, "queued", mode, memberId);
      if (discoveredIssue) flow.discoveredIssue = discoveredIssue;
      const admission = { memberId, requestId, promptSha256, mode };
      try {
        if (!save(flow, { kind: "request.submitted", flowId: flow.id, subject: flow.source.id,
          details: { text: flow.prompt, status: flow.status, mode, requestVersion: flow.source.version,
            ...(discoveredIssue ? { discoveredIssue } : {}) } }, admission)) return { status: 503 };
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
      // 未署名的旧流程可以接管，新提交的发起人已随原事件固定。
      const bound = flow.requestedBy || (store && flow.mode);
      if (!flows.includes(flow) || flow.status !== "ready" || !loadProject || atLimit()
        || (!currentGitHubBasis(flow) && !(flow.direct?.blocked && directPlanCurrent(flow)))
        || (bound && flow.requestedBy !== actor) || !feedback.findings.trim()) return 409;
      const { project, planning, direct, goal, brief, ...current } = flow;
      const readmit = !!(direct || goal || brief) && admissions.has(flow.id);
      const previousRevision = project?.repository?.revision;
      // 换版时才归档旧需求，确保后续正文接续版本并能追溯原验收。
      const history = flow.outputs.flatMap(output => output.artifacts);
      const requirements = goal && goalRequirements(flow);
      if (requirements) history.push(requirements);
      const updated: Flow = { ...current, status: readmit ? "queued" : "running", outputs: [],
        planHistory: [...(flow.planHistory ?? []), ...history],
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
      delete flow.direct;
      delete flow.goal;
      delete flow.brief;
      if (readmit) wakeQueued();
      else launch(flow);
      return 200;
    },
    reviseDocument(flow: Flow, kind: "prd" | "development-plan",
      revision: NonNullable<ReturnType<typeof readPlanRevision>>): 200 | 409 | 422 | 503 {
      // 原文整理的计划必须通过重新冻结原始材料改版，手改正文不能继续使用原来源证明。
      if (flow.direct) return 409;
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
  return service;
}
