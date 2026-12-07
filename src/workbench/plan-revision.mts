import type { RecordEvents } from "../audit/contracts.mts";
import type { MemberEvent } from "./workbench-events.mts";
import type { createLocalDispatch } from "../execution/local-dispatch.mts";
import type { createConversationFlows, readPlanRevision } from "../planning/conversation-flow.mts";
import type { createAcceptance } from "./acceptance.mts";
import type { createConversationDelivery } from "./conversation-delivery.mts";
import type { Member } from "./members.mts";

type Options = {
  flows: Pick<ReturnType<typeof createConversationFlows>, "list" | "reviseDocument">;
  dispatch: Pick<ReturnType<typeof createLocalDispatch>, "list" | "isRunning"> | undefined;
  acceptance: Pick<ReturnType<typeof createAcceptance>, "decision"> | undefined;
  issuePlanning: Pick<ReturnType<typeof createConversationDelivery>, "locks"> | undefined;
  record: RecordEvents<MemberEvent>;
};

export function createPlanRevision({ flows, dispatch, acceptance, issuePlanning, record }: Options) {
  return (id: string, kind: "prd" | "development-plan", actor: string, member?: Member) => {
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
        const decision = acceptance?.decision(flow, dispatch?.list() ?? []);
        if (issuePlanning?.locks(flow.id) || dispatch?.isRunning(flow.id) || decision === "submitted" || decision === "accepted") return 409;
        const status = flows.reviseDocument(flow, kind, revision);
        if (status === 200 && member) {
          const version = revision.version + 1;
          record({ kind: "member.revised", flowId: flow.id,
            details: { actor, document: isPrd ? "PRD" : "开发计划", version, ...(isPrd ? {} : { plan: version }) } });
        }
        return status;
      },
    };
  };
}
