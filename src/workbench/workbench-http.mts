import { readFileSync } from "node:fs";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { readActivity, type openActivityStore } from "../audit/activity-store.mts";
import type { inputLimits as readInputLimits } from "../config/workbench.mts";
import { maxQuestionsPerDecision } from "../decisions/questions.mts";
import type { createCodeWorkerPool } from "../execution/code-worker-pool.mts";
import type { createLocalDispatch } from "../execution/local-dispatch.mts";
import type { createRemoteHandoff } from "../execution/remote-handoff.mts";
import { currentDevelopmentPlan, isWorkflowRequestId, maxArtifactTextLength, readPlanRevision,
  type createConversationFlows, type Flow } from "../planning/conversation-flow.mts";
import { maxAcceptanceNote, type AcceptanceAction, type createAcceptance } from "./acceptance.mts";
import type { createCodexInbox } from "./codex-inbox.mts";
import type { createConversationDelivery } from "./conversation-delivery.mts";
import type { createDecisionDemo } from "./demo-state.mts";
import { IssueActionError, type createIssueDispatch } from "./issue-dispatch.mts";
import type { createMembers, Member } from "./members.mts";
import type { createPrePrAmendments } from "./pre-pr-amendment.mts";
import type { createPlanRevision } from "./plan-revision.mts";
import { readRemoteFiles, type createRemoteWorkerIngress } from "./remote-worker-ingress.mts";

const jsonMetadataBudget = 16_384;
const files = [
  ["/", "index.html", "text/html"],
  ["/style.css", "style.css", "text/css"],
  ["/github-issues.mjs", "github-issues.mjs", "text/javascript"],
  ["/app.mjs", "app.mjs", "text/javascript"],
  ["/archive.mjs", "archive.mjs", "text/javascript"],
  ["/archive-references.mjs", "archive-references.mjs", "text/javascript"],
  ["/document-markdown.mjs", "document-markdown.mjs", "text/javascript"],
  ["/dispatch.mjs", "dispatch.mjs", "text/javascript"],
  ["/quality-details.mjs", "quality-details.mjs", "text/javascript"],
  ["/audit.mjs", "audit.mjs", "text/javascript"],
  ["/dispatch-monitor.mjs", "dispatch-monitor.mjs", "text/javascript"],
  ["/account-assignment.mjs", "account-assignment.mjs", "text/javascript"],
  ["/remote-workers.mjs", "remote-workers.mjs", "text/javascript"],
  ["/souflow-worker.mjs", "souflow-worker.mjs", "text/javascript"],
  ["/dispatch-links.mjs", "dispatch-links.mjs", "text/javascript"],
  ["/dispatch-monitor.css", "dispatch-monitor.css", "text/css"],
] as const;

async function readJson(request: IncomingMessage, maxBytes = jsonMetadataBudget): Promise<{ value: unknown } | { status: number; error: string }> {
  if (request.headers["content-type"] !== "application/json") return { status: 415, error: "请提交 JSON。" };
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
    }
    if (size > maxBytes) return { status: 413, error: "内容太长。" };
    return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { status: 400, error: "无法读取请求内容。" };
  }
}

type WorkbenchHttpOptions = {
  address: string;
  getAddress: () => ReturnType<Server["address"]>;
  memberFor: ReturnType<typeof createMembers> | undefined;
  workspace: string | undefined;
  audit: ReturnType<typeof openActivityStore>;
  codexLimit: number;
  inputLimits: ReturnType<typeof readInputLimits>;
  demo: ReturnType<typeof createDecisionDemo>;
  codex: ReturnType<typeof createCodexInbox> | undefined;
  inbox: ReturnType<typeof createDecisionDemo> | ReturnType<typeof createCodexInbox>;
  flows: ReturnType<typeof createConversationFlows>;
  dispatch: ReturnType<typeof createLocalDispatch> | undefined;
  acceptance: ReturnType<typeof createAcceptance> | undefined;
  github: ReturnType<typeof createIssueDispatch> | undefined;
  issuePlanning: ReturnType<typeof createConversationDelivery> | undefined;
  issueAmendments: ReturnType<typeof createPrePrAmendments> | undefined;
  remoteLink: {
    code: ReturnType<typeof createCodeWorkerPool> | undefined;
    handoff: ReturnType<typeof createRemoteHandoff>;
    ingress: Pick<ReturnType<typeof createRemoteWorkerIngress>, "endpoint">;
    cert: string;
    timing: { pollMs: number; requestTimeoutMs: number };
  } | undefined;
  snapshot: (member?: Member) => object;
  dispatchStatus: (member?: Member) => object | undefined;
  replanFeedback: (flow: Flow, actor: string, member?: Member) => Parameters<ReturnType<typeof createConversationFlows>["replan"]>[1] | undefined;
  planRevision: ReturnType<typeof createPlanRevision>;
};

