import { gitObjectIdPattern } from "../connections/git/object-id.mts";
import { knowledgeConfig } from "../knowledge/config.mts";
import { sha256HexPattern } from "../integrity/sha256.mts";
import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { json as readJson } from "node:stream/consumers";
import { createInterface } from "node:readline";
import { uuidPattern } from "../audit/checkpoint-validation.mts";
import { isTakeoverOutcome, type TakeoverOutcome } from "../delivery/issue/repair.mts";
import { readTakeoverRequest } from "./issue/contracts.mts";
import { loadLocalEnv, runtimeInteger, runtimeTimeout } from "../config/runtime.mts";
import { auditThresholds as readAuditThresholds, dispatchConcurrency as readDispatchConcurrency,
  githubExecutionMode as readGitHubExecutionMode, inputLimits as readInputLimits, workbenchLimits } from "../config/workbench.mts";
import { createGitHubIssues, verifyGitHubRepositoryTransfer } from "../connections/github/tracker.mts";
import { deliveryPlanMaxFiles, validateCreateFiles } from "../delivery/plan.mts";
import { readLegacyDeviceWait } from "../delivery/device-wait.mts";
import { createCodexAccountDispatch, readCodexProfiles } from "../execution/codex/accounts/dispatch.mts";
import { workerCommit, workerId } from "../execution/code-worker/protocol.mts";
import { readApprovedReviewFixes, readReviewIntegrationRetry } from "./issue/repair/approval.mts";
import { readApprovedSourceRefresh } from "./issue/recovery/source-refresh.mts";
import { readApprovedLocalCandidates } from "./issue/recovery/local-candidate.mts";
import type { StartWorkbench } from "./server-options.mts";
import { remoteWorkerNetwork } from "./device/ingress.mts";
import { readTrustedVerificationConfigs } from "./trusted-verification.mts";
import { readCandidatePlanningScope, readCandidateProjects } from "./issue/discovery.mts";
import { readRepositorySettings } from "./issue/repositories.mts";
import { loadStageBackfillConfig } from "./issue/stage-backfill.mts";
import { readAutoMergePolicy } from "./issue/auto-merge.mts";

function stringMapSetting(name: string): Record<string, string> {
  const raw = process.env[name];
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(v => typeof v === "string")) {
      return value as Record<string, string>;
    }
  } catch { /* 配置解析失败时避免将凭据片段带入终端日志。 */ }
  throw Error(`${name} 必须是登录名到字符串的 JSON 对象。`);
}

type ReplayProblem = {
  code: "invalid-json" | "invalid-input" | "invalid-manifest" | "invalid-candidate" | "unchanged-candidate"
    | "unchanged-output" | "conflicting-output-options" | "missing" | "invalid-value" | "different" | "out-of-scope";
  path: string;
};

type ReplayCheckOptions = {
  requireCandidateChange: boolean;
  outputMode: "default" | "same" | "changed";
};

function replayObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function replayText(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function replayDigest(value: unknown) {
  return typeof value === "string" && sha256HexPattern.test(value);
}

const outputDigestField = "outputDigest";
const replayFixedFields = new Map<string, (value: unknown) => boolean>([
  ["repository", replayText],
  ["repoCommit", value => typeof value === "string" && gitObjectIdPattern.test(value) && !/^0+$/.test(value)],
  ["acceptanceVersion", value => replayText(value) || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)],
  ["inputDigest", replayDigest],
  ["model", replayText],
  ["budget", value => (typeof value === "number" && Number.isFinite(value) && value > 0)
    || (replayObject(value) && Object.keys(value).length > 0)],
]);

