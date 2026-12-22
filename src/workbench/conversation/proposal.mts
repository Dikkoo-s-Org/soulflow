import { isDeepStrictEqual } from "node:util";
import { scrubAuditText } from "../../audit/redaction.mts";
import { approveEvidence, bindEvidence, evidenceVersion, sameReference, supplementEvidence, taskForIssue } from "../../planning/conversation/delivery-loop.mts";
import { maxArtifactTextLength, type createConversationFlows } from "../../planning/conversation/flow.mts";
import type { Flow, Artifact, BatchEvidence } from "../../planning/conversation/state.mts";
import { researchReport } from "../../planning/conversation/research-evaluation.mts";
import type { TaskEvidenceControl } from "../../delivery/execution-contracts.mts";
import { storedBatchEvidence } from "../../planning/conversation/checkpoint.mts";
import { sha256Hex, sha256HexPattern } from "../../integrity/sha256.mts";
import { isListOf, isPositiveInteger, isRecord, isText } from "../../audit/checkpoint-validation.mts";
import type { CheckpointRow } from "../../audit/contracts.mts";
import type { IssueProposal } from "../../planning/conversation/delivery-loop.mts";

export type { IssueProposal } from "../../planning/conversation/delivery-loop.mts";

type EvidenceControl = {
  proposals: ReadonlyMap<string, IssueProposal>;
  save(p: IssueProposal): boolean;
  current(p: IssueProposal, flow: Flow): boolean;
  resume(p: IssueProposal, flow: Flow, actor: string, approved: BatchEvidence, task: string): Promise<number>;
  closed(): boolean;
  register: ((control: TaskEvidenceControl) => () => void) | undefined;
};

