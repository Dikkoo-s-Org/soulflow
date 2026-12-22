import { GitSourceError } from "../../connections/git/errors.mts";
import { TicketValidationError, QualityReviewError } from "../tickets/errors.mts";
import { issueRevision } from "../../connections/issue-tracker.mts";
import { matchesPlanningIssue } from "../issue-references.mts";
import { snapshotIssueCandidates } from "../project-context.mts";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "../../integrity/sha256.mts";
import type { SelectGitHubIssues, Selection } from "../github-selection.mts";
import { planningDigest, qualityBlock, qualityPacket, reviewQuality, reviewTicketSources, withTicketSourceEvidence,
  type BatchAcceptance, type DraftCorrection, type PlannedTicketBatch, type QualityReceipt, type QualityReviewer,
  type QualityTicket, type TicketSourceFinding, type TicketSourceReviewer } from "../tickets/quality.mts";
import type { BatchEvidence, EvidenceTask, Flow, TaskConclusionReference } from "./state.mts";
import { inspectTaskEvidence } from "./flow.mts";

type CreationProof = { revision: string; tickets: { ticket: string; paths: string[] }[] };

export const evidenceScope = (p: IssueProposal) => p.drafts
  ? p.drafts.map(ticket => ({ task: ticket.id, dependsOn: ticket.dependsOn, criteria: ticket.criteria }))
  : p.items.map(item => ({ task: String(item.number), dependsOn: item.dependsOn.map(String), criteria: item.criteria }));

export const sameReference = (a: TaskConclusionReference, b: TaskConclusionReference) =>
  a.reportId === b.reportId && a.reportVersion === b.reportVersion
  && a.reportSha256 === b.reportSha256 && a.conclusionId === b.conclusionId;

export function bindEvidence(p: IssueProposal, flow: Flow, input: unknown): BatchEvidence {
  const scope = evidenceScope(p);
  const { bindings, tasks } = inspectTaskEvidence(flow, scope, input);
  const sources = new Map<string, TaskConclusionReference[]>();
  function collect(id: string): TaskConclusionReference[] {
    const prior = sources.get(id);
    if (prior) return prior;
    const item = bindings.find(binding => binding.task === id);
    if (!item) throw Error("任务不存在。");
    const refs = [...item.conclusions];
    for (const parent of item.dependsOn) {
      for (const ref of collect(parent)) if (!refs.some(r => sameReference(r, ref))) refs.push(ref);
    }
    sources.set(id, refs);
    return refs;
  }
  const initial = tasks.map((state, i) => ({ ...state, sources: collect(state.task),
    criteria: scope[i]?.criteria ?? [], revision: 1 }));
  return { bindings, history: [{ operation: "bind", revision: 1, at: Date.now(), tasks: initial }], starts: [] };
}

export function taskForIssue(p: IssueProposal, number: number) {
  return p.drafts ? p.drafts[p.published?.indexOf(number) ?? -1]?.id : String(number);
}

export function evidenceVersion(p: IssueProposal, task: EvidenceTask) {
  return sha256Hex(JSON.stringify([p.id, p.version, p.quality?.batchDigest, task.task, task.revision, task.sources]));
}

export function approveEvidence(data: BatchEvidence, selected?: string): BatchEvidence | undefined {
  const prior = data.history.at(-1);
  if (!prior) return;
  const tasks = prior.tasks.map(task => {
    if ((selected !== undefined && task.task !== selected) || task.status !== "ready" || task.approved !== undefined) return task;
    if (selected && task.dependsOn.some(id => !prior.tasks.find(item => item.task === id)?.approved)) return task;
    return { ...task, approved: task.revision };
  });
  if (selected && tasks.every((task, i) => task === prior.tasks[i])) return;
  return { ...data, history: [...data.history, { operation: "approve", at: Date.now(), revision: prior.revision + 1, tasks }] };
}

