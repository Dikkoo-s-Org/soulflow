import type { RecordEvents } from "../audit/contracts.mts";
import type { MemberEvent } from "./events.mts";
import type { createLocalDispatch } from "../local-dispatch/batch.mts";
import { currentDevelopmentPlan, type createConversationFlows, type Flow, type readPlanRevision } from "../planning/conversation/flow.mts";
import type { createAcceptance } from "./acceptance.mts";
import type { createConversationDelivery } from "./conversation/delivery.mts";
import type { Member } from "./members.mts";

type Options = {
  flows: Pick<ReturnType<typeof createConversationFlows>, "list" | "reviseDocument">;
  dispatch: Pick<ReturnType<typeof createLocalDispatch>, "list" | "isRunning"> | undefined;
  acceptance: Pick<ReturnType<typeof createAcceptance>, "decision"> | undefined;
  issuePlanning: Pick<ReturnType<typeof createConversationDelivery>, "locks" | "replanFeedback"> | undefined;
  replanEnabled: boolean;
  record: RecordEvents<MemberEvent>;
};

export function createPlanRevision({ flows, dispatch, acceptance, issuePlanning, replanEnabled, record }: Options) {
  const hasBatchLock = (flowId: string) => issuePlanning?.locks(flowId) || dispatch?.isRunning(flowId);

  function hasAcceptanceLock(flow: Flow, runs = dispatch?.list() ?? []) {
    const decision = acceptance?.decision(flow, runs);
    return decision === "submitted" || decision === "accepted";
  }

  function replanFeedback(flow: Flow, actor: string, member?: Member) {
    if (!replanEnabled || flow.status !== "ready" || member?.id === "reviewer"
      || (flow.requestedBy && flow.requestedBy !== actor) || (!flow.requestedBy && member)
      || hasBatchLock(flow.id)) return;
    const plan = currentDevelopmentPlan(flow);
    if (!plan && !flow.direct?.blocked) return;
    const runs = dispatch?.list() ?? [];
    if (hasAcceptanceLock(flow, runs)) return;
    const remote = issuePlanning?.replanFeedback(flow, actor);
    if (remote) return remote;
    if (!plan) return;
    const run = [...runs].reverse().find(item => item.flowId === flow.id && item.kind === "code"
      && item.plan.id === plan.id && item.plan.version === plan.version);
    if (run?.status === "failed" && run.error && run.quality
      && Object.values(run.quality.checks).some(check => check.status === "block")) {
      return { batchId: run.id, findings: run.error };
    }
  }

  function revise(id: string, kind: "prd" | "development-plan", actor: string, member?: Member) {
    const isPrd = kind === "prd";
    const action = isPrd ? "prd.revise" : "plan.revise";
    if (member && member.id !== "implementer") {
      record({ kind: "member.denied", subject: id, details: { actor, action } });
      return { status: 403, error: "当前成员无权执行此操作。" } as const;
    }
    const flow = flows.list().find(item => item.id === id);
    if (!flow) return { status: 404, error: "需求对话不存在。" } as const;
    if (issuePlanning && flow.requestedBy && flow.requestedBy !== actor) {
      record({ kind: "member.denied", subject: id, details: { actor, action } });
      return { status: 403, error: "请由对话发起者修订 GitHub 交付文档。" } as const;
    }
    return {
      save(revision: NonNullable<ReturnType<typeof readPlanRevision>>) {
        // 读取请求正文期间批次可能进入执行或验收，此处按提交时状态核对。
        if (hasBatchLock(flow.id) || hasAcceptanceLock(flow)) return 409;
        const status = flows.reviseDocument(flow, kind, revision);
        if (status === 200 && member) {
          const version = revision.version + 1;
          record({ kind: "member.revised", flowId: flow.id,
            details: { actor, document: isPrd ? "PRD" : "开发计划", version, ...(isPrd ? {} : { plan: version }) } });
        }
        return status;
      },
    };
  }

  return Object.assign(revise, { replanFeedback });
}