export function createWorkbenchRequestHandler({ address, getAddress, memberFor, workspace, audit, codexLimit, inputLimits,
  demo, codex, inbox, flows, dispatch, acceptance, github, issuePlanning, issueAmendments,
  remoteLink, snapshot, dispatchStatus, replanFeedback, planRevision }: WorkbenchHttpOptions) {
  const { promptMaxLength, answerMaxLength } = inputLimits;
  // JSON 可能将每个 UTF-16 码元转义为六个字节，给包裹字段另留空间。
  const promptBodyBytes = jsonMetadataBudget + 6 * promptMaxLength;
  const answerBodyBytes = jsonMetadataBudget + 6 * answerMaxLength * maxQuestionsPerDecision;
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

    function send(status: number, body: object) {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(body));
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
    if (request.method === "GET") {
      if (path === "/api/remote/personal-devices" && remoteLink) {
        if (!member) return send(403, { error: "请以工作台成员身份登录。" });
        const code = remoteLink.code;
        const workers = new Map(code?.snapshot().devices.map(worker => [worker.id, worker]));
        const devices = remoteLink.handoff.snapshot().devices
          .filter(device => remoteLink.handoff.ownsDevice(device.id, githubActor))
          .map(({ id, name }) => {
            const worker = workers.get(id);
            const online = worker?.online === true;
            const slots = worker?.slots ?? 0;
            return { id, name, owner: githubActor, permitted: code?.permits(id) === true,
              online, ready: online && worker?.ready === true, slots,
              availableSlots: online ? Math.max(0, slots - (worker?.count ?? 0)) : 0 };
          });
        const identity = githubActor === member.label ? member.label : `${member.label}（${githubActor}）`;
        return send(200, { identity, devices });
      }
      if (path === "/api/github/issues" && github) return send(200, github.snapshot(canClaim, githubActor));
      if (path === "/api/decisions") return send(200, state());
      const historyId = /^\/api\/workflows\/([^/]+)\/history$/.exec(path)?.[1];
      if (historyId !== undefined) {
        if (!member) return send(401, { error: "请以 souflow 成员身份登录。" });
        if (request.headers["sec-fetch-site"] === "cross-site") return send(403, { error: "请在本机工作台查看活动记录。" });
        if (!isWorkflowRequestId(historyId) || !flows.list().some(flow => flow.id === historyId)) {
          return send(404, { error: "需求对话不存在。" });
        }
        try {
          return send(200, { flowId: historyId, events: audit.readFlowHistory(historyId) });
        } catch {
          return send(503, { error: "暂时无法读取需求历史。" });
        }
      }
      if (path === "/api/dispatch-status") {
        const status = dispatchStatus(member);
        if (status) return send(200, status);
      }
      if (path === "/api/audit" || path.startsWith("/api/audit?")) {
        if (request.headers["sec-fetch-site"] === "cross-site") return send(403, { error: "请在本机工作台查看活动记录。" });
        const range = new URLSearchParams(path.split("?")[1]).get("days") ?? "7";
        if (!["1", "7", "30"].includes(range)) return send(422, { error: "请选择 1、7 或 30 天。" });
        try {
          return send(200, audit.report(Number(range)));
        } catch {
          return send(503, { error: "暂时无法读取活动记录。" });
        }
      }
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
      const pairing = /^\/api\/remote\/personal-devices\/(pair|confirm)$/.exec(path)?.[1];
      const revokeOwned = /^\/api\/remote\/personal-devices\/([a-f0-9-]{36})\/revoke$/.exec(path)?.[1];
      if (remoteLink && (pairing || revokeOwned)) {
        if (!member) return send(403, { error: "请以工作台成员身份登录。" });
        if (revokeOwned) {
          if (!remoteLink.handoff.ownsDevice(revokeOwned, githubActor)) return send(404, { error: "找不到可撤销的设备。" });
          const status = remoteLink.handoff.revoke(revokeOwned, githubActor);
          if (status === 200) remoteLink.code?.disconnect(revokeOwned);
          return send(status, status === 200 ? { revoked: true } : { error: "无法撤销设备接入。" });
        }
        const endpoint = remoteLink.ingress.endpoint();
        if (!endpoint) return send(503, { error: "设备 HTTPS 接口尚未启动。" });
        const body = await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        const input = body.value as { name?: unknown; code?: unknown } | null;
        if (pairing === "pair") {
          const result = remoteLink.handoff.startPairing(input?.name, githubActor);
          return send(result.status, result.status === 201 ? { code: result.code, expiresAt: result.expiresAt }
            : { error: result.status === 422 ? "请填写有效的设备名称。" : "暂时无法发起配对。" });
        }
        const result = remoteLink.handoff.confirmPairing(input?.code, githubActor);
        return send(result.status, result.status === 201 ? { ...result.bundle, endpoint, certificate: remoteLink.cert }
          : { error: result.status === 409 ? "配对码无效或已过期，或设备名称、数量与现有登记冲突。" : "暂时无法保存绑定。" });
      }
      const revokeDevice = /^\/api\/remote\/devices\/([a-f0-9-]{36})\/revoke$/.exec(path)?.[1];
      if (remoteLink && (path === "/api/remote/devices" || path === "/api/remote/jobs" || revokeDevice)) {
        if (!allowed("implementer", "remote.handoff")) return;
        const actor = member?.login ?? member?.id ?? "personal";
        if (revokeDevice) {
          const status = remoteLink.handoff.revoke(revokeDevice, actor);
          if (status === 200) remoteLink.code?.disconnect(revokeDevice);
          return send(status, status === 200 ? { revoked: true } : { error: "无法撤销设备接入。" });
        }
        const body = await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        if (path === "/api/remote/devices") {
          const endpoint = remoteLink.ingress.endpoint();
          if (!endpoint) return send(503, { error: "局域网设备接口尚未启动。" });
          const result = remoteLink.handoff.addDevice((body.value as { name?: unknown } | null)?.name, actor);
          if (result.status !== 201) return send(result.status, { error: "设备名称无效、已存在或暂时无法保存。" });
          return send(201, { ...result.bundle, endpoint, certificate: remoteLink.cert, ...remoteLink.timing });
        }
        const selection = body.value as { deviceId?: unknown; paths?: unknown } | null;
        if (typeof selection?.deviceId === "string" && remoteLink.code?.permits(selection.deviceId)) {
          return send(422, { error: "此设备接收调度器派发的代码工单。" });
        }
        try {
          if (workspace === undefined) return send(503, { error: "局域网设备接口尚未启动。" });
          const { revision, files } = await readRemoteFiles(workspace, selection?.paths);
          const result = remoteLink.handoff.enqueue(selection?.deviceId, revision, files, actor);
          return send(result.status, result.status === 201 ? { id: result.id } : { error: "请检查设备与当前未完成工单。" });
        } catch {
          return send(422, { error: "请选择已提交到 docs/ 的普通 Markdown 文件。" });
        }
      }
      if (github && (path === "/api/github/issues/refresh" || path === "/api/github/issues/claim")) {
        const claim = path.endsWith("/claim");
        if (claim && !allowed("implementer", "github.claim")) return;
        const body = await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        const id = (body.value as { requestId?: unknown } | null)?.requestId;
        if (claim && (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) {
          return send(422, { error: "认领请求缺少有效标识。" });
        }
        try {
          if (claim && typeof id === "string") await github.claim(id, githubActor);
          else await github.refresh();
          return send(200, github.snapshot(canClaim));
        } catch (error) {
          return error instanceof IssueActionError ? send(error.status, { error: error.message })
            : send(503, { error: "无法读取 GitHub。请核对仓库、网络与本机 gh 登录权限。" });
        }
      }
      if (path === "/api/activity") {
        const body = await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        const event = readActivity(body.value);
        if (!event) return send(422, { error: "无法识别操作。" });
        return audit.recordActivity(event) ? send(200, { recorded: true }) : send(503, { error: "暂时无法记录操作。" });
      }
      if (path === "/api/workflows" || (codex && path === "/api/sessions")) {
        if (!allowed("implementer", "request.start")) return;
        const body = await readJson(request, promptBodyBytes);
        if ("status" in body) return send(body.status, { error: body.error });
        const input = body.value as { prompt?: unknown; requestId?: unknown } | null;
        const prompt = input?.prompt;
        if (typeof prompt !== "string" || !prompt.trim() || prompt.length > promptMaxLength) {
          return send(422, { error: `请填写不超过 ${promptMaxLength} 字的需求。` });
        }
        if (path === "/api/workflows") {
          if (input && Object.hasOwn(input, "requestId")) {
            if (!isWorkflowRequestId(input.requestId)) return send(422, { error: "请提交有效的请求标识。" });
            if (!member) return send(403, { error: "请以工作台成员身份登录。" });
            const result = flows.admit(prompt, githubActor, input.requestId);
            if (result.status === 202) return send(202, result.receipt);
            return send(result.status, {
              error: result.status === 409 ? "该请求标识已用于不同的需求内容。" : "暂时无法保存需求。",
            });
          }
          const flow = !codex || codex.canBegin() ? flows.begin(prompt.trim(), codex ? githubActor : undefined) : undefined;
          if (flow === null) return send(503, { error: "暂时无法保存需求。" });
          return flow ? send(200, { ...state(), flowId: flow.id }) : send(409, {
            ...state(), error: "进行中的需求已达上限，请先处理待决策事项。",
          });
        }
        const status = codex?.begin(prompt.trim()) ?? 404;
        return send(status, status === 200 ? state() : {
          ...state(),
          error: status === 409 ? `已有 ${codexLimit} 条会话进行中。` : "无法启动 Codex 会话。",
        });
      }
      if (!codex && path === "/api/demo/reset") {
        audit.record({ kind: "demo.reset", details: { flowIds: flows.list().filter(flow => flow.status === "running").map(flow => flow.id) } });
        demo.reset();
        flows.reset();
        return send(200, state());
      }
      const resumeFlow = /^\/api\/workflows\/([a-f0-9-]+)\/resume$/.exec(path)?.[1];
      if (resumeFlow && codex) {
        if (!allowed("implementer", "flow.resume", resumeFlow)) return;
        const flow = flows.list().find(item => item.id === resumeFlow);
        if (!flow) return send(404, { error: "需求对话不存在。" });
        const ownsReplan = !flow.replan || flow.requestedBy === githubActor;
        const status = ownsReplan && codex.canBegin() ? flows.resume(flow, githubActor) : 409;
        return status === 200 ? send(200, { ...state(), flowId: flow.id }) : send(status, {
          ...state(), error: status === 503 ? "暂时无法保存规划状态。" : "需求当前不可恢复，或进行中的会话已达上限。",
        });
      }
      const replanFlow = /^\/api\/workflows\/([a-f0-9-]+)\/replan$/.exec(path)?.[1];
      if (replanFlow && codex) {
        if (!allowed("implementer", "flow.replan", replanFlow)) return;
        const flow = flows.list().find(item => item.id === replanFlow);
        const feedback = flow && replanFeedback(flow, githubActor, member);
        const status = flow && feedback && codex.canBegin() ? flows.replan(flow, feedback, githubActor) : flow ? 409 : 404;
        return status === 200 ? send(200, { ...state(), flowId: replanFlow }) : send(status, {
          ...state(), error: status === 503 ? "暂时无法保存重规划状态。" : "当前对话无法重新规划，请核对批次和授权状态。",
        });
      }
      const retrySelection = /^\/api\/workflows\/([a-f0-9-]+)\/github-selection\/retry$/.exec(path)?.[1];
      const amendmentFlow = /^\/api\/workflows\/([a-f0-9-]+)\/github-amendments$/.exec(path)?.[1];
      if (amendmentFlow && issueAmendments) {
        if (!allowed("implementer", "github.amendment.prepare", amendmentFlow)) return;
        const flow = flows.list().find(item => item.id === amendmentFlow && item.requestedBy === githubActor);
        if (!flow) return send(404, { error: "需求对话不存在。" });
        const body = await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        const status = issueAmendments.submit(flow.id, githubActor, body.value);
        return send(status, status === 200 ? state() : { error: status === 422 ? "请固定原批次、失败尝试、两个源码版本、测试范围和验证步骤。"
          : status === 503 ? "暂时无法保存修订。" : "原工单或修订版本已变化，请核对原对话。" });
      }
      if (retrySelection && issuePlanning) {
        if (!allowed("implementer", "github.selection.retry", retrySelection)) return;
        const flow = flows.list().find(item => item.id === retrySelection && item.requestedBy === githubActor);
        if (!flow) return send(404, { error: "需求对话不存在。" });
        return flows.retryIssueSelection(flow) ? send(200, state()) : send(409, { error: "当前选单无法重试。" });
      }
      const retryPublication = /^\/api\/workflows\/([a-f0-9-]+)\/github-publication\/resume$/.exec(path)?.[1];
      if (retryPublication && issuePlanning) {
        if (!allowed("implementer", "github.publication.resume", retryPublication)) return;
        const flow = flows.list().find(item => item.id === retryPublication && item.requestedBy === githubActor);
        if (!flow) return send(404, { error: "需求对话不存在。" });
        const status = await issuePlanning.resumePublication(flow, githubActor);
        return status === 200 ? send(200, state()) : send(status, { ...state(), error: "GitHub 建单或认领回执仍待核对。" });
      }
      const revisionRoute = /^\/api\/workflows\/([a-f0-9-]+)\/(plan|prd)\/revise$/.exec(path);
      const revisionFlow = revisionRoute?.[1];
      if (revisionFlow) {
        const isPrd = revisionRoute?.[2] === "prd";
        const label = isPrd ? "PRD" : "开发计划";
        const target = planRevision(revisionFlow, isPrd ? "prd" : "development-plan", githubActor, member);
        if ("status" in target) return send(target.status, { error: target.error });
        const body = await readJson(request, jsonMetadataBudget + 6 * maxArtifactTextLength);
        if ("status" in body) return send(body.status, { error: body.error });
        const revision = readPlanRevision(body.value);
        if (!revision) return send(422, { error: `请填写有效版本和 1 到 ${maxArtifactTextLength} 字的${label}内容。` });
        const status = target.save(revision);
        return status === 200 ? send(200, state()) : send(status, {
          ...state(),
          error: status === 409 ? "文档或引用的 PRD 版本已变更，或当前批次仍在执行、待验收或已通过。"
            : status === 503 ? `暂时无法保存${label}。` : `${label}内容没有变化。`,
        });
      }
      const dispatchAction = /^\/api\/workflows\/([a-f0-9-]+)\/local-dispatch\/(prepare|start)$/.exec(path);
      if (dispatchAction && dispatch) {
        if (!allowed("implementer", "dispatch.change", dispatchAction[1])) return;
        const flow = flows.list().find(item => item.id === dispatchAction[1]);
        if (!flow) return send(404, { error: "需求对话不存在。" });
        const body = dispatchAction[2] === "prepare" && request.headers["content-type"] === undefined
          ? { value: undefined } : await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        if (acceptance?.decision(flow, dispatch.list())) return send(409, { error: "当前计划已有验收记录。退回后请修订计划再派发。" });
        if (dispatchAction[2] === "prepare") {
          const kind = (body.value as { kind?: unknown } | null)?.kind ?? "report";
          if (kind !== "report" && kind !== "code") return send(422, { error: "请选择已支持的工单类型。" });
          const status = dispatch.prepare(flow, kind);
          return status === 200 ? send(200, state()) : send(status, {
            error: status === 503 ? "暂时无法保存工单。" : "请等待其他本地任务结束，再准备已完成计划的工单。",
          });
        }
        const id = (body.value as { id?: unknown } | null)?.id;
        const status = dispatch.start(flow, id);
        return status === 200 ? send(200, state()) : send(status, {
          error: status === 503 ? "暂时无法保存工单。" : "工单尚未就绪，或确认的计划已失效。",
        });
      }
      const repairAcceptance = /^\/api\/github\/issues\/([1-9]\d*)\/accept-repairs$/.exec(path)?.[1];
      if (repairAcceptance && github && member) {
        if (!allowed("reviewer", "github.repair.accept", repairAcceptance)) return;
        const body = await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        const result = await github.acceptRepairs(Number(repairAcceptance), githubActor, body.value);
        return result === 200 ? send(200, state()) : send(result, {
          error: result === 503 ? "暂时无法核对或保存交付验收。" : "PR、复核或已合并提交发生变化，请刷新后核对。",
        });
      }
      const delivery = /^\/api\/acceptance\/([a-f0-9-]+)\/(submit|return|accept)$/.exec(path);
      if (delivery && member && acceptance && dispatch) {
        const action = delivery[2] as AcceptanceAction;
        if (!allowed(action === "submit" ? "implementer" : "reviewer", `acceptance.${action}`, delivery[1])) return;
        const run = dispatch.list().find(item => item.id === delivery[1]);
        const flow = run && flows.list().find(item => item.id === run.flowId);
        if (!run || !flow) return send(404, { error: "工单批次不存在。" });
        const body = await readJson(request);
        if ("status" in body) return send(body.status, { error: body.error });
        const status = await acceptance.decide(action, run, member, body.value, () => {
          const plan = currentDevelopmentPlan(flow);
          return plan?.id === run.plan.id && plan.version === run.plan.version && !dispatch.isRunning(flow.id)
            && (action !== "submit" || !acceptance.decision(flow, dispatch.list()));
        });
        return status === 200 ? send(200, state()) : send(status, {
          error: status === 422 ? `请填写有效的交付说明或验收备注（最多 ${maxAcceptanceNote} 字）。`
            : status === 503 ? "暂时无法写入验收记录。" : "批次状态、计划版本或交付文件已变化，请核对后再试。",
        });
      }
      const action = /^\/api\/decisions\/([a-f0-9-]+)\/(answer|disconnect)$/.exec(path);
      if (action?.[1]) {
        let status: ReturnType<typeof inbox.submit>;
        if (action[2] === "disconnect") {
          if (codex) return send(404, { error: "该操作用于本地演示。" });
          status = demo.disconnect(action[1]);
        } else {
          if (issueAmendments?.has(action[1])) {
            if (!allowed("implementer", "github.amendment.authorize", action[1])) return;
            const body = await readJson(request, answerBodyBytes);
            if ("status" in body) return send(body.status, { error: body.error });
            const result = await issueAmendments.answer(action[1], githubActor, body.value);
            return send(result, result === 200 ? state() : { ...state(), error: result === 422 ? "请选择有效授权选项。"
              : result === 503 ? "暂时无法保存修订授权。" : "修订与原工单、最新失败尝试或当前主干不符。" });
          }
          if (github?.hasRepair(action[1])) {
            if (!allowed("implementer", "github.repair.authorize", action[1])) return;
            const body = await readJson(request, answerBodyBytes);
            if ("status" in body) return send(body.status, { error: body.error });
            const result = github.answerRepair(action[1], githubActor, body.value);
            return send(result, result === 200 ? state() : { ...state(),
              error: result === 422 ? "请选择有效授权选项。" : result === 503 ? "暂时无法保存授权。"
                : "修复授权已处理，或原工单、PR 或复核版本已变化。" });
          }
          if (issuePlanning?.has(action[1])) {
            if (!allowed("implementer", "github.authorize", action[1])) return;
            const body = await readJson(request, answerBodyBytes);
            if ("status" in body) return send(body.status, { error: body.error });
            const result = await issuePlanning.answer(action[1], githubActor, body.value, flows.list());
            return send(result, result === 200 ? state() : { ...state(),
              error: result === 422 ? "请选择有效授权选项。" : result === 503 ? "暂时无法保存授权。"
                : result === 409 && issuePlanning.publicationNeedsCheck(action[1], githubActor) ? "授权已记录，建单或派发回执待核对。"
                  : "授权已失效或工单状态已变化，请核对 GitHub 状态。" });
          }
          const regular = inbox.snapshot().requests.some(card => card.id === action[1]);
          if (!allowed(regular ? "implementer" : "reviewer", regular ? "decision.answer" : "dispatch.review", action[1])) return;
          const body = await readJson(request, answerBodyBytes);
          if ("status" in body) return send(body.status, { error: body.error });
          status = inbox.submit(action[1], body.value);
          if (status === 404 && dispatch) {
            const review = await dispatch.review(action[1], body.value, flows.list(), member?.id);
            if (review !== 404) return send(review, review === 200 ? state() : {
              ...state(),
              error: review === 422 ? "请选择有效的代码产物验收结果。"
                : review === 503 ? "暂时无法写入验收记录。" : "验收事项已处理或补丁版本已失效。",
            });
          }
        }
        const errors: Record<404 | 409 | 422 | 503, string> = {
          503: "暂时无法保存答复，请稍后重试。",
          404: "这条提问已失效或已被移除。",
          409: "这条提问已有答复或已失效。",
          422: `请为每个问题填写有效回答，自定义回答最多 ${answerMaxLength} 字。`,
        };
        return send(status, status === 200 ? state() : {
          ...state(),
          error: errors[status],
        });
      }
    }
    send(404, { error: "地址不存在。" });
  };
}