// 只把服务端对目标原句的独立评价用于替换该引用，其他结论即使在同一报告中也沿用原判断。
export function supplementEvidence(data: BatchEvidence, flow: Flow, reference: TaskConclusionReference,
  artifact: Flow["outputs"][number]["artifacts"][number]): BatchEvidence {
  const prior = data.history.at(-1);
  if (!prior) throw Error("缺少原始批次。");
  const evaluation = artifact.researchEvaluation;
  const conclusion = evaluation?.conclusions.find(item => item.locator.section === 0
    && item.locator.quote === artifact.sections[0]?.text);
  const updated = { reportId: artifact.id, reportVersion: artifact.version,
    reportSha256: evaluation?.report.sha256, conclusionId: conclusion?.id ?? null };
  const affected = prior.tasks.filter(task => task.sources.some(ref => sameReference(ref, reference)));
  if (!affected.length || !evaluation || (!conclusion && evaluation.conclusions.length)) throw Error("无法对齐补证结论。");
  const next = new Map<string, EvidenceTask>();
  function revise(id: string): EvidenceTask {
    const cached = next.get(id);
    if (cached) return cached;
    const current = prior?.tasks.find(task => task.task === id);
    if (!current) throw Error("缺少原始任务。");
    if (!affected.includes(current)) return current;
    const direct = data.bindings.find(binding => binding.task === id)?.conclusions ?? [];
    const waits = current.waits.filter(wait => wait.task === id && !sameReference(wait.reference, reference));
    const conclusions = [...current.conclusions];
    const index = direct.findIndex(ref => sameReference(ref, reference));
    if (index >= 0) {
      const scope = { task: id, dependsOn: [] };
      const single: Flow = { ...flow, outputs: [{ title: "调研", artifacts: [artifact] }] };
      const checked = inspectTaskEvidence(single, [scope], [{ ...scope, conclusions: [updated] }]).tasks[0];
      const observation = checked?.conclusions[0];
      if (!observation || !checked) throw Error("没有取得补证评价。");
      conclusions[index] = observation;
      for (const wait of checked.waits) waits.push({ ...wait, reference });
    }
    for (const parent of current.dependsOn) {
      for (const wait of revise(parent).waits) {
        if (!waits.some(w => w.task === wait.task && sameReference(w.reference, wait.reference))) {
          waits.push({ ...wait, via: [id, ...wait.via] });
        }
      }
    }
    const { approved: _old, ...task } = current;
    const state: EvidenceTask = { ...task, revision: current.revision + 1, conclusions, waits,
      status: waits.length ? "waiting" : "ready" };
    next.set(id, state);
    return state;
  }
  return { ...data, history: [...data.history, { operation: "supplement", at: Date.now(), revision: prior.revision + 1,
    tasks: prior.tasks.map(task => revise(task.task)), supplement: { reference, artifact } }] };
}

export type IssueProposal = {
  id: string; flowId: string; actor: string; planId: string; version: number; base: string;
  items: Selection[]; status: "selecting" | "reviewing" | "blocked" | "pending" | "authorizing" | "submitted" | "declined" | "empty" | "uncertain";
  createdAt: number; approvedAt?: number;
  repairAuthorization?: string;
  taskEvidence?: BatchEvidence;
  resumingTask?: string;
  drafts?: QualityTicket[];
  creationProof?: CreationProof;
  batchAcceptance?: BatchAcceptance[];
  sourceReviewRequired?: boolean;
  sourceHandoff?: boolean;
  sourceFindings?: TicketSourceFinding[];
  sourceError?: string;
  corrected?: boolean;
  pendingCorrection?: string;
  published?: number[];
  quality?: QualityReceipt; error?: string;
  failureReason?: "missing-batch-sources" | "other";
};

export const draftUsageKey = (batchId: string, ticket: QualityTicket) => sha256Hex(JSON.stringify([batchId, ticket]));

export const reviewedSelection = (p: IssueProposal) => ({ id: p.id, base: p.base, items: p.drafts ?? p.items,
  ...(p.creationProof ? { creationProof: p.creationProof } : {}),
  ...(p.sourceHandoff ? { sourceHandoff: true } : {}),
  ...(p.batchAcceptance?.length ? { batchAcceptance: p.batchAcceptance } : {}) });
export const ticketPaths = (ticket: QualityTicket) => [...new Set([...ticket.paths, ...(ticket.sources ?? [])])];
// 只允许用同一批次的原意见继续起草，绝不复用这份阻断作为修订稿的通过凭据。
export const correctionBinding = (p: IssueProposal, planText: string) =>
  sha256Hex(JSON.stringify([p.flowId, p.actor, p.planId, p.version, planText, reviewedSelection(p), p.quality]));
const creationScope = (drafts: readonly QualityTicket[] = []) => drafts.flatMap(draft =>
  draft.createFiles?.length ? [{ ticket: draft.id, paths: [...draft.createFiles] }] : []);

export function creationProofCurrent(p: IssueProposal) {
  const tickets = creationScope(p.drafts);
  if (!tickets.length) return p.creationProof === undefined;
  return p.creationProof?.revision === p.base && JSON.stringify(p.creationProof.tickets) === JSON.stringify(tickets);
}
export class MissingBatchSources extends TicketValidationError {
  constructor() {
    super("工单校验未通过：部分源码无法装入复核资料，请缩小范围后重新选单。");
  }
}
export const reviewError = (error: unknown, fallback: string) => (error instanceof TicketValidationError || error instanceof QualityReviewError || error instanceof GitSourceError)
  ? error.message : fallback;

