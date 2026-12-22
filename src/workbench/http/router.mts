import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { maxQuestionsPerDecision } from "../../decisions/questions.mts";
import { routeActivityPost, routeAuditGet, routeAuditReport } from "./audit.mts";
import { routeDecisionPost } from "./decision.mts";
import { routeDeliveryPost } from "./delivery.mts";
import { routeGitHubPost } from "./github.mts";
import type { WorkbenchHttpOptions } from "./options.mts";
import { routeRemoteGet, routeRemotePost } from "./remote.mts";
import { jsonMetadataBudget } from "./request.mts";
import { routeTicketDraftGet, routeWorkflowPost } from "./workflow.mts";
import { routeTicketIntake } from "./ticket-intake.mts";
import { routeKnowledge } from "./knowledge.mts";
import { matchesGitHubOrigin } from "../../connections/github/tracker.mts";

const files = [
  ["/", "index.html", "text/html"],
  ["/content", "content/index.html", "text/html"],
  ["/content/studio.mjs", "content/studio.mjs", "text/javascript"],
  ["/content/style.css", "content/style.css", "text/css"],
  ["/style.css", "style.css", "text/css"],
  ["/issue/reviews.mjs", "issue/reviews.mjs", "text/javascript"],
  ["/issue/usage.mjs", "issue/usage.mjs", "text/javascript"],
  ["/issue/view.mjs", "issue/view.mjs", "text/javascript", "/github-issues.mjs"],
  ["/app.mjs", "app.mjs", "text/javascript"],
  ["/knowledge/view.mjs", "knowledge/view.mjs", "text/javascript"],
  ["/knowledge/style.css", "knowledge/style.css", "text/css"],
  ["/session.mjs", "session.mjs", "text/javascript"],
  ["/ticket-drafts/view.mjs", "ticket-drafts/view.mjs", "text/javascript"],
  ["/ticket-drafts/release.mjs", "ticket-drafts/release.mjs", "text/javascript"],
  ["/monitor/comparison.mjs", "monitor/comparison.mjs", "text/javascript", "/code-session-comparison.mjs"],
  ["/conversation/composer.mjs", "conversation/composer.mjs", "text/javascript", "/workflow-composer.mjs"],
  ["/decision-view.mjs", "decision-view.mjs", "text/javascript"],
  ["/conversation/view.mjs", "conversation/view.mjs", "text/javascript", "/conversation-view.mjs"],
  ["/conversation/progress.mjs", "conversation/progress.mjs", "text/javascript"],
  ["/archive/view.mjs", "archive/view.mjs", "text/javascript", "/archive.mjs"],
  ["/archive/references.mjs", "archive/references.mjs", "text/javascript", "/archive-references.mjs"],
  ["/archive/markdown.mjs", "archive/markdown.mjs", "text/javascript", "/document-markdown.mjs"],
  ["/dispatch.mjs", "dispatch.mjs", "text/javascript"],
  ["/quality-details.mjs", "quality-details.mjs", "text/javascript"],
  ["/audit.mjs", "audit.mjs", "text/javascript"],
  ["/monitor/view.mjs", "monitor/view.mjs", "text/javascript", "/dispatch-monitor.mjs"],
  ["/monitor/detail.mjs", "monitor/detail.mjs", "text/javascript", "/dispatch-monitor-detail.mjs"],
  ["/monitor/layout.mjs", "monitor/layout.mjs", "text/javascript", "/dispatch-monitor-layout.mjs"],
  ["/monitor/stages.mjs", "monitor/stages.mjs", "text/javascript", "/dispatch-monitor-stages.mjs"],
  ["/account-assignment.mjs", "account-assignment.mjs", "text/javascript"],
  ["/monitor/remote-workers.mjs", "monitor/remote-workers.mjs", "text/javascript", "/remote-workers.mjs"],
  ["/souflow-worker.mjs", "souflow-worker.mjs", "text/javascript"],
  ["/monitor/links.mjs", "monitor/links.mjs", "text/javascript", "/dispatch-links.mjs"],
  ["/monitor/style.css", "monitor/style.css", "text/css", "/dispatch-monitor.css"],
] as const;

export function readWorkbenchAssets() {
  const assets = new Map<string, { content: Buffer; mime: string }>(files.map(([path, name, mime]) => [
    path, { content: readFileSync(new URL(`../public/${name}`, import.meta.url)), mime },
  ]));
  const assetRedirects = new Map<string, string>(files.flatMap(([path, , , previous]) => previous ? [[previous, path]] : []));
  assets.set("/vendor/markdown-it.mjs", {
    content: readFileSync(new URL(import.meta.resolve("markdown-it/browser"))), mime: "text/javascript",
  });
  return { assets, assetRedirects };
}

