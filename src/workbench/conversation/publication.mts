import { isDeepStrictEqual } from "node:util";
import { issueRevision } from "../../connections/issue-tracker.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { validateCreateFiles, type DeliverySpec } from "../../delivery/plan.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import { creationProofCurrent } from "../../planning/conversation/delivery-loop.mts";
import type { Flow } from "../../planning/conversation/flow.mts";
import type { QualityTicket } from "../../planning/tickets/quality.mts";
import { ticketDeliveryLines } from "../../planning/tickets/delivery.mts";
import type { IssueProposal } from "./proposal.mts";
import type { createIssueDispatch } from "../issue/dispatch.mts";
import type { createPlannedIssuePublication, PlannedIssueBatch } from "../issue/publication.mts";

const approve = "授权执行并开草稿 PR";
export const approveCreation = "授权创建 Issue、执行并开草稿 PR";
export const decline = "暂不执行";

const approvedAndUncertain = (p: IssueProposal) => p.approvedAt !== undefined && p.status === "uncertain";
const requiresFileCreation = (p: IssueProposal) => p.drafts?.some(draft => !!draft.createFiles?.length) ?? false;
const hasIndependentIssue = (p: IssueProposal) => !requiresFileCreation(p)
  && (p.drafts ?? p.items).some(ticket => !ticket.dependsOn.length);

function repairAuthorization(p: IssueProposal) {
  return sha256Hex(JSON.stringify([p.actor, p.id, p.flowId, p.planId, p.version, p.base, p.approvedAt,
    p.quality?.policy, p.quality?.flowDigest, p.quality?.batchDigest]));
}

export function creationPermitted(p: IssueProposal, allowed?: readonly string[]) {
  if (!requiresFileCreation(p)) return true;
  if (!allowed?.length || !creationProofCurrent(p)) return false;
  const drafts = p.drafts ?? [];
  try {
    validateCreateFiles({ createFiles: drafts.flatMap(draft => draft.createFiles ?? []),
      files: drafts.flatMap(draft => draft.paths), sourcePaths: drafts.flatMap(draft => draft.sources ?? []),
      maxFiles: allowed.length, isAllowed: path => allowed.includes(path) });
    return true;
  } catch { return false; }
}

export function publicationQuestion(p: IssueProposal, repo?: string, allowed?: readonly string[], deviceRepair = false) {
  const preview = !creationPermitted(p, allowed);
  const options = [{ label: decline, description: "结束本次选单。" }];
  if (!preview) options.unshift({ label: p.drafts ? approveCreation : approve,
    description: p.drafts ? "允许创建、认领 Issue 和推送任务分支。评审和合并由成员负责。"
      : "允许认领和推送任务分支。评审和合并由成员负责。" });
  const prompt = preview ? "已确认拟新建路径在冻结提交中缺失。当前仅供预览，执行支持尚未接入。"
    : p.drafts ? `确认在 ${repo ?? "关联仓库"} 创建上述 Issue，并将它们交给 Codex 开发、测试和开草稿 PR？`
      : "确认 Codex 按上述范围开发、测试并开关联草稿 PR？";
  return { id: "authorization", title: "工单交付授权", prompt, allowCustom: false, options,
    ...(deviceRepair && !preview && hasIndependentIssue(p) ? { allowSameScopeRepair: true } : {}) };
}

export const publicationCheckMessage = (p: IssueProposal) => p.drafts
  ? "建单或派发结果待核对。续办会核对已创建的 Issue 和认领状态。"
  : "认领结果待核对。续办会核对原批次中各张 Issue 的负责人。";

export const sourceProducers = (p: IssueProposal, ticket: QualityTicket) => p.sourceHandoff
  ? (p.drafts ?? []).filter(parent => ticket.dependsOn.includes(parent.id)).flatMap(parent =>
    (ticket.sources ?? []).filter(path => parent.paths.includes(path)).map(path => ({ path, parent: parent.id })))
  : [];
const verificationText = (validation: QualityTicket["validation"]) =>
  validation.map(({ criterion, procedure, expected }) => `${criterion}：${procedure} → ${expected}`);
const draftInstructions = (draft: QualityTicket) => [
  ...(draft.delivery ? ticketDeliveryLines(draft.delivery) : []), draft.instructions,
].join("\n");
const draftText = (p: IssueProposal, draft: QualityTicket, preview: string[] = []) =>
  [draftInstructions(draft), "", `允许修改：${draft.paths.join("、")}`, ...preview,
    ...sourceProducers(p, draft).map(({ path, parent }) => `只读交接：${parent} 合并后重新核对 ${path}`),
    ...verificationText(draft.validation)].join("\n");
