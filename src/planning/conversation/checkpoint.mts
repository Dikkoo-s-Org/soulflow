import { createHash } from "node:crypto";
import { directPlanCurrent } from "./phase-io.mts";
import { isRepositorySource } from "./phase-output.mts";
export { isRepositorySource } from "./phase-output.mts";
import { uuidPattern, isListOf, isPositiveInteger, isRecord, isText } from "../../audit/checkpoint-validation.mts";
import type { CheckpointRow, FlowHistoryRow } from "../../audit/contracts.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { sha256HexPattern } from "../../integrity/sha256.mts";
import { isRequestMode, type Artifact, type Flow, type PlanningRound, type StoredFlow, type WorkflowAdmission } from "./state.mts";
import { briefCurrent, goalRequirements, usesBrief } from "./goal.mts";
import { definitions, isPlanningRoute, phaseAt, planningPath } from "./phases.mts";
import { isStoredResearchEvaluation } from "./research-evaluation.mts";

// 同键重提和直接复用都核对受理时的原始码元，脱敏后的副本不能代替原文。
export const admissionDigest = (input: string) => createHash("sha256").update(input, "utf16le").digest("hex");

// 提交事件和检查点各存一份，原文和脱敏后实际使用的文本分别绑定。
export function scopeDigest(flow: Flow, admission?: WorkflowAdmission) {
  const { id, version, kind, upstream } = flow.source;
  return admissionDigest(JSON.stringify([flow.id, id, version, kind, upstream, flow.mode, flow.prompt,
    flow.requestedBy, admission?.memberId, admission?.requestId, admission?.promptSha256,
    flow.discoveredIssue?.repo, flow.discoveredIssue?.number]));
}

// 只要一侧留有新版标记，就必须能核对两侧的完整绑定。无标记的旧提交仍按原规则恢复。
export function verifySubmissions(items: readonly StoredFlow[], events: Iterable<FlowHistoryRow>) {
  const pending = new Map(items.map(item => [item.flow.id, item]));
  function invalid(id: string | null): never {
    throw Error(`无法核对原提交。area="flows" id=${JSON.stringify(id)} field=scopeSha256`);
  }
  for (const { flowId, subject, details } of events) {
    const item = flowId && pending.get(flowId);
    if (!isRecord(details)) {
      if (item) invalid(flowId);
      continue;
    }
    const marked = details.mode !== undefined || details.requestVersion !== undefined || details.scopeSha256 !== undefined;
    if (!item) {
      if (marked || details.status === "queued") invalid(flowId);
      continue;
    }
    const { flow, admission, scopeSha256 } = item;
    if ((details.status === "queued") !== !!admission || subject !== flow.source.id
      || marked !== (flow.mode !== undefined)
      || (marked && (details.mode !== flow.mode || details.scopeSha256 !== scopeSha256
        || details.requestVersion !== flow.source.version || details.text !== scrubAuditText(flow.prompt)))) invalid(flowId);
    pending.delete(flow.id);
  }
  for (const { flow } of pending.values()) if (flow.mode !== undefined) invalid(flow.id);
}

