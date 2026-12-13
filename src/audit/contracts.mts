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
// 校验失败时只返回代码中预定义的字段名，不使用载荷内容构造诊断。
export type CheckpointValidator = (value: unknown, row: CheckpointRow) => string | undefined;
export type Checkpoint<T extends object> = {
  load(validate?: CheckpointValidator): T[];
  save(id: string, item: T, event?: BusinessEvent): boolean;
};
export type RecordBusiness = (event: BusinessEvent) => void;
// 相同种类与对象的审计明细按写入顺序倒排。
export type ReadBusinessDetails = (kind: BusinessEvent["kind"], subject: string, ignoreSubjectCase?: boolean) => Iterable<unknown>;
