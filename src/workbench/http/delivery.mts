import { currentDevelopmentPlan } from "../../planning/conversation/flow.mts";
import { maxAcceptanceNote, type AcceptanceAction } from "../acceptance.mts";
import type { WorkbenchHttpOptions } from "./options.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

export async function routeDeliveryPost({ request, path, member, githubActor, allowed, send, state }: WorkbenchRequest, { dispatch, acceptance, github, flows }: Pick<WorkbenchHttpOptions, "dispatch" | "acceptance" | "github" | "flows">) {
  const dispatchAction = /^\/api\/workflows\/([a-f0-9-]+)\/local-dispatch\/(prepare|start)$/.exec(path);
  if (dispatchAction && dispatch) {
    if (!allowed("implementer", "dispatch.change", dispatchAction[1])) return true;
    const flow = flows.list().find(item => item.id === dispatchAction[1]);
    if (!flow) return send(404, { error: "需求对话不存在。" });
    if (flow.requestedBy && flow.requestedBy !== githubActor) return send(403, { error: "只有发起成员可以派发此需求。" });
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
    if (!allowed("reviewer", "github.repair.accept", repairAcceptance)) return true;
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
    if (!allowed(action === "submit" ? "implementer" : "reviewer", `acceptance.${action}`, delivery[1])) return true;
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
}
