import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { maxQuestionsPerDecision } from "../decisions/questions.mts";
import { routeActivityPost, routeAuditGet, routeAuditReport } from "./workbench-http-audit.mts";
import { routeDecisionPost } from "./workbench-http-decision.mts";
import { routeDeliveryPost } from "./workbench-http-delivery.mts";
import { routeGitHubPost } from "./workbench-http-github.mts";
import type { WorkbenchHttpOptions } from "./workbench-http-options.mts";
import { routeRemoteGet, routeRemotePost } from "./workbench-http-remote.mts";
import { jsonMetadataBudget } from "./workbench-http-request.mts";
import { routeWorkflowPost } from "./workbench-http-workflow.mts";

const files = [
  ["/", "index.html", "text/html"],
  ["/style.css", "style.css", "text/css"],
  ["/github-issues.mjs", "github-issues.mjs", "text/javascript"],
  ["/app.mjs", "app.mjs", "text/javascript"],
  ["/code-session-comparison.mjs", "code-session-comparison.mjs", "text/javascript"],
  ["/workflow-composer.mjs", "workflow-composer.mjs", "text/javascript"],
  ["/decision-view.mjs", "decision-view.mjs", "text/javascript"],
  ["/conversation-view.mjs", "conversation-view.mjs", "text/javascript"],
  ["/archive.mjs", "archive.mjs", "text/javascript"],
  ["/archive-references.mjs", "archive-references.mjs", "text/javascript"],
  ["/document-markdown.mjs", "document-markdown.mjs", "text/javascript"],
  ["/dispatch.mjs", "dispatch.mjs", "text/javascript"],
  ["/quality-details.mjs", "quality-details.mjs", "text/javascript"],
  ["/audit.mjs", "audit.mjs", "text/javascript"],
  ["/dispatch-monitor.mjs", "dispatch-monitor.mjs", "text/javascript"],
  ["/dispatch-monitor-detail.mjs", "dispatch-monitor-detail.mjs", "text/javascript"],
  ["/dispatch-monitor-layout.mjs", "dispatch-monitor-layout.mjs", "text/javascript"],
  ["/dispatch-monitor-stages.mjs", "dispatch-monitor-stages.mjs", "text/javascript"],
  ["/account-assignment.mjs", "account-assignment.mjs", "text/javascript"],
  ["/remote-workers.mjs", "remote-workers.mjs", "text/javascript"],
  ["/souflow-worker.mjs", "souflow-worker.mjs", "text/javascript"],
  ["/dispatch-links.mjs", "dispatch-links.mjs", "text/javascript"],
  ["/dispatch-monitor.css", "dispatch-monitor.css", "text/css"],
] as const;

export function createWorkbenchRequestHandler(options: WorkbenchHttpOptions) {
  const { address, getAddress, memberFor, audit, inputLimits, snapshot, github, dispatchStatus } = options;
  const { promptMaxLength, answerMaxLength } = inputLimits;
  // JSON 可能将每个 UTF-16 码元转义为六个字节，给包裹字段另留空间。
  const promptBodyBytes = jsonMetadataBudget + 6 * promptMaxLength;
  const answerBodyBytes = jsonMetadataBudget + 6 * answerMaxLength * maxQuestionsPerDecision;
  const workflowRoutes = { ...options, promptBodyBytes, promptMaxLength };
  const decisionRoutes = { ...options, answerBodyBytes, answerMaxLength };
  const assets = new Map<string, { content: Buffer; mime: string }>(files.map(([path, name, mime]) => [
    path, { content: readFileSync(new URL(`./public/${name}`, import.meta.url)), mime },
  ]));
  assets.set("/vendor/markdown-it.mjs", {
    content: readFileSync(new URL(import.meta.resolve("markdown-it/browser"))), mime: "text/javascript",
  });
  return async (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "default-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'");

    function send(status: number, body: object): true {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(body));
      return true;
    }

    const local = getAddress();
    const path = request.url ?? "";
    if (!local || typeof local === "string" || request.headers.host !== `${address}:${local.port}`) {
      return send(403, { error: "请从本机演示地址访问。" });
    }
    const member = memberFor?.(request.headers.authorization);
    if (memberFor && !member) {
      if (path === "/" && request.method === "GET") response.setHeader("WWW-Authenticate", 'Basic realm="souflow", charset="UTF-8"');
      return send(401, { error: "请以 souflow 成员身份登录。" });
    }
    const state = () => snapshot(member);
    const githubActor = member?.login ?? member?.id ?? "personal";
    const canClaim = member?.id !== "reviewer" && !!github?.permits(githubActor);
    function allowed(role: "implementer" | "reviewer", action: string, subject?: string) {
      if (!member || member.id === role) return true;
      audit.record({ kind: "member.denied", ...(subject ? { subject } : {}), details: { actor: member.login ?? member.id, action } });
      send(403, { error: "当前成员无权执行此操作。" });
      return false;
    }
    const context = { request, path, member, githubActor, state, allowed, send };
    if (request.method === "GET") {
      if (routeRemoteGet(context, options.remoteLink)) return;
      if (path === "/api/github/issues" && github) return send(200, github.snapshot(canClaim, githubActor));
      if (path === "/api/decisions") return send(200, state());
      if (routeAuditGet(context, options)) return;
      if (path === "/api/dispatch-status") {
        const status = dispatchStatus(member);
        if (status) return send(200, status);
      }
      if (routeAuditReport(context, audit)) return;
      const asset = assets.get(path);
      if (asset) {
        response.writeHead(200, { "Content-Type": `${asset.mime}; charset=utf-8` });
        response.end(asset.content);
        return;
      }
    }
    if (request.method === "POST") {
      // 页面操作仅接受当前本机地址发起的请求。
      if (request.headers.origin !== `http://${address}:${local.port}`) {
        return send(403, { error: "请求来源与工作台地址不一致。" });
      }
      if (await routeRemotePost(context, options)) return;
      if (await routeGitHubPost(context, github, canClaim)) return;
      if (await routeActivityPost(context, audit)) return;
      if (await routeWorkflowPost(context, workflowRoutes)) return;
      if (await routeDeliveryPost(context, options)) return;
      if (await routeDecisionPost(context, decisionRoutes)) return;
    }
    send(404, { error: "地址不存在。" });
  };
}
