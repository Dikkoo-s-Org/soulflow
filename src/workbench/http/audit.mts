import { readActivity } from "../../audit/browser-activity.mts";
import { isWorkflowRequestId } from "../../planning/conversation/flow.mts";
import { auditReportView } from "../audit-report-view.mts";
import type { WorkbenchHttpOptions } from "./options.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

export function routeAuditGet({ request, path, member, send }: WorkbenchRequest, { audit, flows }: Pick<WorkbenchHttpOptions, "audit" | "flows">) {
  const historyId = /^\/api\/workflows\/([^/]+)\/history$/.exec(path)?.[1];
  if (historyId !== undefined) {
    if (!member) return send(401, { error: "请以 souflow 成员身份登录。" });
    if (request.headers["sec-fetch-site"] === "cross-site") return send(403, { error: "请在本机工作台查看活动记录。" });
    const flow = isWorkflowRequestId(historyId) && flows.list().find(flow => flow.id === historyId);
    if (!flow) {
      return send(404, { error: "需求对话不存在。" });
    }
    try {
      const shared = member.id === "implementer" && flow.requestedBy && flow.requestedBy !== (member.login ?? member.id);
      return send(200, { flowId: historyId, events: shared ? [] : audit.readFlowHistory(historyId) });
    } catch {
      return send(503, { error: "暂时无法读取需求历史。" });
    }
  }
}

export function routeAuditReport({ request, path, send, member, githubActor }: WorkbenchRequest,
  { audit, flows }: Pick<WorkbenchHttpOptions, "audit" | "flows">) {
  if (path === "/api/audit" || path.startsWith("/api/audit?")) {
    if (request.headers["sec-fetch-site"] === "cross-site") return send(403, { error: "请在本机工作台查看活动记录。" });
    const range = new URLSearchParams(path.split("?")[1]).get("days") ?? "7";
    if (!["1", "7", "30"].includes(range)) return send(422, { error: "请选择 1、7 或 30 天。" });
    try {
      const report = auditReportView(audit.report(Number(range)));
      if (member?.id === "implementer") {
        const hidden = new Set(flows.list().filter(flow => flow.requestedBy && flow.requestedBy !== githubActor).map(flow => flow.id));
        report.recent = report.recent.filter(event => !event.flowId || !hidden.has(event.flowId));
      }
      return send(200, report);
    } catch {
      return send(503, { error: "暂时无法读取活动记录。" });
    }
  }
}

export async function routeActivityPost({ request, path, send }: WorkbenchRequest, audit: WorkbenchHttpOptions["audit"]) {
  if (path === "/api/activity") {
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const event = readActivity(body.value);
    if (!event) return send(422, { error: "无法识别操作。" });
    return audit.recordActivity(event) ? send(200, { recorded: true }) : send(503, { error: "暂时无法记录操作。" });
  }
}