// 独立状态缺失代表旧批次；已有记录必须完整，不能把残缺的等待或占位当作未设置。
export function storedBatchEvidence(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.bindings) || !value.bindings.length
    || !Array.isArray(value.history) || !value.history.length || !Array.isArray(value.starts)) return false;
  const tasks = new Set<string>();
  for (const row of value.bindings) {
    if (!isRecord(row) || !isText(row.task) || tasks.has(row.task) || !isListOf(row.dependsOn, isText)
      || !isListOf(row.conclusions, isRecord)) return false;
    tasks.add(row.task);
  }
  for (const [index, frame] of value.history.entries()) {
    if (!isRecord(frame) || frame.revision !== index + 1 || !isPositiveInteger(frame.at)
      || (index === 0 ? frame.operation !== "bind" : frame.operation !== "approve" && frame.operation !== "supplement")
      || !Array.isArray(frame.tasks) || frame.tasks.length !== tasks.size) return false;
    const remaining = new Set(tasks);
    for (const task of frame.tasks) {
      if (!isRecord(task) || !isText(task.task) || !remaining.delete(task.task) || !isPositiveInteger(task.revision)
        || !isListOf(task.criteria, isText) || !isListOf(task.dependsOn, isText)
        || !isListOf(task.sources, isRecord) || !isListOf(task.conclusions, isRecord) || !Array.isArray(task.waits)
        || task.status !== (task.waits.length ? "waiting" : "ready")
        || (task.approved !== undefined && (task.approved !== task.revision || task.waits.length))) return false;
    }
  }
  const ids = new Set<string>();
  for (const start of value.starts) {
    if (!isRecord(start) || !isText(start.task) || !tasks.has(start.task) || !isPositiveInteger(start.reservedAt)
      || !isText(start.version) || !sha256HexPattern.test(start.version) || !isText(start.id) || !sha256HexPattern.test(start.id)
      || ids.has(start.id) || (start.thread === undefined ? start.confirmedAt !== undefined
        : !isText(start.thread) || !start.thread || !isPositiveInteger(start.confirmedAt))) return false;
    ids.add(start.id);
  }
  return true;
}

function isPlanningRound(value: unknown): value is PlanningRound {
  if (!isRecord(value) || !isPlanningRoute(value.route) || !isPositiveInteger(value.researchVersion)
    || !isText(value.reason) || !value.reason.trim() || !isPositiveInteger(value.completed)
    || !Array.isArray(value.steps)) return false;
  if (value.formalDelivery !== undefined && (value.formalDelivery !== true || value.route === "research-only")) return false;
  const expected = planningPath(value.route, value.formalDelivery === true);
  if ((value.route === "goal" || value.route === "delivery" || value.route === "delivery-design") && !value.formalDelivery) return false;
  const steps = value.steps;
  return steps.length === expected.length && value.completed <= expected.length
    && expected.every((step, ordinal) => step === steps[ordinal]);
}

function matchesPlanning(planning: PlanningRound, outputs: Flow["outputs"], ready: boolean, history: unknown) {
  if (outputs[0]?.artifacts[0]?.version !== planning.researchVersion) return false;
  if (ready && planning.completed !== planning.steps.length) return false;
  // 文档改版会把原建议草稿归档，已执行的步骤仍按原轮次记录。
  const archived = ready && Array.isArray(history) && history.some(item => isRecord(item) && item.kind === "ticket-drafts")
    && !outputs.some(output => output.artifacts.some(item => item.kind === "ticket-drafts"));
  const removedStep = archived && planning.steps.at(-1) === "drafts";
  if (outputs.length !== planning.completed - Number(removedStep)) return false;
  return outputs.every((output, index) => {
    const phase = phaseAt(index, planning);
    const kinds = phase?.artifacts.filter(kind => !archived || kind !== "ticket-drafts");
    return phase?.title === output.title && kinds?.length === output.artifacts.length
      && kinds.every((kind, i) => output.artifacts[i]?.kind === kind);
  });
}

export function isWorkflowRequestId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36
    && uuidPattern.test(value);
}

function optionalText(value: unknown) {
  return value === undefined || isText(value);
}

function isVersionRef(value: unknown) {
  return isRecord(value) && isText(value.id) && value.id.trim().length > 0
    && isPositiveInteger(value.version);
}

function isClarificationLink(value: unknown) {
  return isRecord(value) && isText(value.cardId) && isText(value.questionId);
}