export function draftPreviewText(p: IssueProposal, draft: QualityTicket) {
  if (!requiresFileCreation(p)) return draftText(p, draft);
  const readOnly = draft.sources?.filter(path => !draft.paths.includes(path));
  return draftText(p, draft, [
    ...(draft.createFiles?.length ? [`拟新建：${draft.createFiles.join("、")}`] : []),
    `只读资料：${readOnly?.join("、") || "无"}`,
  ]);
}
export const publicationBatch = (proposal: IssueProposal, drafts: readonly QualityTicket[]): PlannedIssueBatch => ({
  ...proposal, drafts: drafts.map(draft => ({ id: draft.id, title: draft.title,
    body: draftPreviewText(proposal, draft), dependsOn: draft.dependsOn })),
});

export type PlannedPublication = {
  publish: ReturnType<typeof createPlannedIssuePublication>;
  connection: (actor: string) => Parameters<ReturnType<typeof createPlannedIssuePublication>>[1] | undefined;
  createFilesAllowed?: readonly string[];
};

type PublicationOptions = {
  proposals: ReadonlyMap<string, IssueProposal>;
  github: Pick<ReturnType<typeof createIssueDispatch>, "permits" | "claimApproved"> & { deviceRepair?: boolean };
  boundProposal: (claim: Claim, flow: Flow | undefined) => IssueProposal | undefined;
  planned: PlannedPublication | undefined;
  valid: (p: IssueProposal, flow: Flow | undefined) => boolean;
  validated: (p: IssueProposal, flow: Flow | undefined) => boolean | undefined;
  save: (p: IssueProposal, actor: string) => boolean;
  holdPublication: (p: IssueProposal, actor: string) => void;
  signal: AbortSignal;
  active: Set<Promise<unknown>>;
};

