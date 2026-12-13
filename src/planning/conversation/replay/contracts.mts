import type { Flow, Phase, PhaseTarget } from "../state.mts";

export type ReplayScope = {
  paths: readonly string[];
  criteria: readonly string[];
  dependencies: readonly string[];
  risks: readonly string[];
  risk: "low" | "medium" | "high";
};

export type ReplaySample = {
  flow: Flow;
  editableFiles: readonly { path: string; text?: string }[];
  readOnlySources: Readonly<Record<string, string>>;
  inputComplete: boolean;
  scope: Partial<Omit<ReplayScope, "paths">>;
  // 调用方核清冻结样本的每项验收条件后才标记为 true。
  acceptanceConfirmed?: boolean;
  // 调用方沿用现有 CLI 预检，记录除规划策略外固定的运行配置标识。
  preflight?: { planning: string; review: string };
};

export type ReplayReceipt = {
  id: string;
  configuration: string;
  source: "real" | "fixture";
  usage?: { inputTokens: number; outputTokens: number };
};

type ReplayStage = { phase: Phase; targets: readonly PhaseTarget[] };
type ReplayInput = { sample: ReplaySample; flow: Flow };
export type ReplayReadonly<T> = T extends object ? { readonly [K in keyof T]: ReplayReadonly<T[K]> } : T;
type ReplayVerdict = "pass" | "revise" | "block";

// 合并调用在一个 JSON 对象中返回前三阶段全部字段，只交回一份调用凭据。
export type ReplayRun = (input: ReplayInput & { stages: readonly ReplayStage[] }, signal: AbortSignal) => Promise<{
  text: string; receipt?: ReplayReceipt; scope?: ReplayScope;
}>;

// 复核方从产物独立核对范围，不接收组别、调用凭据或其他尝试的结论。
export type ReplayReview = (input: ReplayReadonly<ReplayInput>, signal: AbortSignal) => Promise<{
  verdict: ReplayVerdict; reason: string; scope?: ReplayScope; receipt?: ReplayReceipt;
}>;

export type ReplayCall = {
  role: "planning" | "review";
  stages: string[];
  receipt?: ReplayReceipt;
  scope?: ReplayScope;
};

export type ReplayAttempt = {
  strategy: "full" | "compact";
  outputs: Flow["outputs"];
  calls: ReplayCall[];
  review?: { verdict: ReplayVerdict; reason: string; elapsedMs: number };
  failure?: string;
  drift?: string[];
  elapsedMs: number;
};
