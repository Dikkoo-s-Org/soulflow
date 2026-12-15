import { GitSourceError } from "../../connections/git/errors.mts";
import { TicketValidationError, QualityReviewError } from "../tickets/errors.mts";
import { issueRevision } from "../../connections/issue-tracker.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import type { SelectGitHubIssues, Selection } from "../github-selection.mts";
import { planningDigest, qualityBlock, qualityPacket, reviewQuality, reviewTicketSources, withTicketSourceEvidence,
  type BatchAcceptance, type DraftCorrection, type PlannedTicketBatch, type QualityReceipt, type QualityReviewer,
  type QualityTicket, type TicketSourceFinding, type TicketSourceReviewer } from "../tickets/quality.mts";
import type { Flow } from "./state.mts";

type CreationProof = { revision: string; tickets: { ticket: string; paths: string[] }[] };

export type IssueProposal = {
  id: string; flowId: string; actor: string; planId: string; version: number; base: string;
  items: Selection[]; status: "selecting" | "reviewing" | "blocked" | "pending" | "authorizing" | "submitted" | "declined" | "empty" | "uncertain";
  createdAt: number; approvedAt?: number;
  repairAuthorization?: string;
  drafts?: QualityTicket[];
  creationProof?: CreationProof;
  batchAcceptance?: BatchAcceptance[];
  sourceReviewRequired?: boolean;
  sourceHandoff?: boolean;
  sourceFindings?: TicketSourceFinding[];
  sourceError?: string;
  corrected?: boolean;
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
  publicationValidator, save, track,
}: {
  proposal: IssueProposal; flow: Flow; snapshot: Flow; planText: string; reuse: boolean;
  suggest: (number?: number) => Promise<Parameters<SelectGitHubIssues>[2]>;
  select: SelectGitHubIssues; review: QualityReviewer;
  readSources: (revision: string, paths: string[], signal: AbortSignal) => Promise<Record<string, string>>;
  planned: ConversationDeliveryPlanner | undefined; signal: AbortSignal;
  publicationValidator: (actor: string) => (draft: IssueProposal, tickets: QualityTicket[]) => void;
  save: (proposal: IssueProposal) => boolean;
  track: (proposal: IssueProposal) => void;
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
  const eligible = reuse ? [] : (await suggest(binding?.number)).filter(issue => !binding || issue.number === binding.number);
  const candidates = snapshot.project?.issueCandidates;
  const frozen = candidates?.every(item => item.revision) ? new Map(candidates.map(item => [item.number, item.revision])) : undefined;
  const issues = frozen ? eligible.filter(issue => frozen.get(issue.number) === issueRevision(issue)) : eligible;
  if (binding && (!frozen?.has(binding.number) || !issues.length)) {
    if (!save({ ...p, status: "blocked", error: "所绑定的 Issue 已变化或缺少冻结版本，请从原对话重新读取项目资料。" })) {
      throw Error("无法保存自动规划的资料状态。");
    }
    return;
  }
  const selection = reuse && p.drafts ? "new" : issues.length || (!binding && planned) ? await select(snapshot, planText, issues, signal) : [];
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
  for (;;) {
    const { quality, sourceFailure } = await reviewProposal(draft, snapshot, planText, (sourceFindings, sourceError) => {
      update({ ...draft, sourceFindings, ...(sourceError ? { sourceError } : {}) });
      if (!save(draft)) throw Error("无法保存逐单源码复核意见。");
    });
    const { sourceFindings: _complete, ...reviewed } = draft;
    update({ ...reviewed, quality });
    if (sourceFailure) throw sourceFailure.reason;
    if (quality.flowDigest !== planningDigest(flow)) throw new TicketValidationError("工单校验未通过：规划版本已变化，请重新选单。");
    const error = qualityBlock(quality);
    if (!error || !draft.drafts || !sourceReview || !planned || draft.corrected || quality.checks.scope.status === "block") {
      if (!save(error ? { ...draft, status: "blocked", error } : { ...draft, status: "pending" })) throw Error("无法保存质量复核结果。");
      break;
    }
    // 只修正技术核对与验证缺项。产品范围变化要回到原对话，任何修正版都重新复核。
    update({ ...draft, corrected: true });
    if (!save(draft)) throw Error("无法保存首轮复核结果。");
    const corrected = await planned.draft(snapshot, draft.id, {
      findings: error, tickets: draft.drafts ?? [], batchAcceptance: draft.batchAcceptance ?? [],
    });
    const { quality: _prior, creationProof: _priorProof, batchAcceptance: _priorAcceptance,
      sourceFindings: _priorFindings, sourceError: _priorError, ...proposal } = draft;
    update({ ...proposal, drafts: corrected.tickets, ...(corrected.batchAcceptance.length ? { batchAcceptance: corrected.batchAcceptance } : {}) });
    await prepareDrafts(corrected.tickets);
    if (!save(draft)) throw Error("无法保存修订工单。");
  }
}
