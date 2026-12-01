export type BusinessEvent = {
  kind: "request.submitted" | "phase.started" | "phase.completed" | "flow.finished" | "decision.opened"
    | "decision.answered" | "decision.updated" | "demo.reset" | "attempt.started" | "attempt.finished" | "model.started"
    | "dispatch.prepared" | "dispatch.started" | "dispatch.reviewed" | "dispatch.finished" | "dispatch.account-assigned" | "dispatch.quality" | "plan.revised" | "prd.revised"
    | "github.issue" | "github.selection" | "member.denied" | "member.revised" | "acceptance.decided" | "flow.resumed"
    | "remote.device" | "remote.job" | "remote.code";
  flowId?: string | undefined;
  attemptId?: string | undefined;
  subject?: string;
  details?: object;
};
export type CheckpointRow = Readonly<{ area: string; id: string; version: number }>;
export type Checkpoint<T extends object> = {
  // 校验通过返回 undefined，失败只返回预定义字段名，避免把载荷写进诊断。
  load(validate?: (payload: unknown, row: CheckpointRow) => string | undefined): T[];
  save(id: string, item: T, event?: BusinessEvent): boolean;
};
export type RecordBusiness = (event: BusinessEvent) => void;
export type FlowHistoryRow = {
  id: number;
  version: number;
  at: number;
  kind: BusinessEvent["kind"];
  flowId: string | null;
  attemptId: string | null;
  subject: string | null;
  details: unknown;
};
// 完整业务历史按写入顺序返回，包括报告时间窗口之前的事件。
export type ReadFlowHistory = (flowId: string) => FlowHistoryRow[];
// 相同种类与对象的审计明细按写入顺序倒排。
export type ReadBusinessDetails = (kind: BusinessEvent["kind"], subject: string, ignoreSubjectCase?: boolean) => Iterable<unknown>;
