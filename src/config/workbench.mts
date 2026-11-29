import { runtimeInteger, runtimeSetting } from "./runtime.mts";

const maxConfigurableInputLength = 16_000;

export function workbenchLimits(env?: NodeJS.ProcessEnv) {
  return {
    demo: runtimeInteger("SOULFLOW_DEMO_MAX_CONCURRENT", 1, undefined, env),
    codex: runtimeInteger("SOULFLOW_CODEX_MAX_CONCURRENT", 1, undefined, env),
  };
}

export function inputLimits(env?: NodeJS.ProcessEnv) {
  return {
    promptMaxLength: runtimeInteger("SOULFLOW_PROMPT_MAX_LENGTH", 1, maxConfigurableInputLength, env),
    answerMaxLength: runtimeInteger("SOULFLOW_ANSWER_MAX_LENGTH", 1, maxConfigurableInputLength, env),
  };
}

export function auditThresholds(env?: NodeJS.ProcessEnv) {
  return {
    repeatClickMs: runtimeInteger("SOULFLOW_AUDIT_REPEAT_CLICK_MS", 1, undefined, env),
    quickReturnMs: runtimeInteger("SOULFLOW_AUDIT_QUICK_RETURN_MS", 1, undefined, env),
    insightMinCount: runtimeInteger("SOULFLOW_AUDIT_INSIGHT_MIN_COUNT", 1, undefined, env),
  };
}

export const dispatchConcurrency = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_DISPATCH_MAX_CONCURRENT", 1, 6, env);

export function githubExecutionMode(env?: NodeJS.ProcessEnv) {
  const mode = runtimeSetting("SOULFLOW_GITHUB_EXECUTION_MODE", env);
  if (mode !== "auto" && mode !== "local") throw Error("SOULFLOW_GITHUB_EXECUTION_MODE 必须是 auto 或 local。");
  return mode;
}
