import type { Artifact, ArtifactVersion, ClarificationOrigin, Flow, Phase, PhaseTarget, StoredFlow, ArtifactKind, ReplanFeedback, WorkflowAdmission, DiscoveredIssue } from "./conversation-state.mts";
export type { Artifact, ArtifactVersion, ClarificationOrigin, DiscoveredIssue, Flow, Phase, PhaseTarget, StoredFlow } from "./conversation-state.mts";
import { createHash, randomUUID } from "node:crypto";
import type { Checkpoint, RecordEvents } from "../audit/contracts.mts";
import type { ConversationEvent } from "./conversation-events.mts";
import { scrubAuditText } from "../audit/redaction.mts";
import type { ProjectContext } from "./project-context.mts";
import { isRepositorySource, storedFlowField } from "./conversation-checkpoint.mts";
import { definitions, maxArtifactTextLength, phases } from "./conversation-phases.mts";

export { isWorkflowRequestId } from "./conversation-checkpoint.mts";
export { maxArtifactTextLength, phases } from "./conversation-phases.mts";
export { makePhasePrompt, readPhaseOutput } from "./conversation-phase-io.mts";

type RunPhase = (flow: Flow, phase: Phase, targets: readonly PhaseTarget[], planText?: string) => Promise<readonly string[] | "interrupted" | undefined>;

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

