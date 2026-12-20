import { isDeepStrictEqual } from "node:util";
import { issueRevision } from "../../connections/issue-tracker.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { validateCreateFiles, type DeliverySpec } from "../../delivery/plan.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import { approveEvidence, bindEvidence, creationProofCurrent, evidenceScope, taskForIssue } from "../../planning/conversation/delivery-loop.mts";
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

// 授权卡和 HTTP 显式绑定共用同一组原始结论，序号只在本批次内显示。
function evidenceChoices(flow: Flow) {
  return flow.outputs.flatMap(output => output.artifacts.flatMap(report => {
    const evaluation = report.researchEvaluation;
    if (report.kind !== "research" || !evaluation) return [];
    const rows = evaluation.conclusions.length ? evaluation.conclusions : [undefined];
    return rows.map(row => ({
      reference: { reportId: report.id, reportVersion: report.version,
        reportSha256: evaluation.report.sha256, conclusionId: row?.id ?? null },
      label: row?.locator.quote ?? "本次调研没有可核对的结论",
    }));
  }));
}

export function evidenceQuestions(p: IssueProposal, flow: Flow | undefined) {
  const current = p.taskEvidence?.history.at(-1);
  if (current) return [{ id: "evidenceRevision", title: "核对证据版本",
    prompt: current.tasks.map(t => `${t.task} · ${t.waits[0]?.reason ?? "可以继续"}`).join("\n"),
    options: [{ label: String(current.revision), description: "仅授权当前版本中可继续的任务" }], allowCustom: false }];
  const choices = flow && evidenceChoices(flow);
  if (!choices?.length) return [];
  const tasks = evidenceScope(p).map(item => item.task);
  return [{ id: "taskReferences", title: "各任务直接依赖哪些调研结论？", allowCustom: true,
    prompt: [`按任务 ${tasks.join("、")} 的顺序填写结论序号。用 / 分隔任务，用逗号分隔同一任务的多个序号，无直接依赖填 0。间接依赖自动计算。`,
      ...choices.map((item, i) => `${i + 1}. ${item.label}`)].join("\n"),
    options: [{ label: "均无直接依赖", description: "独立于本报告的结论" },
      { label: "均依赖全部结论", description: "任何一条未通过就等待补证" }] }];
}

