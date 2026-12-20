import type { WorkbenchHttpOptions } from "./options.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

type DecisionRoutes = Pick<WorkbenchHttpOptions, "demo" | "codex" | "inbox" | "flows" | "dispatch" | "github" | "issuePlanning" | "issueAmendments">
  & { answerBodyBytes: number; answerMaxLength: number };

export async function routeDecisionPost({ request, path, member, githubActor, allowed, send, state }: WorkbenchRequest, options: DecisionRoutes) {
  const { demo, codex, inbox, flows, dispatch, github, issuePlanning, issueAmendments, answerBodyBytes, answerMaxLength } = options;
  const action = /^\/api\/decisions\/([a-f0-9-]+)\/(answer|disconnect)$/.exec(path);
  if (action?.[1]) {
    let status: ReturnType<typeof inbox.submit>;
    if (action[2] === "disconnect") {
      if (codex) return send(404, { error: "该操作用于本地演示。" });
      status = demo.disconnect(action[1]);
    } else {
      if (issueAmendments?.has(action[1])) {
        if (!allowed("implementer", "github.amendment.authorize", action[1])) return true;
        const body = await readJson(request, answerBodyBytes);
        if ("status" in body) return send(body.status, { error: body.error });
        const result = await issueAmendments.answer(action[1], githubActor, body.value);
        return send(result, result === 200 ? state() : { ...state(), error: result === 422 ? "请选择有效授权选项。"
          : result === 503 ? "暂时无法保存修订授权。" : "修订与原工单、最新失败尝试或当前主干不符。" });
      }
      if (github?.hasRepair(action[1])) {
        if (!allowed("implementer", "github.repair.authorize", action[1])) return true;
        const body = await readJson(request, answerBodyBytes);
        if ("status" in body) return send(body.status, { error: body.error });
        const result = await github.answerRepair(action[1], githubActor, body.value);
        return send(result, result === 200 ? state() : { ...state(),
          error: result === 422 ? "请选择有效授权选项。" : result === 503 ? "暂时无法核对或保存授权。"
            : "修复授权已处理，或原工单、派发回执、PR 或复核版本已变化。" });
      }
      if (issuePlanning?.has(action[1])) {
        if (!allowed("implementer", "github.authorize", action[1])) return true;
        const body = await readJson(request, answerBodyBytes);
        if ("status" in body) return send(body.status, { error: body.error });
        const result = await issuePlanning.answer(action[1], githubActor, body.value, flows.list());
        return send(result, result === 200 ? state() : { ...state(),
          error: result === 422 ? "请选择有效授权选项。" : result === 503 ? "暂时无法保存授权。"
            : result === 409 && issuePlanning.publicationNeedsCheck(action[1], githubActor) ? "授权已记录，建单或派发回执待核对。"
              : "授权已失效或工单状态已变化，请核对 GitHub 状态。" });
      }
      const regular = inbox.snapshot().requests.some(card => card.id === action[1]);
      if (!allowed(regular ? "implementer" : "reviewer", regular ? "decision.answer" : "dispatch.review", action[1])) return true;
      const body = await readJson(request, answerBodyBytes);
      if ("status" in body) return send(body.status, { error: body.error });
      const submitted = codex ? codex.submit(action[1], body.value, githubActor) : inbox.submit(action[1], body.value);
      if (submitted === 403) return send(403, { error: "只有原需求的发起成员可以回答这条补充提问。" });
      if (submitted === 503 && codex?.snapshot().requests.some(card => card.id === action[1] && card.status === "closed")) {
        return send(503, { ...state(), error: "答复已保存，原阶段未能恢复。请核对原任务记录，无需重复回答。" });
      }
      status = submitted;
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
