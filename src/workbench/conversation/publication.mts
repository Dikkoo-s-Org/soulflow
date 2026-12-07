import { issueRevision } from "../../connections/issue-tracker.mts";
import type { DeliverySpec } from "../../delivery/plan.mts";
import type { Flow } from "../../planning/conversation/flow.mts";
import type { QualityTicket } from "../../planning/tickets/quality.mts";
import { ticketDeliveryLines } from "../../planning/tickets/delivery.mts";
import type { IssueProposal } from "./proposal.mts";
import type { createIssueDispatch } from "../issue/dispatch.mts";
import type { createPlannedIssuePublication, PlannedIssueBatch } from "../issue/publication.mts";

export const approve = "授权执行并开草稿 PR";
export const approveCreation = "授权创建 Issue、执行并开草稿 PR";
export const decline = "暂不执行";

const approvedAndUncertain = (p: IssueProposal) => p.approvedAt !== undefined && p.status === "uncertain";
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
export const draftText = (p: IssueProposal, draft: QualityTicket) => [draftInstructions(draft), "", `允许修改：${draft.paths.join("、")}`,
  ...sourceProducers(p, draft).map(({ path, parent }) => `只读交接：${parent} 合并后重新核对 ${path}`),
  ...verificationText(draft.validation)].join("\n");
export const publicationBatch = (proposal: IssueProposal, drafts: readonly QualityTicket[]): PlannedIssueBatch => ({
  ...proposal, drafts: drafts.map(draft => ({ id: draft.id, title: draft.title, body: draftText(proposal, draft), dependsOn: draft.dependsOn })),
});

export type PlannedPublication = {
  publish: ReturnType<typeof createPlannedIssuePublication>;
  connection: (actor: string) => Parameters<ReturnType<typeof createPlannedIssuePublication>>[1] | undefined;
};

type PublicationOptions = {
  proposals: ReadonlyMap<string, IssueProposal>;
  github: Pick<ReturnType<typeof createIssueDispatch>, "permits" | "claimApproved">;
  planned: PlannedPublication | undefined;
  valid: (p: IssueProposal, flow: Flow | undefined) => boolean;
  validated: (p: IssueProposal, flow: Flow | undefined) => boolean | undefined;
  save: (p: IssueProposal, actor: string) => boolean;
  holdPublication: (p: IssueProposal, actor: string) => void;
  signal: AbortSignal;
  active: Set<Promise<unknown>>;
};

export function createConversationPublication({ proposals, github, planned, valid, validated, save, holdPublication, signal, active }: PublicationOptions) {
  async function deliver(p: IssueProposal, flow: Flow | undefined, actor: string, resumeClaims: boolean) {
    const quality = p.quality;
    if (!quality || !validated(p, flow)) return 409;
    const basePlanPath = flow?.project?.plan.status === "read" ? flow.project.plan.path : undefined;
    let publication = p;
    try {
      let items = p.items;
      const handoffs = new Map<number, NonNullable<DeliverySpec["sourceFrom"]>>();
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
        return [number, { instructions: [instructions, ...verificationText(validation)].join("\n"),
          files, dependsOn, baseRevision: p.base, ...(basePlanPath ? { basePlanPath } : {}),
          ...(sourceFrom ? { sourceFrom } : {}),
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
      if (flow.requestedBy !== actor || !github.permits(actor)) return 409;
      const p = [...proposals.values()].reverse().find(item => item.flowId === flow.id && item.actor === actor && valid(item, flow));
      if (!p || !approvedAndUncertain(p) || !validated(p, flow)) return 409;
      const resumed = { ...p, status: "authorizing" as const, error: "" };
      if (!save(resumed, actor)) return 503;
      return finishPublication(resumed, flow, actor, true);
    },
    async answer(id: string, actor: string, input: unknown, flows: Flow[]) {
      const p = proposals.get(id);
      if (!p || p.actor !== actor) return 404;
      const flow = flows.find(flow => flow.id === p.flowId);
      if (!p.quality || p.status !== "pending" || !validated(p, flow)) return 409;
      const value = (input as { authorization?: unknown } | null)?.authorization;
      if (!input || typeof input !== "object" || Object.keys(input).length !== 1
        || (value !== (p.drafts ? approveCreation : approve) && value !== decline)) return 422;
      if (value === decline) return save({ ...p, status: "declined" }, actor) ? 200 : 503;
      if (!github.permits(actor)) return 409;
      const authorized = { ...p, status: "authorizing" as const, approvedAt: Date.now() };
      if (!save(authorized, actor)) return 503;
      return finishPublication(authorized, flow, actor, !!p.drafts);
    },
  };
}