export function createEvidenceControl({ proposals, save, current, resume, register, closed }: EvidenceControl) {
  function identify(batch: string, number: number) {
    const p = proposals.get(batch);
    const data = p?.taskEvidence;
    if (!p || !data) return;
    const task = data.history.at(-1)?.tasks.find(item => item.task === taskForIssue(p, number));
    if (!task) throw Error("找不到原批次任务。");
    return { p, data, task };
  }

  function version(batch: string, number: number) {
    const row = identify(batch, number);
    if (!row) return;
    if (closed()) return false;
    const { p, data, task } = row;
    if (!p.approvedAt || !["authorizing", "submitted"].includes(p.status)
      || task.status !== "ready" || task.approved !== task.revision
      || data.starts.some(start => start.task === task.task && !start.thread)) return false;
    return task.sources.length ? evidenceVersion(p, task) : undefined;
  }

  const reconcile = register?.({
    version, closed,
    hasCurrentStart(batch, number) {
      const row = identify(batch, number);
      if (!row?.task.sources.length) return true;
      const last = [...row.data.starts].reverse().find(s => s.task === row.task.task);
      return !!last?.thread && last.version === version(batch, number);
    },
    reserve(batch, number, expected, id) {
      const row = identify(batch, number);
      if (!row || closed() || !sha256HexPattern.test(id)) throw Error("启动版本已失效或已使用。");
      const previous = row.data.starts.find(start => start.id === id);
      if (previous) {
        // WorkerAttempt 保存可能晚于业务占位失败；仅原版本、原请求可补齐第二次写入。
        if (previous.task !== row.task.task || previous.version !== expected || previous.thread !== undefined
          || !row.p.approvedAt || !["authorizing", "submitted"].includes(row.p.status)
          || row.task.status !== "ready" || row.task.approved !== row.task.revision
          || !row.task.sources.length || evidenceVersion(row.p, row.task) !== expected
          || row.data.starts.some(start => start.task === row.task.task && start.id !== id && !start.thread)) {
          throw Error("启动版本已失效或已使用。");
        }
        return;
      }
      if (version(batch, number) !== expected) throw Error("启动版本已失效或已使用。");
      const start = { id, task: row.task.task, version: expected, reservedAt: Date.now() };
      if (!save({ ...row.p, taskEvidence: { ...row.data, starts: [...row.data.starts, start] } })) {
        throw Error("无法保存启动占位。");
      }
    },
    confirm(batch, number, expected, id, thread) {
      const row = identify(batch, number);
      const request = row?.data.starts.find(s => s.task === row.task.task && s.id === id && s.version === expected);
      if (!row || !request || !thread || request.thread && request.thread !== thread) return false;
      if (request.thread) return true;
      const starts = row.data.starts.map(s => s === request ? { ...s, thread, confirmedAt: Date.now() } : s);
      return save({ ...row.p, taskEvidence: { ...row.data, starts } });
    },
  });
  const failure = (status: number, error: string) => ({ status, body: { error } });
  const stale = () => failure(409, "批次、证据或授权已变化，请重新回读。");
  const invalid = () => failure(422, "请核对完整任务集合、原结论引用和补证内容。");
  const unavailable = () => failure(503, "证据复核或保存未完成。");
  return async function taskEvidence(flow: Flow, actor: string, input: unknown,
    evaluate: ReturnType<typeof createConversationFlows>["evaluateSupplement"]) {
    if (!isRecord(input) || typeof input.batchId !== "string") return invalid();
    reconcile?.();
    const p = proposals.get(input.batchId);
    if (!p || flow.requestedBy !== actor || p.actor !== actor || p.flowId !== flow.id || p.version !== input.version
      || !current(p, flow)) return stale();
    const data = p.taskEvidence;
    const prior = data?.history.at(-1);
    const result = () => ({ status: 200, body: { taskEvidence: proposals.get(p.id)?.taskEvidence ?? null } });
    if (input.operation === "read") return result();
    if (input.revision !== (prior?.revision ?? 0)) return stale();
    if (input.operation === "bind") {
      if (p.status !== "pending" || p.approvedAt !== undefined || data) return stale();
      let bound: BatchEvidence;
      try { bound = bindEvidence(p, flow, input.bindings); }
      catch { return invalid(); }
      return save({ ...p, taskEvidence: bound }) ? result() : unavailable();
    }
    if (!data || !prior || !p.approvedAt || !["submitted", "authorizing", "uncertain"].includes(p.status)) return stale();
    if (input.operation === "approve") {
      if (p.status !== "submitted" || !isText(input.task) || !input.task) return stale();
      const approved = approveEvidence(data, input.task);
      if (!approved) return stale();
      const status = await resume(p, flow, actor, approved, input.task);
      if (status === 200) return result();
      if (proposals.get(p.id)?.taskEvidence?.history !== approved.history) return status === 503 ? unavailable() : stale();
      return failure(status, "已记录批准，认领仍待核对。");
    }
    if (input.operation !== "supplement" || !isText(input.text) || !input.text.trim()
      || input.text.length > maxArtifactTextLength || scrubAuditText(input.text) !== input.text) return invalid();
    const reference = data.bindings.flatMap(b => b.conclusions).find(ref => isDeepStrictEqual(ref, input.reference));
    if (!reference) return invalid();
    const affected = new Set(prior.tasks.filter(t => t.sources.some(ref => sameReference(ref, reference))).map(t => t.task));
    const unresolved = (value: BatchEvidence) => value.starts.some(s => !s.thread && affected.has(s.task));
    if (unresolved(data)) return failure(409, "相关启动结果待核对，补证尚未生效。");
    const source = flow.outputs.flatMap(o => o.artifacts).find(a => a.id === reference.reportId && a.version === reference.reportVersion);
    if (!source || researchReport(source).sha256 !== reference.reportSha256) return stale();
    const original = source.researchEvaluation?.conclusions.find(c => c.id === reference.conclusionId);
    if (reference.conclusionId !== null && !original) return stale();
    const artifact: Artifact = { id: source.id, kind: "research", version: source.version + prior.revision,
      upstream: [{ id: source.id, version: source.version }],
      ...(source.repositorySource ? { repositorySource: source.repositorySource } : {}),
      sections: [{ title: "待复核结论", text: original?.locator.quote ?? source.sections[0]?.text ?? "" },
        { title: "补充依据", text: input.text }] };
    const evaluation = await evaluate(flow, artifact);
    if (!evaluation) return unavailable();
    artifact.researchEvaluation = evaluation;
    const latest = proposals.get(p.id);
    if (!latest?.taskEvidence || !current(latest, flow) || latest.taskEvidence.history !== data.history
      || unresolved(latest.taskEvidence)) return stale();
    let next: BatchEvidence;
    try { next = supplementEvidence(latest.taskEvidence, flow, reference, artifact); }
    catch { return invalid(); }
    return save({ ...latest, taskEvidence: next }) ? result() : unavailable();
  };
}

const proposalStatuses = new Set<IssueProposal["status"]>([
  "selecting", "reviewing", "blocked", "pending", "authorizing", "submitted", "declined", "empty", "uncertain",
]);

function isStoredVerification(value: unknown) {
  return isRecord(value) && isText(value.criterion) && isText(value.procedure) && isText(value.expected);
}

