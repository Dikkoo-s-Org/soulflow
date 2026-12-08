import { type DecisionQuestion, maxQuestionsPerDecision } from "../../../decisions/questions.mts";

export type CommandDecision = "accept" | "decline" | "cancel";
export type RequestId = number | string;
export type CodexTokenUsage = {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
};

const defaultDecisions = Object.freeze<CommandDecision[]>(["accept", "decline"]);

// App Server 将不可信资料逐条作为工具结果保留，过长的单条结果会省略中段。
const untrustedPartBytes = 3_600;

export function untrustedEntries(value: string) {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character);
    if (bytes + size > untrustedPartBytes) {
      parts.push(part);
      part = "";
      bytes = 0;
    }
    part += character;
    bytes += size;
  }
  if (part) parts.push(part);
  return Object.fromEntries(parts.map((part, index) => {
    const name = parts.length === 1 ? "github_issue" : `github_issue_${String(index + 1).padStart(4, "0")}`;
    return [name, { kind: "untrusted", name, value: part }];
  }));
}

export function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function isTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readTokenUsage(value: unknown): CodexTokenUsage | undefined {
  const total = record(record(value)?.total);
  if (!total) return;
  const { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens } = total;
  if (!isTokenCount(inputTokens) || !isTokenCount(cachedInputTokens) || !isTokenCount(outputTokens)
    || !isTokenCount(reasoningOutputTokens) || !isTokenCount(totalTokens)) return;
  if (cachedInputTokens > inputTokens || reasoningOutputTokens > outputTokens
    || inputTokens + outputTokens !== totalTokens) return;
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens };
}

export function isRequestId(value: unknown): value is RequestId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

export function isCommandDecision(value: unknown): value is CommandDecision {
  return value === "accept" || value === "decline" || value === "cancel";
}

export function readAvailableDecisions(value: unknown): readonly CommandDecision[] | undefined {
  if (value == null) return defaultDecisions;
  if (!Array.isArray(value)) return undefined;
  const decisions = new Set(value.filter(isCommandDecision));
  if (decisions.has("accept") && (decisions.has("decline") || decisions.has("cancel"))) {
    return Object.freeze([...decisions]);
  }
}

export function readQuestions(value: unknown): readonly DecisionQuestion[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxQuestionsPerDecision) return;
  const ids = new Set<string>();
  const questions: DecisionQuestion[] = [];
  for (const item of value) {
    const question = record(item);
    if (question?.isSecret !== false || typeof question.isOther !== "boolean"
      || typeof question.id !== "string" || !question.id || ids.has(question.id)
      || typeof question.header !== "string" || !question.header.trim()
      || typeof question.question !== "string" || !question.question.trim()) return;
    if (question.options !== null && !Array.isArray(question.options)) return;
    const options: DecisionQuestion["options"][number][] = [];
    for (const candidate of question.options ?? []) {
      const option = record(candidate);
      if (!option || typeof option.label !== "string" || !option.label.trim()
        || typeof option.description !== "string" || options.some(previous => previous.label === option.label)) return;
      options.push(Object.freeze({ label: option.label, description: option.description }));
    }
    ids.add(question.id);
    questions.push(Object.freeze({
      id: question.id, title: question.header, prompt: question.question,
      options: Object.freeze(options), allowCustom: question.isOther || options.length === 0,
    }));
  }
  return Object.freeze(questions);
}
