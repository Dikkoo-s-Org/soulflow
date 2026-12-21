import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

// 从随源码交付的环境模板读取缺省值，兼容尚未补齐新字段的本地 .env。
const defaults = parseEnv(readFileSync(new URL("../../.env.example", import.meta.url), "utf8"));

export function loadLocalEnv() {
  try { process.loadEnvFile(); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

export function runtimeSetting(name: string, env: NodeJS.ProcessEnv = process.env) {
  return env[name]?.trim() || defaults[name]?.trim();
}

export function runtimeInteger(name: string, min: number, max = Number.MAX_SAFE_INTEGER, env?: NodeJS.ProcessEnv) {
  const raw = runtimeSetting(name, env);
  const value = Number(raw);
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw Error(`${name} 必须为 ${min} 到 ${max} 之间的整数。`);
  }
  return value;
}

export const dispatchTicketOutputBytes = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_DISPATCH_TICKET_OUTPUT_MAX_BYTES", 1, 2 * 1024 * 1024, env);

export const runtimeTimeout = (name: string) => runtimeInteger(name, 1, 3_600_000);
export const codexTaskTimeoutMs = () => runtimeTimeout("SOULFLOW_CODEX_TASK_TIMEOUT_MS");
export const planningSnapshotTimeoutMs = () => runtimeTimeout("SOULFLOW_PLANNING_SNAPSHOT_TIMEOUT_MS");
export const localGitTimeoutMs = () => runtimeTimeout("SOULFLOW_LOCAL_GIT_TIMEOUT_MS");
export const workbenchLoopback = "127.0.0.1";
export const evidenceGitTimeoutMs = () => runtimeTimeout("SOULFLOW_EVIDENCE_GIT_TIMEOUT_MS");

// 源码和设备消息按字节限制传输，模型窗口仍由 Codex 按 token 计量。
const sourceTransferHardLimit = 8 * 1024 * 1024;
export const qualitySourceInputBytes = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES", 1, sourceTransferHardLimit, env);
export const qualitySourceFileBytes = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES", 1, sourceTransferHardLimit, env);
export const qualitySourceMaxFiles = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_QUALITY_SOURCE_MAX_FILES", 1, 64, env);
export const qualitySourceGitTimeoutMs = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_QUALITY_SOURCE_GIT_TIMEOUT_MS", 1, 120_000, env);
export const githubPrDiffMaxBytes = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_GITHUB_PR_DIFF_MAX_BYTES", 1, 2 * 1024 * 1024, env);

// 设备协议按此上限核对编辑能力与文件快照。
export const codeEditFileHardLimit = sourceTransferHardLimit;
export const legacyCodeEditFileBytes = 36_000;
export const codeEditFileBytes = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_CODE_EDIT_FILE_MAX_BYTES", 1, codeEditFileHardLimit, env);

export const repairContinuationLimit = (env?: NodeJS.ProcessEnv) =>
  runtimeInteger("SOULFLOW_GITHUB_REPAIR_MAX_ROUNDS", 1, 16, env);

export const minimumWorkerWaitBytes = 256;
export function readCodeWorkerConfig(env?: NodeJS.ProcessEnv) {
  const waitMs = runtimeInteger("SOULFLOW_CODE_WORKER_WAIT_MS", 100, 300_000, env);
  const httpTimeoutMs = runtimeInteger("SOULFLOW_CODE_WORKER_HTTP_TIMEOUT_MS", waitMs + 1, 600_000, env);
  const offlineMs = runtimeInteger("SOULFLOW_CODE_WORKER_OFFLINE_MS", waitMs + 1, 600_000, env);
  const messageBytes = runtimeInteger("SOULFLOW_CODE_WORKER_MESSAGE_MAX_BYTES", 1024, sourceTransferHardLimit, env);
  return {
    waitMs, httpTimeoutMs, offlineMs, messageBytes,
    waitBodyBytes: runtimeInteger("SOULFLOW_CODE_WORKER_WAIT_BODY_MAX_BYTES", minimumWorkerWaitBytes, messageBytes, env),
    maxSlots: runtimeInteger("SOULFLOW_CODE_WORKER_MAX_SLOTS", 1, 64, env),
    retryMs: runtimeInteger("SOULFLOW_CODE_WORKER_RETRY_MS", 100, 60_000, env),
    recentAttempts: runtimeInteger("SOULFLOW_CODE_WORKER_RECENT_ATTEMPTS", 1, 256, env),
    activityMs: runtimeInteger("SOULFLOW_CODE_WORKER_ACTIVITY_MS", 100, 60_000, env),
    maxUpstream: runtimeInteger("SOULFLOW_CODE_WORKER_MAX_UPSTREAM", 0, 256, env),
    maxFiles: runtimeInteger("SOULFLOW_CODE_WORKER_MAX_FILES", 1, 32, env),
    maxInstructions: runtimeInteger("SOULFLOW_CODE_WORKER_INSTRUCTIONS_MAX_LENGTH", 1, messageBytes, env),
    maxContextBytes: runtimeInteger("SOULFLOW_CODE_WORKER_CONTEXT_MAX_BYTES", 1, messageBytes, env),
    diagnosticMaxBytes: runtimeInteger("SOULFLOW_CODE_WORKER_DIAGNOSTIC_MAX_BYTES", 256, 32 * 1024, env),
    receiptGraceMs: runtimeInteger("SOULFLOW_CODE_WORKER_RECEIPT_GRACE_MS", 1_000, 300_000, env),
  };
}

export type CodeWorkerConfig = ReturnType<typeof readCodeWorkerConfig>;