function isStoredArtifact(value: unknown, flow: Flow, historical = false) {
  return isRecord(value) && isVersionRef(value) && isText(value.kind) && Object.hasOwn(definitions, value.kind)
    && isListOf(value.upstream, isVersionRef) && (value.replaces === undefined || isVersionRef(value.replaces))
    && isListOf(value.sections, section => isRecord(section) && isText(section.title) && isText(section.text))
    && (value.repositorySource === undefined || isRepositorySource(value.repositorySource))
    && (value.clarificationInputs === undefined || isListOf(value.clarificationInputs, isClarificationLink))
    && (value.evidenceStatus === undefined || value.evidenceStatus === "verified" || value.evidenceStatus === "unverified" || value.evidenceStatus === "missing")
    && (value.acceptanceIds === undefined || isListOf(value.acceptanceIds, id => isText(id) && /^AC-[1-9]\d*$/.test(id)))
    && (value.evidence === undefined || isListOf(value.evidence, item => isRecord(item) && isText(item.id)
      && /^[a-z][a-z\d._-]{0,63}$/i.test(item.id) && item.visibility === "public" && isRecord(item.source)
      && (item.source.kind === "code" || item.source.kind === "web" || item.source.kind === "paper" || item.source.kind === "experiment")))
    && (value.conclusions === undefined || isListOf(value.conclusions, item => isRecord(item) && isText(item.id)
      && /^[a-z][a-z\d._-]{0,63}$/i.test(item.id) && item.visibility === "public" && isText(item.text)
      && Number.isSafeInteger(item.sectionIndex) && typeof item.sectionIndex === "number" && item.sectionIndex >= 0
      && (item.judgment === "fact" || item.judgment === "inference" || item.judgment === "recommendation" || item.judgment === "unverified")
      && isListOf(item.evidenceIds, id => isText(id) && /^[a-z][a-z\d._-]{0,63}$/i.test(id))
      && optionalText(item.conditions) && optionalText(item.limitations)))
    && (value.evidenceDiagnostics === undefined || isListOf(value.evidenceDiagnostics, item => isRecord(item)
      && isText(item.id) && /^[a-z][a-z\d._-]{0,63}$/i.test(item.id)
      && Number.isSafeInteger(item.sectionIndex) && typeof item.sectionIndex === "number" && item.sectionIndex >= 0
      && (item.code === "missing" || item.code === "duplicate" || item.code === "invalid" || item.code === "stale" || item.code === "acceptance-mismatch"
        || item.code === "acceptance-missing" || item.code === "acceptance-duplicate" || item.code === "acceptance-order")))
    && (value.researchEvaluation === undefined || value.kind === "research"
      && isStoredResearchEvaluation(value.researchEvaluation, value as unknown as Artifact, flow, historical));
}

function isStoredClarification(value: unknown) {
  if (!isRecord(value) || !isClarificationLink(value) || !isText(value.question) || !isText(value.answer)) return false;
  const origin = value.origin;
  return origin === undefined || (isRecord(origin) && isText(origin.phase) && isVersionRef(origin.request)
    && (origin.requirements === undefined || isVersionRef(origin.requirements)) && optionalText(origin.revision));
}

function isProjectPull(value: unknown) {
  return isRecord(value) && isPositiveInteger(value.number) && isText(value.title) && isText(value.url)
    && (value.state === "OPEN" || value.state === "CLOSED" || value.state === "MERGED");
}

function isProjectIssueSource(value: unknown) {
  return isRecord(value) && isPositiveInteger(value.number) && isText(value.title)
    && optionalText(value.body) && optionalText(value.revision)
    && (value.truncated === undefined || typeof value.truncated === "boolean");
}

