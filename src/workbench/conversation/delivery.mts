import { TicketValidationError } from "../../planning/tickets/errors.mts";
import type { IssueTracker } from "../../connections/issue-tracker.mts";
import { matchesPlanningIssue, planningRepositories, requestedIssueTarget } from "../../planning/issue-references.mts";
import { directPlanCurrent } from "../../planning/conversation/phase-io.mts";
import { acceptanceBlock } from "../../planning/conversation/document-acceptance.mts";
import { snapshotIssueCandidates } from "../../planning/project-context.mts";
import { issueRevision } from "../../connections/issue-tracker.mts";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Checkpoint } from "../../audit/contracts.mts";
import type { ConversationDeliveryEvent } from "./events.mts";
import { IssueDeliverySourcesChanged, type SourceHandoff } from "../../execution/issue/source-handoff.mts";
import { currentGitHubBasis, type Flow } from "../../planning/conversation/flow.mts";
import type { DeliveryReviewScope } from "../../planning/delivery-review.mts";
import { acceptanceCriteria, planningDigest, qualityBatchCurrent, qualityCurrent, qualityPacket, reviewTicketSources,
  type BatchAcceptance, type QualityReviewer } from "../../planning/tickets/quality.mts";
import { correctionBinding, creationProofCurrent, draftUsageKey, MissingBatchSources, planConversationDelivery, reviewError, reviewedSelection, taskForIssue, ticketPaths,
  type ConversationDeliveryPlanner } from "../../planning/conversation/delivery-loop.mts";
import { IssueCoverageGap, type SelectGitHubIssues } from "../../planning/github-selection.mts";
import { createConversationPublication, creationPermitted, evidenceQuestions, draftPreviewText, publicationBatch, publicationCheckMessage, publicationQuestion,
  sourceProducers, type PlannedPublication } from "./publication.mts";
import type { DecisionCard } from "../decisions/demo.mts";
import { GitHubCandidateReadError, type Claim, type createIssueDispatch } from "../issue/dispatch.mts";
import { preparePlannedIssues } from "../issue/publication.mts";
import { goalIssueProgress } from "../issue/view.mts";
import { acceptedGoal, type ReadGoalAcceptance } from "./acceptance.mts";
import { activePrePrAmendment, amendedScope, amendmentRecoveryBound } from "../issue/amendment/record.mts";

import { createEvidenceControl, type IssueProposal, proposalCheckpoint, storedProposalField } from "./proposal.mts";

export type { IssueProposal } from "./proposal.mts";

const proposalSource = (flow: Flow, planText?: string) => flow.direct?.blocked && directPlanCurrent(flow)
  ? flow.source : currentGitHubBasis(flow, planText);
const valid = (p: IssueProposal, flow: Flow | undefined) => {
  const plan = flow && proposalSource(flow);
  return plan?.id === p.planId && plan.version === p.version;
};
const validated = (p: IssueProposal, flow: Flow | undefined) => valid(p, flow) && creationProofCurrent(p)
  && qualityCurrent(p.quality, flow, reviewedSelection(p))
  && (!p.drafts?.some(ticket => ticket.delivery)
    || p.drafts.every(ticket => p.quality?.breakdown?.some(finding => finding.ticket === ticket.id && finding.status === "pass")))
  && (!p.sourceReviewRequired || p.drafts?.every(ticket => p.quality?.sourceChecks?.some(finding =>
    finding.ticket === ticket.id && finding.status === "pass" && finding.revision === p.base
    && JSON.stringify(finding.paths) === JSON.stringify(ticketPaths(ticket)))));

