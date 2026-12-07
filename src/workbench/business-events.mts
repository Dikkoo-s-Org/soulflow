import type { GitHubIssueEvent } from "../delivery/github-issue-events.mts";
import type { LocalDispatchEvent } from "../execution/local-dispatch-events.mts";
import type { RemoteWorkerEvent } from "../execution/remote-worker-events.mts";
import type { ConversationEvent } from "../planning/conversation-events.mts";
import type { ConversationDeliveryEvent } from "./conversation-delivery-events.mts";
import type { WorkbenchEvent } from "./workbench-events.mts";

// 工作台装配时确定共享存储接收哪些业务事件。各写入方只依赖自己所需的事件。
export type BusinessEvent = ConversationEvent | LocalDispatchEvent | RemoteWorkerEvent
  | GitHubIssueEvent | ConversationDeliveryEvent | WorkbenchEvent;
