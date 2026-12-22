import { randomUUID } from "node:crypto";
import { readDecisionAnswers, type DecisionQuestion } from "../../../decisions/questions.mts";
import type { CodexAttemptEvent } from "./decisions.mts";
import { readQuestions, record, type RequestId } from "./messages.mts";

export const coordinatorTool = {
  type: "function", name: "ask_coordinator",
  description: "阻塞等待 Souflow 回答一个开发问题。只用于缺失的业务决定，不能授予权限或批准命令。不要发送凭据。",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["question", "options"],
    properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } } },
  },
};

// 原生异步提问不会暂停模型。用同一线程的动态工具等待，并以该调用的完成事件确认答复。
export function createCoordinator(send: (message: Record<string, unknown>) => void,
  publish: (event: CodexAttemptEvent) => void, answerMaxLength?: number) {
  let pending: { id: RequestId; callId: string; requestId: string; questions: readonly DecisionQuestion[]; sent: boolean } | undefined;
  return {
    get waiting() { return !!pending; },
    owns(id: RequestId) { return pending?.id === id; },
    ask(id: RequestId, callId: string, args: Record<string, unknown>) {
      if (pending || Object.keys(args).length !== 2 || !Array.isArray(args.options)) return false;
      const questions = readQuestions([{ id: callId, header: "开发决策", question: args.question,
        isOther: false, isSecret: false, options: args.options.map(label => ({ label, description: "" })) }]);
      if (!questions) return false;
      const requestId = randomUUID();
      pending = { id, callId, requestId, questions, sent: false };
      publish({ kind: "question-requested", requestId, questions });
      return true;
    },
    answer(requestId: string, input: unknown) {
      if (!pending || pending.requestId !== requestId || pending.sent) return false;
      const text = readDecisionAnswers(pending.questions, input, answerMaxLength)?.[pending.callId];
      if (!text) return false;
      pending.sent = true;
      send({ id: pending.id, result: { success: true, contentItems: [{ type: "inputText", text }] } });
      publish({ kind: "question-submitted", requestId });
      return true;
    },
    completed(value: unknown) {
      const item = record(value);
      if (!pending || item?.type !== "dynamicToolCall" || item.id !== pending.callId) return true;
      if (!pending.sent || item.tool !== coordinatorTool.name || item.namespace != null
        || item.status !== "completed" || item.success !== true) return false;
      const { requestId } = pending;
      pending = undefined;
      publish({ kind: "question-cleared", requestId });
      return true;
    },
    finish() {
      if (pending) publish({ kind: pending.sent ? "question-uncertain" : "question-expired", requestId: pending.requestId });
    },
  };
}