// 使用 JSON Pointer，避免字段名中的斜线或波浪号造成路径歧义。
function replayPath(parent: string, key: string) {
  return `${parent}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function replayDifferences(left: unknown, right: unknown, path: string,
  code: "different" | "out-of-scope", reasons: ReplayProblem[]) {
  if (left === right) return;
  if (Array.isArray(left) && Array.isArray(right)) {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      replayDifferences(left[index], right[index], `${path}/${index}`, code, reasons);
    }
    return;
  }
  if (replayObject(left) && replayObject(right)) {
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) {
      replayDifferences(Object.hasOwn(left, key) ? left[key] : undefined,
        Object.hasOwn(right, key) ? right[key] : undefined, replayPath(path, key), code, reasons);
    }
    return;
  }
  reasons.push({ code, path });
}

function validateReplayField(manifest: Record<string, unknown>, side: "a" | "b", field: string,
  valid: (value: unknown) => boolean, reasons: ReplayProblem[]): boolean {
  const path = replayPath(`/${side}`, field);
  if (!Object.hasOwn(manifest, field)) {
    reasons.push({ code: "missing", path });
    return false;
  }
  if (!valid(manifest[field])) {
    reasons.push({ code: "invalid-value", path });
    return false;
  }
  return true;
}

function checkReplay(input: unknown, { requireCandidateChange, outputMode }: ReplayCheckOptions): ReplayProblem[] {
  if (!replayObject(input)) return [{ code: "invalid-input", path: "" }];
  const { a, b, candidate } = input;
  const reasons: ReplayProblem[] = [];
  if (!replayObject(a)) reasons.push({ code: "invalid-manifest", path: "/a" });
  if (!replayObject(b)) reasons.push({ code: "invalid-manifest", path: "/b" });
  if (!replayObject(a) || !replayObject(b)) return reasons;

  // 固定条件独立检查，即使被错误声明为候选也要保留实际差异。
  const validCandidate = typeof candidate === "string" && candidate.length > 0
    && !/[\s,;，；]/u.test(candidate) && !replayFixedFields.has(candidate) && candidate !== outputDigestField
    && Object.hasOwn(a, candidate) && Object.hasOwn(b, candidate);
  if (!validCandidate) reasons.push({ code: "invalid-candidate", path: "/candidate" });
  else if (requireCandidateChange) {
    const path = replayPath("", candidate);
    const differences: ReplayProblem[] = [];
    replayDifferences(a[candidate], b[candidate], path, "different", differences);
    if (!differences.length) reasons.push({ code: "unchanged-candidate", path });
  }

  for (const [field, valid] of replayFixedFields) {
    validateReplayField(a, "a", field, valid, reasons);
    validateReplayField(b, "b", field, valid, reasons);
    if (Object.hasOwn(a, field) && Object.hasOwn(b, field)) {
      replayDifferences(a[field], b[field], replayPath("", field), "different", reasons);
    }
  }
  if (outputMode !== "default") {
    const validA = validateReplayField(a, "a", outputDigestField, replayDigest, reasons);
    const validB = validateReplayField(b, "b", outputDigestField, replayDigest, reasons);
    if (validA && validB) {
      const same = a[outputDigestField] === b[outputDigestField];
      const path = replayPath("", outputDigestField);
      if (outputMode === "same" && !same) reasons.push({ code: "different", path });
      if (outputMode === "changed" && same) reasons.push({ code: "unchanged-output", path });
    }
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (replayFixedFields.has(key) || (validCandidate && key === candidate)
      || (outputMode !== "default" && key === outputDigestField)) continue;
    replayDifferences(Object.hasOwn(a, key) ? a[key] : undefined,
      Object.hasOwn(b, key) ? b[key] : undefined, replayPath("", key), "out-of-scope", reasons);
  }
  return reasons;
}

function writeReplayResult(reasons: ReplayProblem[]) {
  process.stdout.write(`${JSON.stringify({ comparable: reasons.length === 0, reasons })}\n`);
}

async function runReplayCheck(options: ReplayCheckOptions) {
  let reasons: ReplayProblem[];
  try {
    reasons = checkReplay(await readJson(process.stdin), options);
  } catch (error) {
    // 解析异常可能包含输入原文，离线回执只返回稳定的错误类别。
    reasons = [{ code: error instanceof SyntaxError ? "invalid-json" : "invalid-input", path: "" }];
  }
  writeReplayResult(reasons);
}

async function recordCodexTakeover(args: string[], address: string) {
  const [repo, issue, rawOrigin, binding, pull, from, head] = args;
  if (args.length !== 7 || !repo || !issue || !rawOrigin || !binding || !pull || !from || !head) {
    throw Error("接手登记参数不完整。");
  }
  const origin = new URL(rawOrigin);
  if (origin.protocol !== "http:" || origin.hostname !== address || !origin.port || origin.href !== `${origin.origin}/`) {
    throw Error("接手登记需要本机工作台地址和端口。");
  }
  const declaration = { repo, issue: Number(issue), binding, kind: "codex",
    ...(pull === "-" ? {} : { pull: Number(pull) }), ...(from === "-" ? {} : { from }) };
  const endHead = head === "-" ? {} : { head };
  const headers = new Headers({ "Content-Type": "application/json", Origin: origin.origin });
  const memberHeader = process.env.SOULFLOW_TAKEOVER_AUTHORIZATION;
  if (memberHeader) headers.set("Authorization", memberHeader);
  const endpoint = new URL("/api/github/issues/takeover", origin);
  endpoint.searchParams.set("repo", repo);
  async function post(id: string, outcome?: TakeoverOutcome) {
    const body = outcome ? { ...declaration, id, action: "end", outcome, ...endHead }
      : { ...declaration, id, action: "start" };
    readTakeoverRequest(body, declaration.repo);
    const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(runtimeTimeout("SOULFLOW_GITHUB_QUERY_TIMEOUT_MS")) });
    if (!response.ok) throw Error("工作台未确认接手回执。");
    return response.json() as Promise<unknown>;
  }
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  let thread: string | undefined;
  let started = false;
  let interrupted = false;
  let outcome: TakeoverOutcome | undefined;
  const interrupt = () => { interrupted = true; lines.close(); };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    for await (const line of lines) {
      if (interrupted) break;
      if (!line.trim()) continue;
      const event: unknown = JSON.parse(line);
      if (!replayObject(event) || outcome) throw Error("接手事件顺序无效。");
      if (!thread) {
        if (event.type !== "thread.started" || typeof event.thread_id !== "string" || !uuidPattern.test(event.thread_id)) {
          throw Error("接手事件缺少有效会话标识。");
        }
        thread = event.thread_id;
        readTakeoverRequest({ ...declaration, id: thread, action: "end", outcome: "completed", ...endHead }, declaration.repo);
      } else if (event.thread_id !== undefined && event.thread_id !== thread) {
        throw Error("接手事件来自另一会话。");
      } else if (!started) {
        if (event.type !== "turn.started") throw Error("缺少 Codex 开始事件。");
        await post(thread);
        started = true;
      } else if (typeof event.type === "string" && event.type.startsWith("turn.")) {
        const result = event.type.slice("turn.".length);
        if (!isTakeoverOutcome(result)) throw Error("Codex 结束事件无效。");
        outcome = result;
      } else if (!(event.type === "error" && typeof event.message === "string")
        && !((event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed")
          && replayObject(event.item) && typeof event.item.id === "string" && typeof event.item.type === "string")) {
        throw Error("无法识别 Codex 接手事件。");
      }
    }
    if (interrupted) outcome ??= "interrupted";
    if (!thread || !started || !outcome) throw Error("缺少 Codex 结束回执。");
    const receipt = await post(thread, outcome);
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    lines.close();
    process.stdin.pause();
  }
}

export async function runWorkbenchCli(start: StartWorkbench, address: string) {
  if (process.argv[2] === "--record-codex-takeover") {
    try { await recordCodexTakeover(process.argv.slice(3), address); }
    catch {
      process.stderr.write("接手回执未确认。用法 --record-codex-takeover <仓库> <原单> <本机地址> <审批绑定> <PR|-> <起始提交|-> <结束提交|->，从标准输入读取获准会话的 Codex JSON 事件。\n");
      process.exitCode = 1;
    }
    return;
  }
  if (process.argv.includes("--check-replay")) {
    const same = process.argv.includes("--require-same-output");
    const changed = process.argv.includes("--require-output-change");
    if (same && changed) {
      return writeReplayResult([{ code: "conflicting-output-options", path: "" }]);
    }
    return runReplayCheck({
      requireCandidateChange: process.argv.includes("--require-candidate-change"),
      outputMode: same ? "same" : changed ? "changed" : "default",
    });
  }
  loadLocalEnv();
  const configuredDatabase = process.env.SOULFLOW_KNOWLEDGE_DATABASE?.trim();
  delete process.env.SOULFLOW_KNOWLEDGE_DATABASE;
  const recheck = process.env.SOULFLOW_GITHUB_RECHECK;
  delete process.env.SOULFLOW_GITHUB_RECHECK;
  const port = runtimeInteger("SOULFLOW_DEMO_PORT", 0, 65_535);
  const live = process.argv.includes("--codex");
  const auditPath = process.env.SOULFLOW_AUDIT_DB || resolve(".souflow", live ? "codex-audit.sqlite" : "demo-audit.sqlite");
  const limits = workbenchLimits();
  const inputLimits = readInputLimits();
  const auditThresholds = readAuditThresholds();
  const dispatchConcurrency = readDispatchConcurrency();
  const accountConfig = process.env.SOULFLOW_CODEX_ACCOUNTS_JSON?.trim();
  const codexAccounts = live && accountConfig ? createCodexAccountDispatch(readCodexProfiles(accountConfig), process.cwd(), {
    refreshMs: runtimeInteger("SOULFLOW_CODEX_ACCOUNT_REFRESH_MS", 1000, 300_000),
    probeMs: runtimeInteger("SOULFLOW_CODEX_ACCOUNT_PROBE_MS", 1000, 60_000),
    waitMs: runtimeInteger("SOULFLOW_CODEX_ACCOUNT_WAIT_MS", 1000, 3_600_000),
    cooldownMs: runtimeInteger("SOULFLOW_CODEX_ACCOUNT_COOLDOWN_MS", 1000, 3_600_000),
  }) : undefined;
  delete process.env.SOULFLOW_CODEX_ACCOUNTS_JSON;
  const planPath = process.env.SOULFLOW_PROJECT_PLAN?.trim();
  const githubRepo = process.env.SOULFLOW_PROJECT_GITHUB_REPO?.trim();
  const advanced = process.env.SOULFLOW_CODEX_PLANNING_MODEL?.trim();
  const routine = process.env.SOULFLOW_CODEX_EXECUTION_MODEL?.trim();
  const hostName = process.env.SOULFLOW_HOST_NAME?.trim();
  const lanHost = process.env.SOULFLOW_LAN_BIND?.trim();
  const lanCert = process.env.SOULFLOW_LAN_CERT_FILE?.trim();
  const lanKey = process.env.SOULFLOW_LAN_KEY_FILE?.trim();
  const remoteLan = lanHost && lanCert && lanKey ? {
    host: lanHost,
    port: runtimeInteger("SOULFLOW_LAN_PORT", 0, 65_535),
    offlineMs: runtimeInteger("SOULFLOW_LAN_OFFLINE_MS", 1500, 300_000),
    cert: await readFile(lanCert, "utf8"), key: await readFile(lanKey, "utf8"),
  } : undefined;
  if (lanHost || lanCert || lanKey) {
    if (!remoteLan) throw Error("设备接入需同时配置监听地址、TLS 证书和私钥路径。");
    const network = await remoteWorkerNetwork(remoteLan.host);
    if (!network) throw Error("设备接口仅接受局域网、本机回环或 tailscale ip -4 确认的本机 Tailscale IPv4。");
    if (network === "tailscale" && !new X509Certificate(remoteLan.cert).checkIP(remoteLan.host)) {
      throw Error("设备 TLS 证书的 IP SAN 必须包含本机 Tailscale IPv4。");
    }
  }
  const implementer = process.env.SOULFLOW_MEMBER_IMPLEMENTER_KEY;
  const reviewer = process.env.SOULFLOW_MEMBER_REVIEWER_KEY;
  const extra = process.env.SOULFLOW_MEMBER_IMPLEMENTERS_JSON;
  const additionalImplementers = stringMapSetting("SOULFLOW_MEMBER_IMPLEMENTERS_JSON");
  const githubAccounts = stringMapSetting("SOULFLOW_GITHUB_ACCOUNTS");
  delete process.env.SOULFLOW_MEMBER_IMPLEMENTERS_JSON;
  const claimEnabled = live && process.env.SOULFLOW_GITHUB_CLAIMS === "1";
  const repositories = readRepositorySettings(process.env.SOULFLOW_GITHUB_REPOSITORIES);
  if (repositories && !claimEnabled) throw Error("多仓配置需要启用 Codex 工作台的 GitHub 认领。");
  if (claimEnabled && !githubRepo && !repositories) throw Error("开启认领前请配置 SOULFLOW_PROJECT_GITHUB_REPO 或 SOULFLOW_GITHUB_REPOSITORIES。");
  const issuePlan = process.env.SOULFLOW_GITHUB_DELIVERY_PLAN?.trim();
  const image = process.env.SOULFLOW_GITHUB_CHECK_IMAGE?.trim();
  const conversationDelivery = process.env.SOULFLOW_GITHUB_CONVERSATION_DELIVERY === "1";
  const reviewFix = process.env.SOULFLOW_GITHUB_REVIEW_FIX;
  const reviewIntegration = process.env.SOULFLOW_GITHUB_REVIEW_INTEGRATION_RETRY;
  const sourceRefresh = process.env.SOULFLOW_GITHUB_SOURCE_REFRESH;
  const deviceWaitRecovery = process.env.SOULFLOW_GITHUB_RECOVER_DEVICE_WAIT;
  const verificationBundle = process.env.SOULFLOW_GITHUB_VERIFICATION_EVIDENCE;
  delete process.env.SOULFLOW_GITHUB_REVIEW_FIX;
  delete process.env.SOULFLOW_GITHUB_REVIEW_INTEGRATION_RETRY;
  delete process.env.SOULFLOW_GITHUB_SOURCE_REFRESH;
  delete process.env.SOULFLOW_GITHUB_RECOVER_DEVICE_WAIT;
  delete process.env.SOULFLOW_GITHUB_VERIFICATION_EVIDENCE;
  if (reviewFix !== undefined && !conversationDelivery) throw Error("PR 续修需要启用对话工单交付。");
  if (reviewIntegration !== undefined && !conversationDelivery) throw Error("集成续修需要启用对话工单交付。");
  if (sourceRefresh !== undefined && !conversationDelivery) throw Error("源码复核续派需要启用对话工单交付。");
  if (deviceWaitRecovery !== undefined && !conversationDelivery) throw Error("设备等待恢复需要启用对话工单交付。");
  if (verificationBundle !== undefined && !conversationDelivery) throw Error("运行验收证据需要启用对话工单交付。");
  const recoverySetting = process.env.SOULFLOW_GITHUB_RECOVER_FAILED_ISSUE;
  const recoverFailedIssue = recoverySetting?.trim() ? runtimeInteger("SOULFLOW_GITHUB_RECOVER_FAILED_ISSUE", 1) : undefined;
  if (recoverySetting !== undefined && !conversationDelivery) throw Error("恢复旧工单前请启用对话工单交付。");
  const candidateSetting = process.env.SOULFLOW_GITHUB_RECOVER_LOCAL_CANDIDATES;
  delete process.env.SOULFLOW_GITHUB_RECOVER_LOCAL_CANDIDATES;
  if (candidateSetting !== undefined && (!conversationDelivery || readGitHubExecutionMode() !== "local")) {
    throw Error("本机候选复验需要启用对话工单交付及本机执行模式。");
  }
  const localCandidates = candidateSetting === undefined ? undefined : readApprovedLocalCandidates(candidateSetting);
  const recoveryAttemptsValue = process.env.SOULFLOW_GITHUB_RECOVER_DEVICE_ATTEMPTS
    ?? process.env.SOULFLOW_GITHUB_RECOVER_DEVICE_TEST_ATTEMPTS;
  const deviceTestAttempts = recoveryAttemptsValue?.split(",").map(id => id.trim()).filter(Boolean) ?? [];
  if (deviceTestAttempts.length && (!conversationDelivery || deviceTestAttempts.some(id => !workerId.test(id)))) {
    throw Error("设备检查恢复需要启用对话工单交付并提供有效的派发 ID。");
  }
  const recoverCheckedHeads = stringMapSetting("SOULFLOW_GITHUB_RECOVER_CHECKED_HEADS");
  if (Object.entries(recoverCheckedHeads).some(([issue, head]) => !conversationDelivery || !/^[1-9]\d*$/.test(issue) || !workerCommit.test(head))) {
    throw Error("交付恢复需要启用对话工单交付并提供有效的工单和提交。");
  }
  if (issuePlan) throw Error("静态 GitHub 计划缺少规划产物与校验记录，请改用对话工单交付。");
  if (conversationDelivery && !planPath && !repositories) throw Error("对话选单需要配置项目开发计划。");
  if (conversationDelivery && (!claimEnabled || !image || (!repositories && !Object.keys(githubAccounts).length))) {
    throw Error("工单交付需要启用认领并绑定 GitHub 账号和已安装的检查镜像。");
  }
  if (recheck !== undefined && (!conversationDelivery || !claimEnabled || !githubRepo || repositories)) {
    throw Error("SOULFLOW_GITHUB_RECHECK 需要启用单仓 GitHub 对话工单交付。");
  }
  const issueDelivery = conversationDelivery && image ? {
    specs: new Map(),
    ...(recheck === undefined ? {} : { recheck }),
    image, ...(routine ? { model: routine } : {}), ...(advanced ? { planningModel: advanced } : {}),
    conversation: conversationDelivery,
    ...(recoverFailedIssue === undefined ? {} : { recoverFailedIssue }),
    ...(localCandidates === undefined ? {} : { localCandidates }),
    ...(deviceTestAttempts.length ? { recoverDeviceTestAttempts: new Set(deviceTestAttempts) } : {}),
    recoverCheckedHeads,
    ...(reviewFix === undefined ? {} : { reviewFixes: readApprovedReviewFixes(reviewFix) }),
    ...(reviewIntegration === undefined ? {} : { reviewIntegrationRetry: readReviewIntegrationRetry(reviewIntegration) }),
    ...(sourceRefresh === undefined ? {} : { sourceRefresh: readApprovedSourceRefresh(sourceRefresh) }),
    ...(deviceWaitRecovery === undefined ? {} : { recoverDeviceWait: readLegacyDeviceWait(deviceWaitRecovery) }),
    ...(verificationBundle === undefined ? {} : { verificationBundle: readTrustedVerificationConfigs(verificationBundle) }),
    pollMs: runtimeInteger("SOULFLOW_GITHUB_POLL_MS", 5000, 3_600_000),
    timeoutMs: runtimeInteger("SOULFLOW_GITHUB_DELIVERY_TIMEOUT_MS", 1000, 3_600_000),
  } : undefined;
  const deviceIds = process.env.SOULFLOW_CODE_DEVICE_IDS?.trim().split(",").map(id => id.trim()).filter(Boolean) ?? [];
  const autoPlanIssues = readCandidatePlanningScope(process.env.SOULFLOW_GITHUB_AUTO_PLAN_ISSUES);
  const stageBackfill = await loadStageBackfillConfig(process.env.SOULFLOW_GITHUB_STAGE_BACKFILL_FILE?.trim());
  const autoMerge = readAutoMergePolicy(process.env.SOULFLOW_GITHUB_AUTO_MERGE);
  const createFilesSetting = process.env.SOULFLOW_GITHUB_CREATE_FILES;
  const githubExecutionMode = readGitHubExecutionMode();
  let githubCreateFiles: string[] = [];
  if (createFilesSetting) {
    if (githubExecutionMode !== "local" || repositories || !issueDelivery || !githubRepo) {
      throw Error("SOULFLOW_GITHUB_CREATE_FILES 需要单仓、本机执行模式和 GitHub 对话交付。");
    }
    try {
      githubCreateFiles = validateCreateFiles({ createFiles: JSON.parse(createFilesSetting), files: [], sourcePaths: [],
        isAllowed: () => true, maxFiles: deliveryPlanMaxFiles });
    } catch {
      throw Error("SOULFLOW_GITHUB_CREATE_FILES 必须是无重复的精确相对文件路径 JSON 数组。");
    }
  }
  const transferredRepo = process.env.SOULFLOW_GITHUB_TRANSFERRED_REPO?.trim();
  if (transferredRepo && (!claimEnabled || !githubRepo || repositories || stageBackfill)) {
    throw Error("迁移仓库连接要求保留原单仓工作台配置，且当前未启用阶段补单。");
  }
  const issueLogin = githubAccounts.implementer ?? githubAccounts.personal;
  const remoteRepo = transferredRepo && githubRepo
    ? await verifyGitHubRepositoryTransfer(process.cwd(), githubRepo, transferredRepo, issueLogin) : undefined;
  if (deviceIds.some(id => !workerId.test(id))) throw Error("代码设备配置必须使用已登记的设备 ID。");
  // 成员凭据只用于工作台登录，子进程沿用清理后的环境。
  delete process.env.SOULFLOW_MEMBER_IMPLEMENTER_KEY;
  delete process.env.SOULFLOW_MEMBER_REVIEWER_KEY;
  const knowledgeDatabase = live && githubRepo && !repositories && implementer === undefined && reviewer === undefined && !extra
    ? configuredDatabase || await knowledgeConfig(process.env.SOULFLOW_AUDIT_DB, githubRepo) : undefined;
  const server = start(undefined, live ? [process.cwd()] : undefined, auditPath, {
    ...(knowledgeDatabase ? { knowledgeDatabase } : {}),
    limits, inputLimits, auditThresholds, dispatchConcurrency, githubExecutionMode,
    ...(process.env.SOULFLOW_LOCAL_NATIVE_REPO_ID ? { localNativeRepoId: process.env.SOULFLOW_LOCAL_NATIVE_REPO_ID.trim() } : {}),
    ...(githubCreateFiles.length ? { githubCreateFiles } : {}),
    ...(issueDelivery ? { issueDelivery } : {}),
    candidateDiscovery: !!issueDelivery && process.env.SOULFLOW_GITHUB_CANDIDATE_DISCOVERY === "1",
    candidateProjects: readCandidateProjects(process.env.SOULFLOW_GITHUB_CANDIDATE_PROJECTS, githubAccounts),
    ...(autoPlanIssues ? { autoPlanIssues } : {}),
    ...(stageBackfill ? { stageBackfill } : {}),
    ...(autoMerge ? { autoMerge: { policy: autoMerge,
      ...(remoteRepo ? { connection: createGitHubIssues(process.cwd(), autoMerge.repo, autoMerge.account,
        { remoteRepo, rulesAccount: autoMerge.rulesAccount }) } : {}) } } : {}),
    ...(codexAccounts ? { codexAccounts } : {}),
    ...(advanced ? { qualityModel: advanced } : {}),
    ...(remoteLan ? { remoteLan } : {}),
    ...(deviceIds.length ? { codeDevices: new Set(deviceIds) } : {}),
    ...(implementer !== undefined || reviewer !== undefined || extra ? { members: { implementer: implementer ?? "", reviewer: reviewer ?? "", additionalImplementers } } : {}),
    ...(repositories ? { repositories } : {}),
    ...(claimEnabled && githubRepo && !repositories ? {
      issueTracker: createGitHubIssues(process.cwd(), githubRepo, issueLogin, { remoteRepo }),
      memberTrackers: new Map(Object.entries(githubAccounts).map(([name, login]) => [name, createGitHubIssues(process.cwd(), githubRepo, login, { remoteRepo })])),
    } : {}),
    ...(hostName ? { hostName } : {}),
    ...(planPath || githubRepo ? { project: { ...(planPath ? { planPath } : {}), ...(githubRepo ? { githubRepo } : {}) } } : {}),
    ...(advanced && routine && advanced !== routine ? { dispatchAdapters: { routing: { advanced, routine } } } : {}),
  });
  server.listen(port, address, () => {
    const bound = server.address();
    if (bound && typeof bound !== "string") {
      process.stdout.write(`souflow 决策收件箱 http://${address}:${bound.port}（${live ? "Codex 会话" : "本地演示"}）\n`);
    }
  });
  process.once("SIGINT", () => server.close());
  process.once("SIGTERM", () => server.close());
}