function bindAnswers(p: IssueProposal, flow: Flow, answer: unknown) {
  if (typeof answer !== "string") return;
  const choices = evidenceChoices(flow);
  if (!choices.length) return;
  const scope = evidenceScope(p);
  const rows = answer === "均无直接依赖" ? scope.map(() => "0")
    : answer === "均依赖全部结论" ? scope.map(() => choices.map((_, i) => i + 1).join(","))
    : answer.trim().split(/\r?\n|\//);
  if (rows.length !== scope.length) return;
  const bindings = scope.map(({ task, dependsOn }, i) => {
    const row = rows[i]?.trim();
    return { task, dependsOn, conclusions: row === "0" ? [] : row?.split(/[,，]/).map(index =>
      /^[1-9]\d*$/.test(index.trim()) ? choices[Number(index) - 1]?.reference : undefined) };
  });
  return bindEvidence(p, flow, bindings);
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
  const latest = (p: IssueProposal) => proposals.get(p.id) ?? p;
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
        publication = { ...latest(p), published: items.map(item => item.number) };
        if (!save(publication, actor)) throw Error("无法保存本轮创建的 Issue。");
      }
      const now = latest(publication);
      const allowed = items.filter(item => {
        if (!now.taskEvidence) return true;
        const id = taskForIssue(now, item.number);
        if (now.resumingTask && now.resumingTask !== id) return false;
        const task = now.taskEvidence.history.at(-1)?.tasks.find(t => t.task === id);
        return task?.status === "ready" && task.approved === task.revision;
      });
      const specs = new Map(allowed.map(({ number, instructions, files, dependsOn, revision, validation, sourcePaths }): [number, DeliverySpec & { issueRevision: string }] => {
        const sourceFrom = handoffs.get(number);
        const createFiles = creation.get(number);
        return [number, { instructions: [instructions, ...verificationText(validation)].join("\n"),
          files, dependsOn, baseRevision: p.base, ...(basePlanPath ? { basePlanPath } : {}),
          ...(sourceFrom ? { sourceFrom } : {}),
          ...(createFiles ? { createFiles } : {}),
          ...(sourcePaths?.length ? { sourcePaths } : {}), issueRevision: revision }];
      }));
      signal.throwIfAborted();
      if (specs.size) await github.claimApproved(p.id, actor, specs, { flowId: p.flowId, planId: p.planId, version: p.version,
        quality: { policy: quality.policy, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest } }, resumeClaims);
      const { resumingTask: _resumed, ...finished } = latest(publication);
      if (save({ ...finished, status: "submitted", error: "" }, actor)) return 200;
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

  function repairProposal(claim: Claim, flow: Flow | undefined) {
    const p = boundProposal(claim, flow);
    const spec = claim.delivery;
    if (!p || !flow || !spec || p.status !== "submitted"
      || !hasIndependentIssue(p) || flow.requestedBy !== p.actor || !github.permits(p.actor)
      || spec.baseRevision !== p.base || flow.project?.repository?.revision !== p.base
      || spec.basePlanPath !== (flow.project.plan.status === "read" ? flow.project.plan.path : undefined)
      || spec.dependsOn.length || spec.sourceFrom?.length || spec.createFiles?.length) return;
    const selected = p.items.find(item => item.number === claim.number && item.revision === claim.approval?.issueRevision);
    const draft = p.drafts?.[p.published?.indexOf(claim.number) ?? -1];
    const ticket = p.drafts ? draft : selected;
    if (!ticket || ticket.dependsOn.length) return;
    const files = draft?.paths ?? selected?.files;
    const sources = draft?.sources ?? selected?.sourcePaths ?? [];
    const instructions = draft ? draftInstructions(draft) : ticket.instructions;
    if (isDeepStrictEqual(spec.files, files) && isDeepStrictEqual(spec.sourcePaths ?? [], sources)
      && spec.instructions === [instructions, ...verificationText(ticket.validation)].join("\n")) return p;
  }

  return {
    async resumeEvidence(p: IssueProposal, flow: Flow, actor: string,
      approved: NonNullable<IssueProposal["taskEvidence"]>, task: string) {
      if (!p.taskEvidence || p.status !== "submitted" || !github.permits(actor)
        || !validated(p, flow) || p.actor !== actor || latest(p) !== p) return 409;
      const resumed = { ...p, taskEvidence: approved, resumingTask: task, status: "authorizing" as const };
      if (!save(resumed, actor)) return 503;
      return finishPublication(resumed, flow, actor, true);
    },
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
      const p = repairProposal(claim, flow);
      return !!p && p.repairAuthorization === repairAuthorization(p);
    },
    repairConfirmationBinding(claim: Claim, flow: Flow | undefined) {
      const p = repairProposal(claim, flow);
      // 只允许为有效原单补一次决定。已有但不匹配的审批摘要不能降为待补确认。
      if (p && p.repairAuthorization === undefined) {
        return sha256Hex(JSON.stringify([repairAuthorization(p), p.taskEvidence?.history.at(-1)?.revision]));
      }
    },
    async answer(id: string, actor: string, input: unknown, flows: Flow[]) {
      const p = proposals.get(id);
      if (!p || p.actor !== actor) return 404;
      const flow = flows.find(flow => flow.id === p.flowId);
      if (p.repairAuthorization !== undefined || !p.quality || p.status !== "pending" || !validated(p, flow)) return 409;
      if (!input || typeof input !== "object" || !Object.hasOwn(input, "authorization")
        || Object.keys(input).some(key => key !== "authorization" && key !== "allowSameScopeRepair" && key !== "evidenceRevision" && key !== "taskReferences")) return 422;
      const { authorization: value, allowSameScopeRepair } = input as { authorization: unknown; allowSameScopeRepair?: unknown };
      if ((value !== (p.drafts ? approveCreation : approve) && value !== decline)
        || (Object.hasOwn(input, "allowSameScopeRepair") && typeof allowSameScopeRepair !== "boolean")) return 422;
      if (value === decline) return save({ ...p, status: "declined" }, actor) ? 200 : 503;
      if (!canPublish(p) || !github.permits(actor)) return 409;
      const optIn = Object.hasOwn(input, "allowSameScopeRepair") && allowSameScopeRepair === true;
      if (optIn && (github.deviceRepair !== true || !hasIndependentIssue(p)
        || flow?.requestedBy !== actor || flow.project?.repository?.revision !== p.base)) return 409;
      const { evidenceRevision, taskReferences } = input as { evidenceRevision?: unknown; taskReferences?: unknown };
      const expected = p.taskEvidence?.history.at(-1)?.revision;
      if (evidenceRevision !== expected && (expected === undefined || evidenceRevision !== String(expected))) return 409;
      let bound = p.taskEvidence;
      if (taskReferences !== undefined) {
        if (bound || !flow) return 409;
        try { bound = bindAnswers(p, flow, taskReferences); } catch { return 422; }
        if (!bound) return 422;
      }
      if (!bound && flow?.outputs.some(o => o.artifacts.some(a => a.researchEvaluation))) return 409;
      const evidence = bound && approveEvidence(bound);
      if (bound && !evidence) return 409;
      const authorized = { ...p, ...(evidence ? { taskEvidence: evidence } : {}),
        status: "authorizing" as const, approvedAt: Date.now() };
      const approval = optIn ? { ...authorized, repairAuthorization: repairAuthorization(authorized) } : authorized;
      if (!save(approval, actor)) return 503;
      return finishPublication(approval, flow, actor, !!p.drafts);
    },
  };
}
