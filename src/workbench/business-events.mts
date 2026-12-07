import type { GitHubIssueEvent } from "../delivery/issue/events.mts";
import type { LocalDispatchEvent } from "../execution/local-dispatch/events.mts";
import type { RemoteWorkerEvent } from "../execution/remote/events.mts";
import type { ConversationEvent } from "../planning/conversation/events.mts";
import type { ConversationDeliveryEvent } from "./conversation/events.mts";
import type { WorkbenchEvent } from "./events.mts";

// 工作台装配时确定共享存储接收哪些业务事件。各写入方只依赖自己所需的事件。
export type BusinessEvent = ConversationEvent | LocalDispatchEvent | RemoteWorkerEvent
  | GitHubIssueEvent | ConversationDeliveryEvent | WorkbenchEvent;
