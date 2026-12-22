import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type DecisionQuestion, readDecisionAnswers } from "../../../decisions/questions.mts";
import { type CommandDecision, isCommandDecision, readAvailableDecisions, readQuestions, type RequestId } from "./messages.mts";

type Approval = Readonly<{
  id: string;
  command: string;
  workspace: string;
  availableDecisions: readonly CommandDecision[];
}>;
type PendingRequest = {
  id: string;
  method: string;
  params: Record<string, unknown>;
  submitted: boolean;
} & ({ kind: "approval"; availableDecisions: readonly CommandDecision[] }
  | { kind: "question"; questions: readonly DecisionQuestion[] });

export type CodexAttemptEvent =
  | { kind: "approval-requested"; approval: Approval }
  | { kind: "approval-submitted"; approvalId: string }
  | { kind: "approval-cleared"; approvalId: string }
  | { kind: "approval-expired"; approvalId: string }
  | { kind: "approval-uncertain"; approvalId: string }
  | { kind: "question-requested"; requestId: string; questions: readonly DecisionQuestion[] }
  | { kind: "question-submitted" | "question-cleared" | "question-expired" | "question-uncertain"; requestId: string };

export function createAppServerDecisions({ workspace, mode, answerMaxLength, send, publish, connectionLost }: {
  workspace: string;
  mode: "commands" | "questions" | "local-task";
  answerMaxLength: number | undefined;
  send: (message: Record<string, unknown>) => void;
  publish: (event: CodexAttemptEvent) => void;
  connectionLost: () => void;
}) {
  const serverRequests = new Map<RequestId, PendingRequest | null>();
  const answerable = new Map<string, RequestId>();

  function publishState(request: PendingRequest, state: "submitted" | "cleared" | "expired" | "uncertain") {
    if (request.kind === "question") publish({ kind: `question-${state}`, requestId: request.id });
    else publish({ kind: `approval-${state}`, approvalId: request.id });
  }

  function handleRequest(id: RequestId, method: string, params: Record<string, unknown>, threadId: string | undefined, turnId: string | undefined) {
    const previous = serverRequests.get(id);
    if (previous !== undefined) {
      if (previous && (method !== previous.method || !isDeepStrictEqual(params, previous.params))) {
        connectionLost();
      }
      return;
    }
    if (!turnId || params.threadId !== threadId || params.turnId !== turnId || typeof params.itemId !== "string") {
      rejectRequest(id);
      return;
    }
    if (mode === "local-task") {
      rejectRequest(id);
      return;
    }
    if (mode === "questions") {
      const questions = method === "item/tool/requestUserInput" ? readQuestions(params.questions) : undefined;
      if (!questions) {
        rejectRequest(id);
        return;
      }
      const requestId = randomUUID();
      serverRequests.set(id, { id: requestId, kind: "question", method, params, questions, submitted: false });
      answerable.set(requestId, id);
      publish({ kind: "question-requested", requestId, questions });
      return;
    }
    const { command, cwd } = params;
    const availableDecisions = readAvailableDecisions(params.availableDecisions);
    if (method !== "item/commandExecution/requestApproval"
      || (params.kind !== undefined && params.kind !== "command")
      || typeof command !== "string" || !command.trim() || cwd !== workspace
      || params.networkApprovalContext != null || params.additionalPermissions != null
      || !availableDecisions) {
      rejectRequest(id);
      return;
    }
    const approvalId = randomUUID();
    serverRequests.set(id, { id: approvalId, kind: "approval", method, params, availableDecisions, submitted: false });
    answerable.set(approvalId, id);
    publish({ kind: "approval-requested", approval: { id: approvalId, command, workspace, availableDecisions } });
  }

  function rejectRequest(id: RequestId) {
    serverRequests.set(id, null);
    send({ id, error: { code: -32601, message: "Unsupported decision request" } });
  }

  return {
    handleRequest,
    has(id: RequestId) { return serverRequests.has(id); },
    resolve(id: RequestId) {
      const approval = serverRequests.get(id);
      if (!approval) return;
      serverRequests.set(id, null);
      answerable.delete(approval.id);
      // 回执只证明原请求已关闭，后续执行另由实际事件证明。
      publishState(approval, approval.submitted ? "cleared" : "expired");
    },
    finish() {
      answerable.clear();
      for (const request of serverRequests.values()) {
        if (request) publishState(request, request.submitted ? "uncertain" : "expired");
      }
      serverRequests.clear();
    },
    answer(approvalId: string, decision: CommandDecision): boolean {
      if (!isCommandDecision(decision)) return false;
      const id = answerable.get(approvalId);
      if (id === undefined) return false;
      const approval = serverRequests.get(id);
      // 取消会结束本轮，必须由操作者明确选择。
      if (approval?.kind !== "approval" || !approval.availableDecisions.includes(decision)) return false;
      answerable.delete(approvalId);
      approval.submitted = true;
      send({ id, result: { decision } });
      publish({ kind: "approval-submitted", approvalId });
      return true;
    },
    answerQuestions(requestId: string, input: unknown): boolean {
      const id = answerable.get(requestId);
      if (id === undefined) return false;
      const request = serverRequests.get(id);
      if (request?.kind !== "question") return false;
      const answers = readDecisionAnswers(request.questions, input, answerMaxLength);
      if (!answers) return false;
      answerable.delete(requestId);
      request.submitted = true;
      send({ id, result: { answers: Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, { answers: [value] }])) } });
      publishState(request, "submitted");
      return true;
    },
  };
}
