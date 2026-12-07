import type { IssueDetail, IssueSummary } from "../connections/issue-tracker.mts";
import type { IssueAuthorizationState } from "./issue-authorization-state.mts";
import type { IssueDevelopmentState } from "./issue-development-state.mts";
import type { IssueHandoffState } from "./issue-handoff-state.mts";
import type { IssueRepairState } from "./issue-repair-state.mts";

export type { ApprovedPrePrAmendment, PrePrAmendment } from "./issue-authorization-state.mts";
export type { DeviceWait } from "./issue-development-state.mts";
export type { HandoffRelease } from "./issue-handoff-state.mts";
export type { RepairAcceptance, RepairAcceptanceTarget, RepairContinuation, RepairRound } from "./issue-repair-state.mts";

export type RemoteIssueState = IssueSummary & Pick<IssueDetail, "pulls"> & { syncedAt: number };

export function observeRemoteIssue(item: Omit<IssueDetail, "body">): RemoteIssueState {
  const { number, title, url, state, assignees, pulls } = item;
  return { number, title, url, state, assignees, pulls, syncedAt: Date.now() };
}

// 按职责组合类型，持久化仍使用扁平 v1 记录；可选字段缺失时不补默认值。
export type Claim = RemoteIssueState & IssueAuthorizationState & IssueDevelopmentState & IssueRepairState & IssueHandoffState & {
  phase: keyof typeof issuePhases;
};
export const issuePhases = { claiming: "正在认领", waiting: "等待上游 PR 合并", checkingSources: "正在核对上游源码",
  waitingDevice: "等待可用的授权设备", deviceOffered: "工单已派发，等待设备开工",
  developing: "Codex 正在开发与测试", readyToPublish: "本地检查通过，等待 GitHub 核对",
  publishing: "正在推送并创建 PR", submitted: "已提交 PR", deliveryFailed: "开发或测试失败",
  running: "Codex 正在核验", done: "核验完成", conflict: "认领冲突", uncertain: "待核对", failed: "核验失败" };
