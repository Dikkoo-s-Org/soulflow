type EventMetadata = {
  flowId?: string | undefined;
  attemptId?: string | undefined;
  subject?: string;
};

export type AuditEvent = EventMetadata & { kind: string; details?: unknown };

export type EventOf<Details> = EventMetadata & {
  [Kind in keyof Details & string]-?: { kind: Kind } & (undefined extends Details[Kind]
    ? { details?: Exclude<Details[Kind], undefined> }
    : { details: Details[Kind] });
}[keyof Details & string];

export type CheckpointRow = Readonly<{ area: string; id: string; version: number }>;
export type Checkpoint<T extends object, Event extends AuditEvent = never> = {
  // 校验通过返回 undefined，失败只返回预定义字段名，避免把载荷写进诊断。
  load(validate?: (payload: unknown, row: CheckpointRow) => string | undefined,
    audit?: { kind: string; verify(items: readonly T[], events: Iterable<FlowHistoryRow>): void }): T[];
  save(id: string, item: T, event?: Event): boolean;
};
export type RecordEvents<Event extends AuditEvent> = (event: Event) => void;
export type FlowHistoryRow = {
  id: number;
  version: number;
  at: number;
  kind: string;
  flowId: string | null;
  attemptId: string | null;
  subject: string | null;
  details: unknown;
};
// 完整业务历史按写入顺序返回，包括报告时间窗口之前的事件。
export type ReadFlowHistory = (flowId: string) => FlowHistoryRow[];
// 相同种类与对象的审计明细按写入顺序倒排。
export type ReadBusinessDetails = (kind: string, subject: string, ignoreSubjectCase?: boolean) => Iterable<unknown>;