export function createWorkbenchRequestHandler(options: WorkbenchHttpOptions, githubRepo?: string, requireClaimRepo = false,
  { assets, assetRedirects } = readWorkbenchAssets()) {
  const { address, getAddress, memberFor, audit, inputLimits, snapshot, github, dispatchStatus } = options;
  const { promptMaxLength, answerMaxLength } = inputLimits;
  // JSON 可能将每个 UTF-16 码元转义为六个字节，给包裹字段另留空间。
  const promptBodyBytes = jsonMetadataBudget + 6 * promptMaxLength;
  const answerBodyBytes = jsonMetadataBudget + 6 * answerMaxLength * maxQuestionsPerDecision;
  const workflowRoutes = { ...options, promptBodyBytes, promptMaxLength };
  const decisionRoutes = { ...options, answerBodyBytes, answerMaxLength };
  const { projectCandidates } = options;
  const base = assets.get("/");
  const home = options.content && base ? { ...base, content: Buffer.from(base.content.toString("utf8")
    .replace('<div class="topbar-actions">', '<div class="topbar-actions"><a class="audit-nav content-nav" href="/content">内容运营</a>')) } : base;
  const page = options.knowledge && home ? { ...home, content: Buffer.from(home.content.toString("utf8")
    .replace("<head>", '<head>\n    <link rel="stylesheet" href="/knowledge/style.css">\n    <script type="module" src="/knowledge/view.mjs"></script>')) } : home;
  const candidatePage = projectCandidates && page ? { ...page, content: Buffer.from(page.content.toString("utf8")
    .replace("<head>", `<head>\n    <meta name="souflow-project-candidates-timeout" content="${projectCandidates.timeoutMs}">`)) } : undefined;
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
    const githubActor = member?.login ?? member?.id ?? "personal";
    if (projectCandidates && path === "/api/github/project-candidates"
      && (request.method === "GET" || request.method === "HEAD")) {
      if (!member) return send(401, { error: "请以 souflow 成员身份登录。" });
      response.setHeader("X-Souflow-Member", encodeURIComponent(`${member.id}/${githubActor}`));
      // 弹窗用 HEAD 核对登录身份，避免为身份检查重复读取 GitHub。
      if (request.method === "HEAD") {
        response.writeHead(204);
        response.end();
        return;
      }
      const projects = member.id === "implementer" ? await projectCandidates.read(githubActor) : [];
      return send(200, { projects });
    }
    const state = () => ({
      ...snapshot(member),
      ...(options.codex && options.flows.admissionOpen() ? { workflowAdmission: true } : {}),
      ...(member?.id === "implementer" && projectCandidates?.canRead(githubActor) ? { githubEnabled: true } : {}),
      ...(options.ticketDrafts && member?.id === "implementer" ? { ticketDraftsEnabled: true } : {}),
    });
    const canClaim = member?.id !== "reviewer" && !!github?.permits(githubActor);
    function allowed(role: "implementer" | "reviewer", action: string, subject?: string) {
      if (!member || member.id === role) return true;
      audit.record({ kind: "member.denied", ...(subject ? { subject } : {}), details: { actor: member.login ?? member.id, action } });
      send(403, { error: "当前成员无权执行此操作。" });
      return false;
    }
    const context = { request, path, member, githubActor, state, allowed, send };
    // 工作区可在服务启动后换仓。读、写和入口都核对当前 origin，核对失败时不回显原项目。
    if (options.knowledge && (path === "/" || path === "/api/knowledge" || path.startsWith("/api/knowledge/"))) {
      const match = options.workspace && await matchesGitHubOrigin(options.workspace, options.knowledge.repo).catch(() => false);
      if (!match) {
        if (path !== "/" || !home || request.method !== "GET") return send(404, { error: "项目经验未启用。" });
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(home.content);
        return;
      }
    }
    if (request.method === "GET") {
      if (!options.content && (path === "/content" || path.startsWith("/content/"))) return send(404, { error: "内容运营未启用。" });
      if (await routeKnowledge(context, options.knowledge, github)) return;
      if (await routeTicketIntake(context, options)) return;
      if (routeTicketDraftGet(context, options.ticketDrafts)) return;
      if (routeRemoteGet(context, options.remoteLink)) return;
      if (github && (path === "/api/github/issues" || path.startsWith("/api/github/issues?"))) {
        const params = new URLSearchParams(path.slice("/api/github/issues?".length));
        const repositories = params.getAll("repo");
        params.delete("repo");
        if (params.size) return send(404, { error: "地址不存在。" });
        if (repositories.length > 1 || (repositories.length && !repositories[0]?.trim())) {
          return send(422, { error: "请指定一个 GitHub 仓库。" });
        }
        if (repositories.length && repositories[0]?.trim().toLowerCase() !== githubRepo?.toLowerCase()) {
          return send(403, { error: "当前成员无权访问此仓库。" });
        }
        return send(200, github.snapshot(canClaim, githubActor));
      }
      if (path === "/api/decisions") return send(200, state());
      if (routeAuditGet(context, options)) return;
      if (path === "/api/dispatch-status") {
        const status = dispatchStatus(member);
        if (status) return send(200, status);
      }
      if (routeAuditReport(context, options)) return;
      const asset = path === "/" ? candidatePage ?? page : assets.get(path);
      if (asset) {
        response.writeHead(200, { "Content-Type": `${asset.mime}; charset=utf-8` });
        response.end(asset.content);
        return;
      }
      const movedAsset = assetRedirects.get(path);
      if (movedAsset) {
        // 让浏览器以新地址解析旧入口加载的 ES 模块的相对导入。
        response.writeHead(302, { Location: movedAsset });
        response.end();
        return;
      }
    }
    if (request.method === "POST") {
      // 页面操作仅接受当前本机地址发起的请求。
      if (request.headers.origin !== `http://${address}:${local.port}`) {
        return send(403, { error: "请求来源与工作台地址不一致。" });
      }
      if (path === "/api/content/draft" && options.content) return options.content(context, response);
      if (await routeKnowledge(context, options.knowledge)) return;
      if (await routeRemotePost(context, options)) return;
      if (await routeGitHubPost(context, github, canClaim, githubRepo, requireClaimRepo)) return;
      if (await routeActivityPost(context, audit)) return;
      if (await routeTicketIntake(context, options)) return;
      if (await routeWorkflowPost(context, workflowRoutes)) return;
      if (await routeDeliveryPost(context, options)) return;
      if (await routeDecisionPost(context, decisionRoutes)) return;
    }
    send(404, { error: "地址不存在。" });
  };
}