function isStoredSelection(item: unknown) {
  return isRecord(item) && isPositiveInteger(item.number) && isText(item.revision) && isText(item.reason)
    && isText(item.title) && isText(item.instructions) && isText(item.issueText)
    && isListOf(item.criteria, isText) && isListOf(item.validation, isStoredVerification)
    && isListOf(item.files, isText) && isListOf(item.dependsOn, isPositiveInteger)
    && (item.sourcePaths === undefined || isListOf(item.sourcePaths, isText));
}

function isStoredDraft(ticket: unknown) {
  return isRecord(ticket) && isText(ticket.id) && isText(ticket.title) && isText(ticket.instructions)
    && isListOf(ticket.paths, isText) && isListOf(ticket.dependsOn, isText)
    && isListOf(ticket.criteria, isText) && isListOf(ticket.validation, isStoredVerification)
    && (ticket.createFiles === undefined || isListOf(ticket.createFiles, isText))
    && (ticket.sources === undefined || isListOf(ticket.sources, isText))
    && (ticket.delivery === undefined || (isRecord(ticket.delivery) && isListOf(ticket.delivery.prerequisites, isRecord)));
}

function isStoredCreationProof(proof: unknown) {
  return isRecord(proof) && isText(proof.revision) && isListOf(proof.tickets, entry =>
    isRecord(entry) && isText(entry.ticket) && isListOf(entry.paths, isText));
}

export function proposalCheckpoint(p: IssueProposal) {
  if (!p.taskEvidence) return p;
  const evidenceDigest = sha256Hex(JSON.stringify([p.id, p.version, p.quality?.batchDigest, p.resumingTask, p.taskEvidence]));
  return { ...p, evidenceDigest };
}

export function storedProposalField(value: unknown, { id }: CheckpointRow): string | undefined {
  if (!isRecord(value) || !id || value.id !== id) return "id";
  for (const field of ["flowId", "actor", "planId", "base"] as const) {
    if (!isText(value[field]) || !value[field]) return field;
  }
  if (!isPositiveInteger(value.version)) return "version";
  if (!isText(value.status) || !proposalStatuses.has(value.status as IssueProposal["status"])) return "status";
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return "createdAt";
  if (value.approvedAt !== undefined && (typeof value.approvedAt !== "number" || !Number.isFinite(value.approvedAt))) return "approvedAt";
  if (value.repairAuthorization !== undefined && (!isText(value.repairAuthorization)
    || !sha256HexPattern.test(value.repairAuthorization) || value.approvedAt === undefined || !value.quality
    || !["authorizing", "submitted", "uncertain"].includes(value.status))) return "repairAuthorization";
  if (value.error !== undefined && !isText(value.error)) return "error";
  if (value.pendingCorrection !== undefined && (!isText(value.pendingCorrection) || !sha256HexPattern.test(value.pendingCorrection)
    || !value.quality || !value.drafts || value.corrected !== undefined || value.approvedAt !== undefined
    || !["selecting", "reviewing", "uncertain"].includes(value.status))) return "pendingCorrection";
  if (value.failureReason !== undefined && value.failureReason !== "missing-batch-sources" && value.failureReason !== "other") {
    return "failureReason";
  }
  if (!isListOf(value.items, isStoredSelection)) return "items";
  if (value.drafts !== undefined && !isListOf(value.drafts, isStoredDraft)) return "drafts";
  if (value.creationProof !== undefined && !isStoredCreationProof(value.creationProof)) return "creationProof";
  if (value.published !== undefined && !isListOf(value.published, isPositiveInteger)) return "published";
  for (const field of ["batchAcceptance", "sourceFindings"] as const) {
    if (value[field] !== undefined && !isListOf(value[field], isRecord)) return field;
  }
  if (value.resumingTask !== undefined && (!isText(value.resumingTask) || !value.taskEvidence)) return "resumingTask";
  if (value.taskEvidence !== undefined || value.evidenceDigest !== undefined) {
    if (!storedBatchEvidence(value.taskEvidence) || !isRecord(value.quality)
      || value.evidenceDigest !== sha256Hex(JSON.stringify([value.id, value.version, value.quality.batchDigest,
        value.resumingTask, value.taskEvidence]))) return "taskEvidence";
  }
  const quality = value.quality;
  if (quality !== undefined && (!isRecord(quality) || !isPositiveInteger(quality.policy)
    || !isText(quality.flowDigest) || !isText(quality.batchDigest)
    || (quality.breakdown !== undefined && !isListOf(quality.breakdown, isRecord))
    || (quality.sourceChecks !== undefined && !isListOf(quality.sourceChecks, isRecord)))) return "quality";
  return undefined;
}
