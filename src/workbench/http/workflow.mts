import { isWorkflowRequestId, maxArtifactTextLength, readPlanRevision } from "../../planning/conversation/flow.mts";
import { requestedIssueTarget } from "../../planning/issue-references.mts";
import type { WorkbenchHttpOptions } from "./options.mts";
import { isRevision, isTicketId } from "../ticket-drafts/service.mts";
import { jsonMetadataBudget, readJson, type WorkbenchRequest } from "./request.mts";

export { createTicketDrafts } from "../ticket-drafts/service.mts";

function allowTicketDrafts({ member, allowed, send }: WorkbenchRequest, action: string) {
  if (member) return allowed("implementer", action);
  send(403, { error: "请以实施成员身份登录。" });
  return false;
}

export function routeTicketDraftGet(context: WorkbenchRequest, drafts: WorkbenchHttpOptions["ticketDrafts"]) {
  const match = /^\/api\/ticket-drafts\/([^/]+)\/([^/]+)$/.exec(context.path);
  if (!match) return;
  if (!allowTicketDrafts(context, "ticket-draft.read")) return true;
  const { send, githubActor } = context;
  if (!drafts) return send(503, { error: "工单草稿需要持久化工作台。" });
  const [, revision, id] = match;
  if (!isRevision(revision) || !isTicketId(id)) return send(422, { error: "请提供完整的 revision 和有效的工单 ID。" });
  const result = drafts.get(githubActor, revision.toLowerCase(), id);
  return result ? send(200, result) : send(404, { error: "未找到该工单草稿。" });
}

type WorkflowRoutes = Pick<WorkbenchHttpOptions,
  "audit" | "codexLimit" | "demo" | "codex" | "flows" | "issuePlanning" | "issueAmendments" | "replanFeedback" | "planRevision" | "ticketDrafts"
> & { promptBodyBytes: number; promptMaxLength: number };

export async function routeWorkflowPost(context: WorkbenchRequest, options: WorkflowRoutes) {
  const { request, path, member, githubActor, allowed, send, state } = context;
  const { audit, codexLimit, demo, codex, flows, issuePlanning, issueAmendments, replanFeedback, planRevision, promptBodyBytes, promptMaxLength, ticketDrafts } = options;
  if (path === "/api/ticket-drafts") {
    if (!allowTicketDrafts(context, "ticket-draft.save")) return true;
    if (!ticketDrafts) return send(503, { error: "工单草稿需要持久化工作台。" });
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const result = await ticketDrafts.save(githubActor, body.value);
    return send(result.status, result.body);
  }
  if (path === "/api/workflows" || (codex && path === "/api/sessions")) {
    if (!allowed("implementer", "request.start")) return true;
    const body = await readJson(request, promptBodyBytes);
    if ("status" in body) return send(body.status, { error: body.error });
    const input = body.value as { prompt?: unknown; requestId?: unknown } | null;
    const prompt = input?.prompt;
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > promptMaxLength) {
      return send(422, { error: `请填写不超过 ${promptMaxLength} 字的需求。` });
    }
    if (path === "/api/workflows") {
      // 在保存或计算摘要前拒绝孤立代理项，防止后续编码把它替换成另一个合法字符。
      if (/[\uD800-\uDFFF]/u.test(prompt)) return send(422, { error: "需求中含有无效字符，请检查后重试。" });
      if (input && Object.hasOwn(input, "requestId")) {
        if (!isWorkflowRequestId(input.requestId)) return send(422, { error: "请提交有效的请求标识。" });
        if (!member) return send(403, { error: "请以工作台成员身份登录。" });
        const result = flows.admit(prompt, githubActor, input.requestId);
        if (result.status === 202) return send(202, result.receipt);
        return send(result.status, {
          error: result.status === 409 ? "该请求标识已用于不同的需求内容。" : "暂时无法保存需求。",
        });
      }
      // 成员模式的未认证请求已由路由拒绝。登录名可能恰好是 personal，不能据此判断身份。
      if (!member && codex && input && Object.keys(input).length === 1 && requestedIssueTarget(prompt)) {
        const result = flows.admitPersonal(prompt, githubActor);
        if (result) {
          if (result.status === 202) return send(200, { ...state(), flowId: result.receipt.flowId });
          if (result.status === 503) return send(503, { error: "暂时无法保存需求。" });
          return send(409, { ...state(), error: "进行中的需求已达上限，请先处理待决策事项。" });
        }
      }
      // 与带 requestId 的入口保持一致，保留能区分 Markdown 示例和开发请求的缩进。
      const flow = !codex || codex.canBegin() ? flows.begin(prompt, codex ? githubActor : undefined) : undefined;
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
    if (!allowed("implementer", "flow.resume", resumeFlow)) return true;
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
    if (!allowed("implementer", "flow.replan", replanFlow)) return true;
    const flow = flows.list().find(item => item.id === replanFlow);
    const feedback = flow && replanFeedback(flow, githubActor, member);
    const status = flow && feedback && codex.canBegin() ? flows.replan(flow, feedback, githubActor) : flow ? 409 : 404;
    return status === 200 ? send(200, { ...state(), flowId: replanFlow }) : send(status, {
      ...state(), error: status === 503 ? "暂时无法保存重规划状态。" : "当前对话无法重新规划，请核对批次和授权状态。",
    });
  }
  const evidenceFlow = /^\/api\/workflows\/([a-f0-9-]+)\/task-evidence$/.exec(path)?.[1];
  if (evidenceFlow && issuePlanning) {
    if (!allowed("implementer", "github.task-evidence", evidenceFlow)) return true;
    const flow = flows.list().find(item => item.id === evidenceFlow && item.requestedBy === githubActor);
    if (!flow) return send(404, { error: "未找到当前成员的批次。" });
    const body = await readJson(request, jsonMetadataBudget + 6 * maxArtifactTextLength);
    if ("status" in body) return send(body.status, { error: body.error });
    const result = await issuePlanning.taskEvidence(flow, githubActor, body.value, flows.evaluateSupplement);
    return send(result.status, result.body);
  }
  const retrySelection = /^\/api\/workflows\/([a-f0-9-]+)\/github-selection\/retry$/.exec(path)?.[1];
  const amendmentFlow = /^\/api\/workflows\/([a-f0-9-]+)\/github-amendments$/.exec(path)?.[1];
  if (amendmentFlow && issueAmendments) {
    if (!allowed("implementer", "github.amendment.prepare", amendmentFlow)) return true;
    const flow = flows.list().find(item => item.id === amendmentFlow && item.requestedBy === githubActor);
    if (!flow) return send(404, { error: "需求对话不存在。" });
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const status = issueAmendments.submit(flow.id, githubActor, body.value);
    return send(status, status === 200 ? state() : { error: status === 422 ? "请固定原批次、失败尝试、两个源码版本、测试范围和验证步骤。"
      : status === 503 ? "暂时无法保存修订。" : "原工单或修订版本已变化，请核对原对话。" });
  }
  if (retrySelection && issuePlanning) {
    if (!allowed("implementer", "github.selection.retry", retrySelection)) return true;
    const flow = flows.list().find(item => item.id === retrySelection && item.requestedBy === githubActor);
    if (!flow) return send(404, { error: "需求对话不存在。" });
    return flows.retryIssueSelection(flow) ? send(200, state()) : send(409, { error: "当前选单无法重试。" });
  }
  const retryPublication = /^\/api\/workflows\/([a-f0-9-]+)\/github-publication\/resume$/.exec(path)?.[1];
  if (retryPublication && issuePlanning) {
    if (!allowed("implementer", "github.publication.resume", retryPublication)) return true;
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
}