export function createConversationPublication({ proposals, github, boundProposal, planned, valid, validated, save, holdPublication, signal, active }: PublicationOptions) {
  const canPublish = (p: IssueProposal) => creationPermitted(p, planned?.createFilesAllowed);
  async function deliver(p: IssueProposal, flow: Flow | undefined, actor: string, resumeClaims: boolean) {
    const quality = p.quality;
    if (!quality || !validated(p, flow) || !canPublish(p)) return 409;
    const basePlanPath = flow?.project?.plan.status === "read" ? flow.project.plan.path : undefined;
    let publication = p;
    try {
      let items = p.items;
      const handoffs = new Map<number, NonNullable<DeliverySpec["sourceFrom"]>>();
      const creation = new Map<number, readonly string[]>();
      if (p.drafts) {
        const connection = planned?.connection(actor);
        if (!connection || !planned) throw Error("当前成员未连接可用于建单的 GitHub 账号。");
        const issued = await planned.publish(publicationBatch(p, p.drafts), connection, signal);
        const numberFor = (id: string) => {
          const issue = issued.get(id);
          if (!issue) throw Error("已审核的工单缺少创建回执。");
          return issue.number;
        };
        items = p.drafts.map(draft => {
          const issue = issued.get(draft.id);
          if (!issue) throw Error("已审核的工单缺少创建回执。");
          const sourceFrom = sourceProducers(p, draft).map(({ path, parent }) => ({ path, issue: numberFor(parent) }));
          if (sourceFrom.length) handoffs.set(issue.number, sourceFrom);
          if (draft.createFiles?.length) creation.set(issue.number, [...draft.createFiles]);
          return { number: issue.number, title: issue.title, reason: "", revision: issueRevision(issue),
            files: [...draft.paths], instructions: draftInstructions(draft), dependsOn: draft.dependsOn.map(numberFor),
            criteria: [...draft.criteria], validation: [...draft.validation], issueText: issue.body,
            ...(draft.sources ? { sourcePaths: [...draft.sources] } : {}) };
        });
        publication = { ...p, published: items.map(item => item.number) };
        if (!save(publication, actor)) throw Error("无法保存本轮创建的 Issue。");
      }
      const specs = new Map(items.map(({ number, instructions, files, dependsOn, revision, validation, sourcePaths }): [number, DeliverySpec & { issueRevision: string }] => {
        const sourceFrom = handoffs.get(number);
        const createFiles = creation.get(number);
        return [number, { instructions: [instructions, ...verificationText(validation)].join("\n"),
          files, dependsOn, baseRevision: p.base, ...(basePlanPath ? { basePlanPath } : {}),
          ...(sourceFrom ? { sourceFrom } : {}),
          ...(createFiles ? { createFiles } : {}),
          ...(sourcePaths?.length ? { sourcePaths } : {}), issueRevision: revision }];
      }));
      signal.throwIfAborted();
      await github.claimApproved(p.id, actor, specs, { flowId: p.flowId, planId: p.planId, version: p.version,
        quality: { policy: quality.policy, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest } }, resumeClaims);
      if (save({ ...publication, status: "submitted", error: "" }, actor)) return 200;
      holdPublication(publication, actor);
      return 503;
    } catch {
      holdPublication(publication, actor);
      return 409;
    }
  }

  async function finishPublication(p: IssueProposal, flow: Flow | undefined, actor: string, resumeClaims: boolean) {
    const task = deliver(p, flow, actor, resumeClaims);
    active.add(task);
    try { return await task; }
    finally { active.delete(task); }
  }

  return {
    publicationNeedsCheck(id: string, actor: string) {
      const p = proposals.get(id);
      return p?.actor === actor && approvedAndUncertain(p);
    },
    async resumePublication(flow: Flow, actor: string) {
      if (flow.requestedBy !== actor) return 409;
      const p = [...proposals.values()].reverse().find(item => item.flowId === flow.id && item.actor === actor && valid(item, flow));
      if (!p || !approvedAndUncertain(p) || !validated(p, flow) || !canPublish(p) || !github.permits(actor)) return 409;
      const resumed = { ...p, status: "authorizing" as const, error: "" };
      if (!save(resumed, actor)) return 503;
      return finishPublication(resumed, flow, actor, true);
    },
    automaticRepairAuthorized(claim: Claim, flow: Flow | undefined): boolean {
      const p = boundProposal(claim, flow);
      const spec = claim.delivery;
      if (!p || !flow || !spec || p.status !== "submitted" || p.repairAuthorization !== repairAuthorization(p)
        || !hasIndependentIssue(p) || flow.requestedBy !== p.actor || !github.permits(p.actor)
        || spec.baseRevision !== p.base || flow.project?.repository?.revision !== p.base
        || spec.basePlanPath !== (flow.project.plan.status === "read" ? flow.project.plan.path : undefined)
        || spec.dependsOn.length || spec.sourceFrom?.length || spec.createFiles?.length) return false;
      const selected = p.items.find(item => item.number === claim.number && item.revision === claim.approval?.issueRevision);
      const draft = p.drafts?.[p.published?.indexOf(claim.number) ?? -1];
      const ticket = p.drafts ? draft : selected;
      if (!ticket || ticket.dependsOn.length) return false;
      const files = draft?.paths ?? selected?.files;
      const sources = draft?.sources ?? selected?.sourcePaths ?? [];
      const instructions = draft ? draftInstructions(draft) : ticket.instructions;
      return isDeepStrictEqual(spec.files, files) && isDeepStrictEqual(spec.sourcePaths ?? [], sources)
        && spec.instructions === [instructions, ...verificationText(ticket.validation)].join("\n");
    },
    async answer(id: string, actor: string, input: unknown, flows: Flow[]) {
      const p = proposals.get(id);
      if (!p || p.actor !== actor) return 404;
      const flow = flows.find(flow => flow.id === p.flowId);
      if (p.repairAuthorization !== undefined || !p.quality || p.status !== "pending" || !validated(p, flow)) return 409;
      if (!input || typeof input !== "object" || !Object.hasOwn(input, "authorization")
        || Object.keys(input).some(key => key !== "authorization" && key !== "allowSameScopeRepair")) return 422;
      const { authorization: value, allowSameScopeRepair } = input as { authorization: unknown; allowSameScopeRepair?: unknown };
      if ((value !== (p.drafts ? approveCreation : approve) && value !== decline)
        || (Object.hasOwn(input, "allowSameScopeRepair") && typeof allowSameScopeRepair !== "boolean")) return 422;
      if (value === decline) return save({ ...p, status: "declined" }, actor) ? 200 : 503;
      if (!canPublish(p) || !github.permits(actor)) return 409;
      const optIn = Object.hasOwn(input, "allowSameScopeRepair") && allowSameScopeRepair === true;
      if (optIn && (github.deviceRepair !== true || !hasIndependentIssue(p)
        || flow?.requestedBy !== actor || flow.project?.repository?.revision !== p.base)) return 409;
      const authorized = { ...p, status: "authorizing" as const, approvedAt: Date.now() };
      const approval = optIn ? { ...authorized, repairAuthorization: repairAuthorization(authorized) } : authorized;
      if (!save(approval, actor)) return 503;
      return finishPublication(approval, flow, actor, !!p.drafts);
    },
  };
}