function storedProjectField(project: unknown): string | undefined {
  if (!isRecord(project)) return "flow.project";
  const { plan, github, repository, planningSources, issueCandidates, relatedIssues, relatedPullRequests, relatedIssueOmissions } = project;
  if (!isRecord(plan) || (plan.status !== "unconfigured" && plan.status !== "unavailable" && plan.status !== "read")
    || (plan.readFailure !== undefined && (plan.status !== "unavailable" || !isText(plan.path)
      || !["missing", "too-long", "unreadable"].some(value => value === plan.readFailure)))
    || !optionalText(plan.path) || (plan.sha256 !== undefined && (plan.status !== "read" || !isText(plan.path)
      || !plan.path.trim() || !isText(plan.sha256) || !sha256HexPattern.test(plan.sha256)))) return "flow.project.plan";
  if (!isRecord(github) || (github.status !== "unconfigured" && github.status !== "unavailable" && github.status !== "read")
    || !optionalText(github.repo) || (github.pullRequests !== undefined && !isListOf(github.pullRequests, isProjectPull))) return "flow.project.github";
  if (repository !== undefined && (!isRecord(repository) || !isText(repository.revision)
    || !isListOf(repository.commits, commit => isRecord(commit) && isText(commit.revision) && isText(commit.subject)))) return "flow.project.repository";
  if (planningSources !== undefined && (!isRecord(planningSources) || typeof planningSources.omitted !== "number"
    || !isListOf(planningSources.files, file => isRecord(file) && isText(file.path) && (file.status === "unavailable"
      || file.status === "read" && typeof file.bytes === "number" && isText(file.sha256))))) return "flow.project.planningSources";
  if (issueCandidates !== undefined && !isListOf(issueCandidates, isProjectIssueSource)) return "flow.project.issueCandidates";
  if (relatedIssues !== undefined && !isListOf(relatedIssues, issue => isRecord(issue) && isPositiveInteger(issue.number) && isText(issue.url)
    && (issue.status === "unavailable" || issue.status === "read" && (issue.state === "OPEN" || issue.state === "CLOSED")
      && typeof issue.assigned === "boolean" && isProjectIssueSource(issue.source)))) return "flow.project.relatedIssues";
  if (relatedPullRequests !== undefined && !isListOf(relatedPullRequests, pull => isRecord(pull) && isProjectPull(pull)
    && isText(pull.head) && optionalText(pull.mergeCommit) && isProjectIssueSource(pull.source))) return "flow.project.relatedPullRequests";
  if (relatedIssueOmissions !== undefined && (!isRecord(relatedIssueOmissions) || typeof relatedIssueOmissions.count !== "number"
    || !isListOf(relatedIssueOmissions.examples, isPositiveInteger))) return "flow.project.relatedIssueOmissions";
  return undefined;
}