export function clarificationOrigin(flow: Flow, phase: Phase, targets: readonly PhaseTarget[]): ClarificationOrigin {
  const requirement = targets.find(target => target.kind === "requirements")
    ?? flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements");
  const revision = flow.project?.repository?.revision;
  return { phase: phase.title, request: { id: flow.source.id, version: flow.source.version },
    ...(requirement ? { requirements: { id: requirement.id, version: requirement.version } } : {}),
    ...(revision ? { revision } : {}) };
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

function nextTargets(flow: Flow, phase: Phase): PhaseTarget[] {
  const versions = new Map<ArtifactKind, ArtifactVersion>([[flow.source.kind, flow.source]]);
  for (const { artifacts } of flow.outputs) {
    for (const artifact of artifacts) versions.set(artifact.kind, artifact);
  }
  return phase.artifacts.map(kind => {
    // 同阶段的开发计划引用本阶段待生成的 PRD。阶段成功后一次性记录两份产物。
    const upstream = definitions[kind].upstream.map(source => {
      const artifact = versions.get(source);
      if (!artifact) throw new Error(`Missing upstream artifact: ${source}`);
      return { id: artifact.id, version: artifact.version };
    });
    const previous = [...(flow.planHistory ?? [])].reverse().find(item => item.kind === kind);
    const replaces = previous && { id: previous.id, version: previous.version };
    const target = { kind, id: previous?.id ?? `${flow.id}/${kind}`, version: (previous?.version ?? 0) + 1, upstream,
      ...(replaces ? { replaces } : {}) };
    versions.set(kind, target);
    return target;
  });
}

export function createConversationFlows(runPhase: RunPhase, limit: number, record?: RecordEvents<ConversationEvent>,
  loadProject?: (flow: Flow) => Promise<ProjectContext>, store?: Checkpoint<StoredFlow, ConversationEvent>,
  onReady?: (flow: Flow, planText?: string, retry?: boolean) => boolean,
  readClarifications?: (flowId: string) => NonNullable<Flow["clarifications"]>) {
  const flows: Flow[] = [];
  const planTexts = new Map<string, string>();
  const running = new Set<Promise<void>>();
  const admissions = new Map<string, { flow: Flow; admission: WorkflowAdmission }>();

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
    const phase = phases[phaseOrdinal];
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
    const phase = phases[phaseOrdinal];
    if (!phase || phaseOrdinal !== entry.flow.outputs.length || requestVersion !== entry.flow.source.version) return false;
    const updated = { ...entry.admission, attempt: { ...attempt, started: true } };
    if (!save(entry.flow, { kind: "phase.started", flowId, attemptId, subject: phase.title,
      details: { phaseOrdinal, requestVersion, targetVersion } }, updated)) return false;
    entry.admission = updated;
    return true;
  }

  async function run(flow: Flow, admitted = false) {
    let phaseTitle: string | undefined;
    try {
      if (loadProject && !flow.project) {
        const context = await loadProject(flow);
        if (!flows.includes(flow)) return;
        flow.project = context.evidence;
        if (context.planText) planTexts.set(flow.id, context.planText);
      }
      for (const phase of phases.slice(flow.outputs.length)) {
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
        if (!result || result.length !== phase.fields.length || result.some(text => !text.trim())) {
          flow.status = "failed";
          return;
        }
        // 产物记录发给这一阶段的旧答案，以及本阶段在原会话内确认的新答复。
        const confirmed = readClarifications?.(flow.id) ?? flow.clarifications ?? [];
        if (confirmed.length) flow.clarifications = confirmed;
        const clarificationInputs = confirmed.map(({ cardId, questionId }) => ({ cardId, questionId }));
        // 项目快照会在重规划时替换，产物需要保留生成时核对过的原仓库与提交。
        const repositorySource = flow.project?.github.status === "read"
          ? { repo: flow.project.github.repo, revision: flow.project.repository?.revision }
          : undefined;
        const content = new Map(phase.fields.map((title, index) => [title, store ? scrubAuditText(result[index] ?? "") : result[index] ?? ""]));
        const output = { title: phase.title, artifacts: targets.map(target => ({
          ...target, ...(clarificationInputs.length ? { clarificationInputs } : {}),
          ...(isRepositorySource(repositorySource) ? { repositorySource } : {}),
          sections: definitions[target.kind].fields.map(title => ({ title, text: content.get(title) ?? "" })),
        })) };
        const next = { ...flow, outputs: [...flow.outputs, output] };
        const admission = entry?.admission;
        if (admission) next.status = "queued";
        const savedAdmission = admission && {
          memberId: admission.memberId, requestId: admission.requestId, promptSha256: admission.promptSha256,
        };
        if (!save(next, {
          kind: "phase.completed", flowId: flow.id, attemptId: attempt?.id, subject: phase.title,
          details: { artifacts: targets, ...(clarificationInputs.length ? { clarificationInputs } : {}) },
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
          ...(attempt && !attempt.started ? { reconciliation: "start-unconfirmed" } : {}) },
      })) flow.status = "interrupted";
      if (flow.status === "ready") onReady?.(flow, planTexts.get(flow.id));
    }
  }

  const launching = new Set<string>();
  const parked = new Set<string>();
  const managedLaunches = new Set<string>();
  const retryCounts = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let allowQueuedLaunch: (() => boolean) | undefined;
  let drainScheduled = false;

  function wakeQueued() {
    if (!allowQueuedLaunch || drainScheduled) return;
    drainScheduled = true;
    queueMicrotask(() => {
      drainScheduled = false;
      if (!allowQueuedLaunch) return;
      for (const flow of flows) {
        if (atLimit() || !allowQueuedLaunch()) break;
        if (flow.status === "queued" && !launching.has(flow.id) && !retryTimers.has(flow.id)) launch(flow, true);
      }
    });
  }

  function retryBeforeClaim(flow: Flow) {
    const count = (retryCounts.get(flow.id) ?? 0) + 1;
    if (count < 3) {
      retryCounts.set(flow.id, count);
      retryTimers.set(flow.id, setTimeout(() => {
        retryTimers.delete(flow.id);
        wakeQueued();
      }, count * 250));
      return;
    }
    // 尚未领取，手动重试仍须经过共享执行位和持久化领取。
    retryCounts.delete(flow.id);
    const updated = { ...flow, status: "interrupted" as const };
    try {
      save(updated, { kind: "flow.finished", flowId: flow.id,
        details: { status: updated.status, reason: "before-claim-failed" } });
    } finally {
      flow.status = updated.status;
      wakeQueued();
    }
  }

  function launch(flow: Flow, admitted = false) {
    launching.add(flow.id);
    if (admitted) managedLaunches.add(flow.id);
    const operation = run(flow, admitted);
    running.add(operation);
    const settled = () => {
      running.delete(operation);
      launching.delete(flow.id);
      parked.delete(flow.id);
      managedLaunches.delete(flow.id);
      if (flow.status !== "queued") {
        retryCounts.delete(flow.id);
        wakeQueued();
      } else if (allowQueuedLaunch?.() && flows.includes(flow)) retryBeforeClaim(flow);
    };
    void operation.then(settled, settled);
  }

  function newFlow(input: string, status: "queued" | "running", requestedBy?: string): Flow {
    const prompt = store ? scrubAuditText(input) : input;
    const id = randomUUID();
    return {
      id, prompt, title: [...(prompt.split("\n")[0] ?? prompt)].slice(0, 32).join(""),
      source: { id: `${id}/request`, version: 1, kind: "request", upstream: [] },
      status, outputs: [], ...(requestedBy ? { requestedBy } : {}),
    };
  }

  const atLimit = () => launching.size - parked.size >= limit || launching.size >= limit * 2;

  return {
    list: () => flows,
    managesAdmission: (id: string) => managedLaunches.has(id),
    claimAdmission,
    confirmAdmissionStart,
    wakeQueued,
    setParked(flowId: string | undefined, waiting: boolean) {
      if (flowId && launching.has(flowId)) {
        if (waiting) parked.add(flowId);
        else parked.delete(flowId);
      }
      if (waiting) wakeQueued();
    },
    openQueue(canLaunch: () => boolean) {
      allowQueuedLaunch = canLaunch;
      wakeQueued();
    },
    closeQueue() {
      allowQueuedLaunch = undefined;
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
      retryCounts.clear();
    },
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
      const { project, ...current } = flow;
      const previousRevision = project?.repository?.revision;
      const updated: Flow = { ...current, status: "running", outputs: [],
        planHistory: [...(flow.planHistory ?? []), ...flow.outputs.flatMap(output => output.artifacts)],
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
      if (!newerPrd && document.sections[0]?.text.trim() === text) return 422;

      const replaces = { id: document.id, version: document.version };
      const upstream = newerPrd ? document.upstream.map(parent => parent.id === newerPrd.id
        ? { id: newerPrd.id, version: newerPrd.version } : parent) : document.upstream;
      const revised = { ...document, version: document.version + 1, replaces, upstream,
        sections: [{ title: definitions[kind].fields[0], text }] };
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
    settled: () => Promise.allSettled(running),
  };
}
