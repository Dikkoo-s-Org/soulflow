import { X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadLocalEnv, runtimeInteger } from "../config/runtime.mts";
import { auditThresholds as readAuditThresholds, dispatchConcurrency as readDispatchConcurrency,
  githubExecutionMode as readGitHubExecutionMode, inputLimits as readInputLimits, workbenchLimits } from "../config/workbench.mts";
import { createGitHubIssues, verifyGitHubRepositoryTransfer } from "../connections/github/tracker.mts";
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

export async function runWorkbenchCli(start: StartWorkbench, address: string) {
  loadLocalEnv();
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
  const issueDelivery = conversationDelivery && image ? {
    specs: new Map(),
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
  const server = start(undefined, live ? [process.cwd()] : undefined, auditPath, {
    limits, inputLimits, auditThresholds, dispatchConcurrency, githubExecutionMode: readGitHubExecutionMode(),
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