export function storedFlowField(payload: unknown, row: CheckpointRow): string | undefined {
  if (!isRecord(payload) || !isRecord(payload.flow)) return "flow";
  const flow = payload.flow;
  if (!row.id.trim() || flow.id !== row.id) return "flow.id";
  if (!isText(flow.prompt)) return "flow.prompt";
  if (!isText(flow.title)) return "flow.title";
  if (!optionalText(flow.requestedBy)) return "flow.requestedBy";
  if (flow.discoveredIssue !== undefined && (!isRecord(flow.discoveredIssue) || !isText(flow.discoveredIssue.repo)
    || !isPositiveInteger(flow.discoveredIssue.number))) return "flow.discoveredIssue";
  if (flow.status !== "queued" && flow.status !== "running" && flow.status !== "interrupted"
    && flow.status !== "ready" && flow.status !== "failed") return "flow.status";
  const admission = payload.admission;
  if (flow.status === "queued" && admission === undefined) return "admission";
  if (admission !== undefined && (!isRecord(admission) || !isText(admission.memberId) || !admission.memberId.trim()
    || admission.memberId !== flow.requestedBy || !isWorkflowRequestId(admission.requestId) || !isText(admission.promptSha256)
    || !sha256HexPattern.test(admission.promptSha256))) return "admission";
  const source = flow.source;
  if (!isRecord(source) || source.kind !== "request" || !isVersionRef(source) || !isListOf(source.upstream, isVersionRef)) return "flow.source";
  if (flow.mode !== undefined && !isRequestMode(flow.mode)) return "flow.mode";
  if (isRecord(admission) && admission.mode !== flow.mode) return "admission.mode";
  if (flow.mode !== undefined || payload.scopeSha256 !== undefined) {
    if (!flow.mode || source.id !== `${row.id}/request` || source.version !== 1
      || !Array.isArray(source.upstream) || source.upstream.length !== 0 || Object.keys(source).length !== 4
      || payload.scopeSha256 !== scopeDigest(flow as unknown as Flow, admission as WorkflowAdmission | undefined)) {
      return "scopeSha256";
    }
  }
  if (flow.project !== undefined) {
    const field = storedProjectField(flow.project);
    if (field) return field;
  }
  const outputs = flow.outputs;
  if (!Array.isArray(outputs) || !isListOf(outputs, output => isRecord(output) && isText(output.title)
    && isListOf(output.artifacts, artifact => isStoredArtifact(artifact, flow as unknown as Flow)))) return "flow.outputs";
  const planning = flow.planning;
  if (planning !== undefined && !isPlanningRound(planning)) return "flow.planning";
  if (flow.mode === "discussion" && (flow.direct || flow.goal || flow.brief || flow.discoveredIssue || flow.replan
    || (planning ? planning.route !== "research-only" : outputs.length || flow.status === "ready"))) return "flow.mode";
  if (planning && !matchesPlanning(planning, outputs, flow.status === "ready", flow.planHistory)) return "flow.planning";
  if (flow.planningHistory !== undefined && !isListOf(flow.planningHistory, isPlanningRound)) return "flow.planningHistory";
  const attempt = isRecord(admission) ? admission.attempt : undefined;
  if (attempt !== undefined && (!isRecord(attempt) || !isWorkflowRequestId(attempt.id) || flow.status === "queued"
    || attempt.phaseOrdinal !== outputs.length || !phaseAt(outputs.length, planning)
    || attempt.requestVersion !== source.version || !isPositiveInteger(attempt.targetVersion)
    || typeof attempt.started !== "boolean")) return "admission.attempt";
  if (flow.planHistory !== undefined && !isListOf(flow.planHistory, artifact => isStoredArtifact(artifact, flow as unknown as Flow, true))) return "flow.planHistory";
  if (flow.clarifications !== undefined && !isListOf(flow.clarifications, isStoredClarification)) return "flow.clarifications";
  const replan = flow.replan;
  if (replan !== undefined && (!isRecord(replan) || !isText(replan.batchId) || !isText(replan.findings)
    || !optionalText(replan.previousRevision) || (replan.sourcePaths !== undefined && !isListOf(replan.sourcePaths, isText)))) return "flow.replan";
  if (!optionalText(payload.planText)) return "planText";
  if (flow.brief !== undefined || usesBrief(planning)) {
    if (!isRecord(flow.brief) || !isRecord(admission) || admission.promptSha256 !== admissionDigest(flow.prompt)
      || !isText(admission.requestId) || flow.brief.requestSha256 !== admissionDigest(admission.requestId)
      || !isText(payload.planText) || !payload.planText.trim()
      || !briefCurrent(flow as unknown as Flow, payload.planText)) return "flow.brief";
  }
  if (flow.goal !== undefined || planning?.route === "goal") {
    if (!isRecord(flow.goal) || !isRecord(admission) || admission.promptSha256 !== admissionDigest(flow.prompt)
      || !isText(payload.planText) || !payload.planText.trim()
      || !goalRequirements(flow as unknown as Flow, payload.planText)) return "flow.goal";
  }
  if (flow.direct !== undefined) {
    if (!isRecord(flow.direct) || !isRecord(admission) || admission.promptSha256 !== admissionDigest(flow.prompt)
      || attempt !== undefined || !isText(payload.planText)
      || !payload.planText.trim() || !isText(flow.direct.planSha256) || !sha256HexPattern.test(flow.direct.planSha256)
      || (flow.direct.issue !== undefined && !isPositiveInteger(flow.direct.issue))) return "flow.direct";
    try {
      if (!directPlanCurrent(flow as unknown as Flow, payload.planText)) return "flow.direct";
    } catch { return "flow.direct"; }
  } else if (outputs.some(output => output.title === "原始开发依据")) return "flow.direct";
  return undefined;
}