export function createConversationDelivery(github: Pick<ReturnType<typeof createIssueDispatch>, "permits" | "suggest" | "claimApproved">
  & Partial<Pick<ReturnType<typeof createIssueDispatch>, "registerTaskEvidence" | "progressClaim">>
  & { deviceRepair?: boolean }, store: Checkpoint<IssueProposal, ConversationDeliveryEvent>,
  select: SelectGitHubIssues, review: QualityReviewer,
  readSources: (revision: string, paths: string[], signal: AbortSignal) => Promise<Record<string, string>>,
  planned?: PlannedPublication & ConversationDeliveryPlanner,
  tracker?: Pick<IssueTracker, "repo" | "remoteRepo">, readGoalAcceptance?: ReadGoalAcceptance) {
  const proposals = new Map<string, IssueProposal>();
  const proposalIdsByFlow = new Map<string, Set<string>>();
  function rememberProposal(p: IssueProposal) {
    const ids = proposalIdsByFlow.get(p.flowId) ?? new Set<string>();
    ids.add(p.id);
    proposalIdsByFlow.set(p.flowId, ids);
    proposals.set(p.id, p);
  }
  const checkedTargets = new Set<string>();
  function requestedTarget(flow: Flow) {
    if (flow.discoveredIssue) return;
    const target = requestedIssueTarget(flow.prompt);
    if (!target) return;
    // null 表示明确点名但连接无法核实，尤其是重启后旧仓库别名失效的情况。
    const repo = (tracker?.repo ?? flow.project?.github.repo)?.toLowerCase();
    if (!repo) return null;
    const repositories = planningRepositories(repo, tracker?.remoteRepo);
    if (target.repo && !repositories.has(target.repo)) return null;
    return { number: target.number, repo, repositories };
  }
  function currentProposal(p: IssueProposal, flow: Flow | undefined) {
    if (!flow || !validated(p, flow)) return false;
    // 恢复检查点前或保存失败时，旧卡也不能授权。已批准的发布仍按原凭据核对。
    if (p.approvedAt === undefined && acceptanceBlock(flow)) return false;
    if ((flow.goal || flow.brief) && (flow.requestedBy !== p.actor || !github.permits(p.actor)
      || p.base !== flow.project?.repository?.revision
      || (tracker?.repo ?? flow.project?.github.repo)?.toLowerCase() !== flow.project?.github.repo?.toLowerCase())) return false;
    if (flow.direct) {
      const direct = flow.direct;
      const repo = tracker?.repo ?? flow.project?.github.repo;
      if (!directPlanCurrent(flow) || direct.blocked || !direct.material || !repo
        || repo.toLowerCase() !== direct.repo.toLowerCase() || p.base !== direct.revision
        || flow.requestedBy !== p.actor || !github.permits(p.actor)
        || (p.approvedAt === undefined && !checkedTargets.has(p.id))) return false;
      if (direct.issue !== undefined && (p.drafts || p.items.length !== 1 || p.items[0]?.number !== direct.issue
        || p.items[0].revision !== direct.issueRevision)) return false;
    }
    const requested = requestedTarget(flow);
    if (requested === null) return false;
    if (!requested) return true;
    const candidates = flow.project?.issueCandidates;
    return (p.approvedAt !== undefined || checkedTargets.has(p.id)) && !p.drafts && p.items.length === 1
      && flow.project?.github.status === "read" && flow.project.github.repo?.toLowerCase() === requested.repo
      && candidates?.length === 1 && candidates[0]?.number === requested.number && !!candidates[0].revision
      && p.items[0]?.number === requested.number && p.items[0].revision === candidates[0].revision;
  }
  const abort = new AbortController();
  const active = new Set<Promise<unknown>>();
  function save(p: IssueProposal, actor = p.actor) {
    // 终止本轮时不能把待续修标记带进不可恢复的终态。
    if (p.status === "blocked" && p.pendingCorrection) {
      const { pendingCorrection: _pending, ...blocked } = p;
      p = blocked;
    }
    if (!store.save(p.id, proposalCheckpoint(p), { kind: "github.selection", flowId: p.flowId, subject: p.id, details: {
      actor, status: p.status, approvedAt: p.approvedAt, planId: p.planId, version: p.version, base: p.base,
      quality: p.quality, reason: p.error,
      ...(p.repairAuthorization ? { repairAuthorization: p.repairAuthorization } : {}),
      issues: p.items.map(({ number, files, dependsOn, sourcePaths }) => ({ number, files, dependsOn, sourcePaths })),
      ...(p.drafts ? { drafts: p.drafts.map(({ id, dependsOn, paths, delivery }) => ({ id, dependsOn, paths, delivery })), published: p.published } : {}),
      ...(p.creationProof ? { creationProof: p.creationProof } : {}),
      ...(p.batchAcceptance?.length ? { batchAcceptance: p.batchAcceptance } : {}),
      ...(p.corrected ? { corrected: true } : {}),
      ...(p.sourceHandoff ? { sourceHandoff: true } : {}),
      ...(p.sourceFindings?.length ? { sourceFindings: p.sourceFindings } : {}),
      ...(p.sourceError ? { sourceError: p.sourceError } : {}),
    } })) return false;
    rememberProposal(p);
    return true;
  }
  function holdPublication(p: IssueProposal, actor: string) {
    const held: IssueProposal = { ...(proposals.get(p.id) ?? p), status: "uncertain", error: publicationCheckMessage(p) };
    // 原批准已落库。补偿写入失败时保留本机的续办入口，续办仍需先保存 authorizing。
    if (!save(held, actor)) rememberProposal(held);
  }
  function boundProposal(claim: Pick<Claim, "number" | "requestId" | "claimedBy" | "approval" | "delivery">, flow: Flow | undefined) {
    const p = proposals.get(claim.requestId);
    const bound = claim.approval;
    const receipt = p?.quality;
    if (!p || p.approvedAt === undefined || p.actor !== claim.claimedBy || !bound?.quality || !flow || !receipt
      || !creationPermitted(p, planned?.createFilesAllowed)
      || p.flowId !== bound.flowId || p.flowId !== flow.id || p.planId !== bound.planId || p.version !== bound.version
      || bound.quality.policy !== receipt.policy || bound.quality.flowDigest !== receipt.flowDigest
      || bound.quality.batchDigest !== receipt.batchDigest || !currentProposal(p, flow)) return;
    const draft = p.drafts?.[p.published?.indexOf(claim.number) ?? -1];
    const expected = draft?.createFiles ?? [];
    const actual = claim.delivery?.createFiles ?? [];
    if (!isDeepStrictEqual(expected, actual) || (expected.length && (claim.delivery?.baseRevision !== p.base
      || !isDeepStrictEqual(claim.delivery.files, draft?.paths)
      || !isDeepStrictEqual(claim.delivery.sourcePaths ?? [], draft?.sources ?? [])))) return;
    return p;
  }
  function goalProgress(p: IssueProposal, flow: Flow | undefined) {
    if (!flow || !github.progressClaim || p.approvedAt === undefined || p.status !== "submitted"
      || (flow.requestedBy && p.actor !== flow.requestedBy) || !github.permits(p.actor)) return;
    const issues = p.published ?? p.items.map(item => item.number);
    const tasks = p.taskEvidence?.history.at(-1)?.tasks;
    if (tasks && !currentProposal(p, flow)) return;
    const entries = issues.map((number, index) => {
      const taskId = tasks && taskForIssue(p, number);
      const task = tasks?.find(entry => entry.task === taskId);
      if (task && (task.status === "waiting" || task.approved !== task.revision)) {
        const reason = [...new Set(task.waits.map(wait => wait.reason))].join("、");
        const next = [...new Set(task.waits.map(wait => wait.followUp))].join("、");
        return { row: { number, phase: "waiting", stage: task.status === "waiting" ? "等待补证" : "等待当前版本授权", reason,
          next: next || "核对任务授权", criteria: task.criteria, owner: undefined, session: undefined } };
      }
      const source = github.progressClaim?.(number);
      const claim = source?.claim;
      const item = p.drafts?.[index] ?? p.items.find(item => item.number === number && item.revision === claim?.approval?.issueRevision);
      if (!claim || !item || claim.number !== number || boundProposal(claim, flow) !== p
        || (claim.observedIssueRevision && claim.observedIssueRevision !== claim.approval?.issueRevision)
        || claim.delivery?.dependsOn.some(id => !issues.includes(id))) {
        return { row: { number, stage: "进展未知", owner: undefined, criteria: undefined, session: undefined } };
      }
      return { row: { number, criteria: item.criteria, phase: claim.phase, repair: claim.reviewFix?.state,
        participation: source.participation, ...goalIssueProgress(claim, source.full) }, review: source.review };
    });
    const requirements = flow.goal ? currentGitHubBasis(flow)
      : flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements");
    const criteria = acceptanceCriteria(flow).map(item => item.id);
    const repo = flow.project?.github.repo;
    const receipt = repo && requirements && acceptedGoal(readGoalAcceptance, {
      repo, flowId: p.flowId, batchId: p.id, planId: p.planId, planVersion: p.version,
      requirementsId: requirements.id, requirementsVersion: requirements.version,
    }, criteria, entries);
    return { progress: entries.map(entry => entry.row), version: p.version, requirementsVersion: requirements?.version,
      criteria, ...(receipt ? { goalReceipt: receipt } : {}) };
  }
  for (const p of store.load(storedProposalField)) {
    const gap = p.status === "uncertain" && p.approvedAt === undefined && IssueCoverageGap.fromLegacy(p.error);
    if (gap) {
      if (!save({ ...p, status: "blocked", error: gap.message })) throw Error("无法恢复 GitHub 选单。");
      continue;
    }
    const incompleteDrafts = p.approvedAt === undefined && p.drafts?.some(ticket => !ticket.delivery);
    if (p.status === "pending" && p.approvedAt === undefined && p.drafts?.length && !incompleteDrafts
      && (!creationProofCurrent(p) || (p.quality && !qualityBatchCurrent(p.quality, reviewedSelection(p))))) {
      const { quality: _quality, creationProof: _proof, sourceReviewRequired: _sourceReview,
        failureReason: _priorFailure, ...unverified } = p;
      if (!save({ ...unverified, status: "uncertain", error: "工单的冻结证明或原复核结果已失效，请重新核对。" })) {
        throw Error("无法恢复 GitHub 选单。");
      }
      continue;
    }
    if (p.status === "pending" && p.approvedAt === undefined && p.drafts?.length && !incompleteDrafts
      && planned?.sourceReview && !p.sourceReviewRequired) {
      const { quality: _previous, ...unapproved } = p;
      if (!save({ ...unapproved, sourceReviewRequired: true, status: "uncertain", error: "原批次需要补齐逐单源码复核，请重新校验。" })) {
        throw Error("无法恢复 GitHub 选单。");
      }
      continue;
    }
    if (p.status === "selecting" || p.status === "reviewing" || p.status === "authorizing"
      || (p.status === "pending" && (!p.quality || incompleteDrafts))) {
      if (!save({ ...p, status: "uncertain", error: p.approvedAt !== undefined
        ? publicationCheckMessage(p)
        : incompleteDrafts ? "旧工单缺少逐单拆分依据，请重新核对后授权。" : "请选择重新核对本轮 GitHub 工单。" })) {
        throw Error("无法恢复 GitHub 选单。");
      }
    } else if (p.failureReason === undefined && p.status === "uncertain" && p.approvedAt === undefined && p.drafts?.length
      && p.error === "工单校验未通过：部分源码无法装入复核资料，请缩小范围后重新选单。") {
      // v1 只保存了展示文案，兼容读取时使用当时的原文。
      rememberProposal({ ...p, failureReason: "missing-batch-sources" });
    } else rememberProposal(p);
  }
  // 仅核对正式拆单能力，不能用候选工单或一次试选替代真实可用的交付连接。
  function handlesTickets(flow: Flow, planText?: string) {
    if (flow.mode === "discussion") return false;
    const actor = flow.requestedBy;
    const project = flow.project;
    if (abort.signal.aborted || !actor || !planText?.trim() || !project?.repository?.revision
      || project.github.status !== "read" || !project.github.repo || !github.permits(actor) || !planned?.draft) return false;
    const connection = planned.connection(actor);
    return !!connection?.creation && connection.repo.toLowerCase() === project.github.repo.toLowerCase();
  }

  function directTarget(flow: Flow, planText: string): { issue?: number } | undefined {
    if (flow.mode === "discussion") return;
    const actor = flow.requestedBy;
    const project = flow.project;
    if (abort.signal.aborted || !actor || !github.permits(actor) || !planText.trim()
      || project?.github.status !== "read" || !project.github.repo || !project.repository?.revision) return;
    const requested = requestedTarget(flow);
    if (requested === null) return;
    const issue = flow.discoveredIssue?.number ?? requested?.number;
    if (issue !== undefined) return { issue };
    if (handlesTickets(flow, planText)) return {};
  }

  function begin(flow: Flow, planText?: string, retry = false) {
    if (flow.mode === "discussion") return false;
    const plan = proposalSource(flow, planText);
    const base = flow.project?.repository?.revision;
    const actor = flow.requestedBy;
    if (abort.signal.aborted || !plan || !base || !planText || !actor || !github.permits(actor)) return false;
    if ((flow.goal || flow.brief) && !handlesTickets(flow, planText)) return false;
    const prior = [...proposals.values()].reverse().find(p => p.flowId === flow.id && p.planId === plan.id && p.version === plan.version);
    const requested = requestedTarget(flow);
    if (flow.direct) {
      const direct = flow.direct;
      const repo = tracker?.repo ?? flow.project?.github.repo;
      const changed = !directPlanCurrent(flow, planText) || !repo || repo.toLowerCase() !== direct.repo.toLowerCase()
        || (flow.discoveredIssue?.number ?? requested?.number) !== direct.issue;
      if (direct.blocked || changed) {
        if (prior?.approvedAt !== undefined || (prior?.status === "blocked" && flow.replan?.batchId !== prior.id)) return false;
        const blocked: IssueProposal = { id: randomUUID(), actor, flowId: flow.id, planId: plan.id, version: plan.version,
          base, createdAt: Date.now(), items: [], status: "blocked",
          error: direct.blocked ?? "原始开发依据或仓库连接已变化，请重新核对原目标。" };
        return save(blocked);
      }
    }
    const error = requested === null ? "无法核对指定工单所属的仓库，请检查仓库连接后重新规划。" : acceptanceBlock(flow);
    if (error) {
      if (prior && (prior.actor !== actor || prior.approvedAt !== undefined || !["pending", "uncertain", "blocked"].includes(prior.status))) return false;
      if (prior?.status === "blocked" && prior.error === error) return false;
      const blocked = prior ?? { id: randomUUID(), actor, flowId: flow.id, planId: plan.id, version: plan.version,
        base, createdAt: Date.now(), items: [] };
      return save({ ...blocked, status: "blocked", error });
    }
    // 重启时不能直接恢复旧审批卡。保留旧提案供追溯，重新读取目标并生成独立审批标识。
    const restored = (requested || flow.direct) && prior?.status === "pending" && prior.approvedAt === undefined && !checkedTargets.has(prior.id);
    if (restored && prior) {
      if (!save({ ...prior, status: "blocked", error: "工作台恢复后需重新核对指定工单及其冻结版本。" })) return false;
    } else if (retry ? !prior || !["uncertain", "blocked"].includes(prior.status) || prior.approvedAt !== undefined : !!prior) return false;
    const snapshot = structuredClone(flow);
    const reuse = !requested && !flow.discoveredIssue && flow.direct?.issue === undefined && retry
      && planned?.sourceReview && prior?.actor === actor && prior.base === base
      && prior.status === "uncertain" && (prior.failureReason === "missing-batch-sources" || prior.sourceReviewRequired)
      && prior.drafts?.length && creationProofCurrent(prior) ? prior : undefined;
    if (prior?.pendingCorrection && (!reuse?.quality || (flow.project?.github.repo && !handlesTickets(flow, planText))
      || reuse.quality.flowDigest !== planningDigest(snapshot)
      || !qualityBatchCurrent(reuse.quality, reviewedSelection(reuse))
      || correctionBinding(reuse, planText) !== prior.pendingCorrection)) return false;
    const p: IssueProposal = { id: reuse?.id ?? randomUUID(), flowId: flow.id, planId: plan.id, version: plan.version,
      actor, base, status: "selecting", createdAt: reuse?.createdAt ?? Date.now(), items: [],
      ...(reuse?.pendingCorrection && reuse.quality ? { pendingCorrection: reuse.pendingCorrection, quality: reuse.quality,
        sourceReviewRequired: true, sourceHandoff: true, ...(reuse.creationProof ? { creationProof: reuse.creationProof } : {}) } : {}),
      ...(reuse?.drafts ? { drafts: reuse.drafts, ...(reuse.batchAcceptance?.length ? { batchAcceptance: reuse.batchAcceptance } : {}),
        ...(reuse.corrected ? { corrected: true } : {}) } : {}) };
    if (!save(p)) return false;
    const task = (async () => {
      let draft = p;
      try {
        await planConversationDelivery({ proposal: p, flow, snapshot, planText, reuse: !!reuse,
          permitted: () => flow.requestedBy === actor && github.permits(actor)
            && (!draft.drafts || !flow.project?.github.repo || handlesTickets(flow, planText)),
          suggest: number => github.suggest(number), select, review, readSources, planned, signal: abort.signal,
          ...(requested ? { requested } : {}),
          save(next) {
            if (!save(next)) return false;
            if ((requested || snapshot.direct) && next.status === "pending") checkedTargets.add(next.id);
            return true;
          },
          track(next) { draft = next; },
          publicationValidator(owner) {
            const connection = planned?.connection(owner);
            if (!connection?.creation) throw new TicketValidationError("工单校验未通过：当前 GitHub 连接不支持创建 Issue。");
            return (proposal, tickets) => { preparePlannedIssues(publicationBatch(proposal, tickets), connection.repo); };
          },
        });
      } catch (error) {
        if (error instanceof IssueCoverageGap || (snapshot.direct && !draft.pendingCorrection && error instanceof TicketValidationError)) {
          save({ ...draft, status: "blocked", error: error.message });
          return;
        }
        const message = error instanceof GitHubCandidateReadError ? error.message
          : reviewError(error, "无法完成 GitHub 选单或质量复核，可以重试。");
        const failureReason = error instanceof MissingBatchSources ? "missing-batch-sources" : "other";
        save({ ...draft, status: "uncertain", error: message, failureReason });
      }
    })();
    active.add(task);
    void task.finally(() => active.delete(task));
    return true;
  }
  const acceptanceText = (item: BatchAcceptance) =>
    `${item.criterion} · ${item.owner === "batch" ? "整批验收" : `关联 Issue #${item.issue}`} · ${item.procedure} → ${item.expected}`;

  const publication = createConversationPublication({ proposals, github, boundProposal, planned, valid, validated: currentProposal, save, holdPublication, signal: abort.signal, active });
  const taskEvidence = createEvidenceControl({ proposals, save, resume: publication.resumeEvidence,
    closed: () => abort.signal.aborted,
    current: (p, flow) => currentProposal(p, flow) && github.permits(p.actor) && !abort.signal.aborted,
    register: github.registerTaskEvidence });
  return {
    taskEvidence,
    begin: Object.assign(begin, { handlesTickets, directTarget }),
    cards(flows: Flow[], actor: string): DecisionCard[] {
      return [...proposals.values()].filter(p => p.actor === actor && p.status === "pending"
        && currentProposal(p, flows.find(flow => flow.id === p.flowId))).map(p => ({
        id: p.id, kind: "github-authorization", flowId: p.flowId, title: "授权 GitHub 工单交付",
        session: `开发计划 v${p.version} · ${p.base.slice(0, 8)}`, status: "pending",
        prompt: p.drafts ? [...p.drafts.map(draft => [`${draft.id} · ${draft.title}`,
          `依赖：${draft.dependsOn.join("、") || "无"}`, draftPreviewText(p, draft)].join("\n")),
          ...(p.batchAcceptance?.length ? [["另行待验收（不建 Issue）", ...p.batchAcceptance.map(acceptanceText)].join("\n")] : [])].join("\n\n") : p.items.map(item => [
          `#${item.number} ${item.title}`, `依据：${item.reason}`,
          `范围：${item.files.join("、")}`, `依赖：${item.dependsOn.map(n => `#${n}`).join("、") || "无"}`,
          `执行要求：${item.instructions}`,
          ...item.validation.map(({ criterion, procedure, expected }) => `${criterion}：${procedure} → ${expected}`),
        ].join("\n")).join("\n\n"),
        questions: [publicationQuestion(p, flows.find(flow => flow.id === p.flowId)?.project?.github.repo,
          planned?.createFilesAllowed, github.deviceRepair), ...evidenceQuestions(p, flows.find(flow => flow.id === p.flowId))],
        timeline: [{ label: "待确认交付范围", at: new Date(p.createdAt).toISOString() },
          ...(p.taskEvidence?.history.map(frame => ({ label: "已绑定任务依赖", at: new Date(frame.at).toISOString() })) ?? [])],
      }));
    },
    statuses(flows: Flow[], actor: string) {
      const byId = new Map(flows.map(flow => [flow.id, flow]));
      const latest = new Map([...proposals.values()].filter(p => p.actor === actor && valid(p, byId.get(p.flowId)))
        .map(p => [p.flowId, p]));
      return [...latest.values()].map(p => {
        const { flowId, status, items, approvedAt, error, quality, drafts, published, batchAcceptance, sourceFindings, sourceError, taskEvidence, id, version } = p;
        return {
          ...(taskEvidence ? { batchId: id, version, taskEvidence } : {}),
          ...(approvedAt !== undefined || status === "declined" ? { decisionId: id, version } : {}),
          ...goalProgress(p, byId.get(flowId)),
          flowId, status, approved: approvedAt !== undefined, issues: published ?? items.map(item => item.number), error, quality,
          ...(drafts ? { createsIssues: true } : {}),
          ...(batchAcceptance?.length ? { batchAcceptance } : {}),
          ...(!quality && sourceFindings?.length ? { sourceFindings } : {}),
          ...(sourceError && sourceError !== error ? { sourceError } : {}),
        };
      });
    },
    has(id: string) { return proposals.has(id); },
    draftUsageKeys(flowId: string, requestId?: string, issue?: number) {
      const proposal = requestId === undefined ? undefined : proposals.get(requestId);
      const ticket = proposal?.flowId === flowId && proposal.published && issue !== undefined
        ? proposal.drafts?.[proposal.published.indexOf(issue)] : undefined;
      // 索引只保存提案标识，发布、续办和恢复后仍以当前提案的草稿归属为准。
      const published = new Set<string>();
      for (const id of proposalIdsByFlow.get(flowId) ?? []) {
        const p = proposals.get(id);
        if (p?.flowId !== flowId || !p.published?.length) continue;
        for (const draft of p.drafts ?? []) published.add(draftUsageKey(p.id, draft));
      }
      return { issue: ticket && proposal ? draftUsageKey(proposal.id, ticket) : undefined, published };
    },
    reviewScope(claim: Pick<Claim, "number" | "requestId" | "claimedBy" | "approval" | "delivery" | "sourceRefresh" | "prePrAmendments">, flow: Flow | undefined): DeliveryReviewScope | undefined {
      const p = boundProposal(claim, flow);
      if (!p || !flow) return;
      const selected = p.items.find(issue => issue.number === claim.number && issue.revision === claim.approval?.issueRevision);
      const draft = p.drafts && p.published ? p.drafts[p.published.indexOf(claim.number)] : undefined;
      const issue = draft ?? selected;
      if (!issue) return;
      const criteria = new Map(acceptanceCriteria(flow).map(({ id, text }) => [id, text]));
      const mapped = issue.validation.flatMap(row => {
        const text = criteria.get(row.criterion);
        return text ? [{ ...row, text }] : [];
      });
      if (!mapped.length || mapped.length !== issue.validation.length) return;
      return amendedScope(claim, { request: flow.prompt, criteria: mapped,
        files: draft ? [...draft.paths, ...(draft.createFiles ?? [])] : selected?.files ?? [] });
    },
    async reviewHandoff(claim: Claim, flow: Flow | undefined, proof: SourceHandoff, sources: Record<string, string>, signal: AbortSignal) {
      const p = boundProposal(claim, flow);
      const reviewer = planned?.sourceReview?.reviewer;
      const original = p?.published ? p.drafts?.[p.published.indexOf(claim.number)] : undefined;
      if (!p?.sourceHandoff || !p.drafts || !p.published || p.status !== "submitted" || !flow || !reviewer || !original
        || proof.original !== p.base) throw new IssueDeliverySourcesChanged();
      const amendment = activePrePrAmendment(claim);
      if (amendment && (claim.sourceRefresh?.amendmentId !== amendment.id || !claim.pendingWorkerAttempt
        || !amendmentRecoveryBound(claim, claim.pendingWorkerAttempt, proof.execution)
        || amendment.validation.some(v => !original.validation.some(row => row.criterion === v.criterion)))) throw new IssueDeliverySourcesChanged();
      const scope = amendedScope(claim, { request: flow.prompt, criteria: original.validation.map(row => ({ ...row, text: row.criterion })),
        files: original.paths });
      const draft = !amendment ? original : { ...original, paths: scope.files, validation: scope.criteria.map(({ text: _text, ...row }) => row),
        instructions: [original.instructions, `追加修订 ${amendment.id}，允许补充测试：${amendment.testFiles.join("、")}`].join("\n") };
      const expected = sourceProducers(p, draft).map(({ path, parent }) =>
        `${p.published?.[p.drafts?.findIndex(ticket => ticket.id === parent) ?? -1]}:${path}`).sort();
      const actual = proof.producers.flatMap(producer => producer.sources.map(path => `${producer.issue}:${path}`)).sort();
      if (!proof.changedPaths.length || !expected.length || JSON.stringify(expected) !== JSON.stringify(actual)
        || (proof.refreshed ? claim.sourceRefresh?.revision !== proof.execution || proof.changedPaths.some(path => !ticketPaths(draft).includes(path))
          : proof.changedPaths.some(path => !proof.producers.some(producer => producer.sources.includes(path))))) throw new IssueDeliverySourcesChanged();
      // 原批次仍按原文校验；追加验证有独立授权，作为本次源码复核工单传入。
      const packet = qualityPacket(flow, p.base, amendment?.id ?? p.id, p.drafts, {}, p.batchAcceptance);
      const verifiedUpstream = proof.producers.map(({ issue, pull, merge, sources }) =>
        ({ issue, pull, mergeCommit: merge, paths: sources }));
      return reviewTicketSources({ ...packet, revision: proof.execution }, draft, sources, reviewer, signal,
        { original: p.base, changedPaths: proof.changedPaths, verifiedUpstream,
          ...(amendment ? { authorizedTestPaths: amendment.testFiles } : {}) }, flow.id, { issue: claim.number });
    },
    replanFeedback(flow: Flow, actor: string) {
      const p = [...proposals.values()].reverse().find(item => item.flowId === flow.id && item.actor === actor && valid(item, flow));
      if (!p || p.approvedAt !== undefined || !p.error) return;
      const partialBlocks = p.status === "uncertain" && p.sourceReviewRequired && p.sourceError
        && flow.project?.repository?.revision === p.base
        ? (p.quality?.sourceChecks ?? p.sourceFindings ?? []).filter(check => check.status === "block" && check.revision === p.base
          && p.drafts?.some(ticket => ticket.id === check.ticket && JSON.stringify(ticketPaths(ticket)) === JSON.stringify(check.paths)))
        : [];
      if (p.status !== "blocked" && !partialBlocks.length) return;
      const checks = p.status === "blocked" ? p.quality?.sourceChecks ?? [] : partialBlocks;
      const sourcePaths = [...new Set(checks.flatMap(check =>
        check.evidence.flatMap(({ ref }) => ref.startsWith("repo:") && check.paths.includes(ref.slice(5)) ? [ref.slice(5)] : [])))];
      const findings = [p.error, ...partialBlocks.map(check => `${check.ticket} 源码：${check.summary}`)].join("\n");
      return { batchId: p.id, findings, ...(sourcePaths.length ? { sourcePaths } : {}) };
    },
    locks(flowId: string) { return [...proposals.values()].some(p => p.flowId === flowId
      && p.approvedAt !== undefined); },
    ...publication,
    async answer(id: string, actor: string, input: unknown, flows: Flow[]) {
      const p = proposals.get(id);
      const flow = p && flows.find(item => item.id === p.flowId);
      const direct = flow?.direct;
      if (!p || !flow || !direct || p.actor !== actor || p.status !== "pending"
        || !input || typeof input !== "object" || !("authorization" in input)
        || input.authorization === "暂不执行") return publication.answer(id, actor, input, flows);
      if (abort.signal.aborted || !currentProposal(p, flow)) return 409;
      // 审批卡展示后工单仍可能被修改、关闭或认领。异步回读后再次核对原卡和成员权限。
      if (direct.issue !== undefined) {
        const number = direct.issue;
        let eligible: Awaited<ReturnType<typeof github.suggest>>;
        try { eligible = await github.suggest(number); } catch { return 503; }
        if (abort.signal.aborted || proposals.get(id) !== p || !currentProposal(p, flow)) return 409;
        const issue = eligible[0];
        const repositories = planningRepositories(direct.repo, tracker?.remoteRepo);
        if (eligible.length !== 1 || !issue || !matchesPlanningIssue(issue, number, repositories)
          || issueRevision(issue) !== direct.issueRevision
          || !isDeepStrictEqual(snapshotIssueCandidates(eligible), flow.project?.issueCandidates)) {
          if (!save({ ...p, status: "blocked", error: `指定工单 #${number} 已变化或不可用，请重新读取原工单并复核。` })) return 503;
          checkedTargets.delete(id);
          return 409;
        }
      }
      return publication.answer(id, actor, input, flows);
    },
    async close() { abort.abort(); await Promise.allSettled(active); },
  };
}