export type ConversationDeliveryPlanner = {
  draft: (flow: Flow, id: string, correction?: DraftCorrection) => Promise<PlannedTicketBatch>;
  verifyCreatePath?: (revision: string, path: string, signal: AbortSignal) => Promise<void>;
  sourceReview?: { concurrency: number; reviewer: TicketSourceReviewer };
};

export async function planConversationDelivery({
  proposal: p, flow, snapshot, planText, reuse, suggest, select, review, readSources, planned, signal,
  publicationValidator, save, track, requested, permitted,
}: {
  proposal: IssueProposal; flow: Flow; snapshot: Flow; planText: string; reuse: boolean;
  requested?: { number: number; repo: string; repositories: ReadonlySet<string> };
  suggest: (number?: number) => Promise<Parameters<SelectGitHubIssues>[2]>;
  select: SelectGitHubIssues; review: QualityReviewer;
  readSources: (revision: string, paths: string[], signal: AbortSignal) => Promise<Record<string, string>>;
  planned: ConversationDeliveryPlanner | undefined; signal: AbortSignal;
  publicationValidator: (actor: string) => (draft: IssueProposal, tickets: QualityTicket[]) => void;
  save: (proposal: IssueProposal) => boolean;
  track: (proposal: IssueProposal) => void;
  permitted?: () => boolean;
}) {
  let draft = p;
  const { actor } = p;
  function update(next: IssueProposal) {
    draft = next;
    track(next);
  }

  async function prepareDrafts(tickets: QualityTicket[]) {
    publicationValidator(actor)(draft, tickets);
    const scope = creationScope(tickets);
    if (!scope.length) return;
    const verify = planned?.verifyCreatePath;
    if (!verify) throw new TicketValidationError("工单校验未通过：无法校验冻结提交中的新建路径。");
    for (const { ticket, paths } of scope) {
      for (const path of paths) {
        signal.throwIfAborted();
        try {
          await verify(p.base, path, signal);
        } catch {
          signal.throwIfAborted();
          throw new TicketValidationError(`工单校验未通过：${ticket} 的新建路径 ${path} 未能在冻结提交中确认缺失。`);
        }
      }
    }
    signal.throwIfAborted();
    update({ ...draft, creationProof: { revision: p.base, tickets: scope } });
  }

  async function reviewProposal(draft: IssueProposal, flow: Flow, planText: string,
    keepFindings: (findings: TicketSourceFinding[], error?: string) => void) {
    const { base, items, drafts } = draft;
    const sourceReview = drafts && planned?.sourceReview;
    const sourcePaths = sourceReview ? [] : drafts ? drafts.flatMap(ticketPaths)
      : items.flatMap(item => [...item.files, ...(item.sourcePaths ?? [])]);
    const evidence = sourcePaths.length ? await readSources(base, sourcePaths, signal) : {};
    if (sourcePaths.some(path => !Object.hasOwn(evidence, path))) throw new MissingBatchSources();
    const publishedPath = flow.project?.plan.path;
    if (publishedPath && flow.project?.plan.status === "read") evidence[publishedPath] = planText;
    const packet = qualityPacket(flow, base, draft.id, drafts ?? items.map(item => ({
      id: String(item.number), title: item.title, instructions: item.instructions, criteria: item.criteria,
      ...(item.sourcePaths ? { sources: item.sourcePaths } : {}),
      dependsOn: item.dependsOn.map(String), paths: item.files, validation: item.validation,
      issue: { revision: item.revision, text: item.issueText },
    })), evidence, draft.batchAcceptance);
    const sourceChecks: TicketSourceFinding[] = [];
    let sourceFailure: PromiseRejectedResult | undefined;
    if (sourceReview) {
      const { concurrency, reviewer } = sourceReview;
      if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new TicketValidationError("工单校验未通过：源码复核并发配置无效。");
      for (let offset = 0; offset < packet.tickets.length; offset += concurrency) {
        signal.throwIfAborted();
        const findings = await Promise.allSettled(packet.tickets.slice(offset, offset + concurrency).map(async ticket =>
          reviewTicketSources(packet, ticket, await readSources(base, ticketPaths(ticket), signal), reviewer, signal, undefined, flow.id,
            { draftKey: draftUsageKey(draft.id, ticket) })));
        sourceChecks.push(...findings.flatMap(finding => finding.status === "fulfilled" ? [finding.value] : []));
        sourceFailure = findings.find(result => result.status === "rejected");
        if (sourceFailure) break;
      }
      keepFindings(sourceChecks, sourceFailure ? reviewError(sourceFailure.reason, "逐单源码复核未完成，可以重试。") : undefined);
    }
    const quality = await reviewQuality(sourceReview ? withTicketSourceEvidence(packet, sourceChecks) : packet,
      reviewedSelection(draft), review, signal, flow.id);
    return { quality: sourceReview ? { ...quality, sourceChecks } : quality, sourceFailure };
  }

  if (!planningDigest(snapshot)) throw new TicketValidationError("工单校验未通过：规划产物或上游版本不完整。");
  const binding = snapshot.discoveredIssue;
  if (binding && snapshot.project?.github.repo?.toLowerCase() !== binding.repo.toLowerCase()) {
    throw new TicketValidationError("工单校验未通过：自动规划所绑定的 GitHub 仓库已变化。");
  }
  const explicit = binding ? undefined : requested;
  const target = binding?.number ?? explicit?.number;
  const candidates = snapshot.project?.issueCandidates;
  function blockTarget(message: string) {
    if (!save({ ...p, items: [], status: "blocked", error: message })) throw Error("无法保存指定工单核对结果。");
  }
  if (explicit && (reuse || snapshot.project?.github.status !== "read"
    || snapshot.project.github.repo?.toLowerCase() !== explicit.repo
    || candidates?.length !== 1 || candidates[0]?.number !== explicit.number || !candidates[0].revision)) {
    blockTarget("指定工单缺少同仓的冻结正文或版本，请从原对话重新读取项目资料。");
    return;
  }
  const eligible = reuse ? [] : (await suggest(target)).filter(issue => target === undefined || issue.number === target);
  if (explicit && (eligible.length !== 1 || !eligible.every(issue => matchesPlanningIssue(issue, explicit.number, explicit.repositories)))) {
    blockTarget("指定工单已不可用或仓库不符，请从原对话重新读取项目资料。");
    return;
  }
  const frozen = candidates?.every(item => item.revision) ? new Map(candidates.map(item => [item.number, item.revision])) : undefined;
  const issues = frozen ? eligible.filter(issue => frozen.get(issue.number) === issueRevision(issue)) : eligible;
  if (binding && (!frozen?.has(binding.number) || !issues.length)) {
    if (!save({ ...p, status: "blocked", error: "所绑定的 Issue 已变化或缺少冻结版本，请从原对话重新读取项目资料。" })) {
      throw Error("无法保存自动规划的资料状态。");
    }
    return;
  }
  if (explicit && (issues.length !== 1 || !isDeepStrictEqual(candidates, snapshotIssueCandidates(issues)))) {
    blockTarget("指定工单正文或版本已变化，请从原对话重新读取项目资料。");
    return;
  }
  // 只向选单器提供临时的单工单约束，原对话和持久化受理记录保持不变。
  const selectionFlow = explicit && !snapshot.direct ? { ...snapshot, discoveredIssue: { repo: explicit.repo, number: explicit.number } } : snapshot;
  if (snapshot.direct?.issue !== undefined && (target !== snapshot.direct.issue || reuse || issues.length !== 1
    || !isDeepStrictEqual(candidates, snapshotIssueCandidates(issues)))) {
    blockTarget("指定工单的冻结依据已失效，请核对原目标后重新规划。");
    return;
  }
  let selection: Awaited<ReturnType<SelectGitHubIssues>>;
  try {
    selection = reuse && p.drafts ? "new" : issues.length || (!binding && !explicit && planned)
      ? await select(selectionFlow, planText, issues, signal) : [];
  } catch (error) {
    if (snapshot.direct?.issue === undefined || !(error instanceof TicketValidationError)) throw error;
    blockTarget(error.message);
    return;
  }
  if (snapshot.direct?.issue !== undefined) {
    const material = snapshot.direct.material;
    const item = selection === "new" ? undefined : selection[0];
    if (!material || selection === "new" || selection.length !== 1 || !item || item.number !== snapshot.direct.issue
      || item.revision !== snapshot.direct.issueRevision || !isDeepStrictEqual(item.files, material.paths)
      || !isDeepStrictEqual(item.dependsOn, material.dependencies)
      || !isDeepStrictEqual(item.criteria, material.validation.map(row => row.criterion))
      || !isDeepStrictEqual(item.validation, material.validation) || item.instructions !== material.instructions
      || item.sourcePaths?.length || item.issueText !== candidates?.[0]?.body || item.title !== candidates?.[0]?.title) {
      blockTarget("选单结果与原工单的文件、正文或验收不一致，未进入复核或建单。");
      return;
    }
  }
  if (explicit && (selection === "new" || selection.length !== 1 || selection[0]?.number !== explicit.number
    || selection[0].revision !== frozen?.get(explicit.number))) {
    blockTarget("选单结果未唯一匹配指定工单及其冻结版本，未进入复核或建单。");
    return;
  }
  if (binding && (selection === "new" || selection.some(item => item.number !== binding.number))) {
    throw new TicketValidationError("工单校验未通过：自动规划只能选定发现时绑定的 Issue。");
  }
  const newBatch = !reuse && selection === "new" ? await planned?.draft(snapshot, p.id) : undefined;
  const drafts = (reuse ? p.drafts : undefined) ?? newBatch?.tickets;
  const batchAcceptance = (reuse ? p.batchAcceptance : undefined) ?? newBatch?.batchAcceptance;
  const items = selection === "new" ? [] : selection;
  if (!drafts && frozen && !issues.length && eligible.length) {
    throw new TicketValidationError("工单校验未通过：候选 Issue 已变化，请按最新资料开启新一轮规划。");
  }
  signal.throwIfAborted();
  if (!(drafts?.length || items.length)) {
    if (!save({ ...p, status: "empty" })) throw Error("无法保存选单结果。");
    return;
  }
  const sourceReview = drafts && planned?.sourceReview;
  update({ ...p, items, ...(drafts ? { drafts } : {}), ...(sourceReview ? { sourceReviewRequired: true, sourceHandoff: true } : {}),
    ...(batchAcceptance?.length ? { batchAcceptance } : {}), status: "reviewing" });
  if (drafts) await prepareDrafts(drafts);
  if (!save(draft)) throw Error("无法保存待复核工单。");
  function checkCurrent(quality: QualityReceipt) {
    signal.throwIfAborted();
    if (permitted && !permitted()) throw new TicketValidationError("当前成员或仓库权限已变化，请重新核对。");
    if (quality.flowDigest !== planningDigest(flow)) throw new TicketValidationError("工单校验未通过：规划版本已变化，请重新选单。");
  }
  async function reviewDraft() {
    const { quality, sourceFailure } = await reviewProposal(draft, snapshot, planText, (sourceFindings, sourceError) => {
      update({ ...draft, sourceFindings, ...(sourceError ? { sourceError } : {}) });
      if (!save(draft)) throw Error("无法保存逐单源码复核意见。");
    });
    const { sourceFindings: _complete, ...reviewed } = draft;
    update({ ...reviewed, quality });
    if (sourceFailure) throw sourceFailure.reason;
    return quality;
  }
  for (;;) {
    const quality = draft.pendingCorrection && draft.quality ? draft.quality : await reviewDraft();
    checkCurrent(quality);
    const error = qualityBlock(quality);
    if (!error || !draft.drafts || !sourceReview || !planned || draft.corrected || quality.checks.scope.status === "block") {
      if (!save(error ? { ...draft, status: "blocked", error } : { ...draft, status: "pending" })) throw Error("无法保存质量复核结果。");
      break;
    }
    // 只修正技术核对与验证缺项。产品范围变化要回到原对话，任何修正版都重新复核。
    if (!draft.pendingCorrection) {
      update({ ...draft, pendingCorrection: correctionBinding(draft, planText) });
      if (!save(draft)) throw Error("无法保存首轮复核结果。");
    }
    const corrected = await planned.draft(snapshot, draft.id, {
      findings: error, tickets: draft.drafts ?? [], batchAcceptance: draft.batchAcceptance ?? [],
    });
    checkCurrent(quality);
    const { pendingCorrection: _pending, ...completed } = draft;
    update({ ...completed, corrected: true });
    // 复核对象没有变化，原阻断仍然有效。保留逐单证据和新建路径证明。
    if (isDeepStrictEqual(corrected.tickets, draft.drafts)
      && isDeepStrictEqual(corrected.batchAcceptance, draft.batchAcceptance ?? [])) {
      if (!save({ ...draft, status: "blocked", error })) throw Error("无法保存质量复核结果。");
      break;
    }
    const { quality: _prior, creationProof: _priorProof, batchAcceptance: _priorAcceptance,
      sourceFindings: _priorFindings, sourceError: _priorError, ...proposal } = draft;
    update({ ...proposal, drafts: corrected.tickets, ...(corrected.batchAcceptance.length ? { batchAcceptance: corrected.batchAcceptance } : {}) });
    await prepareDrafts(corrected.tickets);
    if (!save(draft)) throw Error("无法保存修订工单。");
  }
}
