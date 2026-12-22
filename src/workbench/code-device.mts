import { randomUUID, X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import type { Checkpoint } from "../audit/contracts.mts";
import { openActivityStore } from "../audit/store.mts";
import { codeEditFileBytes, type CodeWorkerConfig, loadLocalEnv, readCodeWorkerConfig, runtimeInteger, runtimeSetting } from "../config/runtime.mts";
import { probeCodeDeviceLogin } from "../execution/code-worker/login.mts";
import { compactCodeFailure, readCodeOffer, readWorkerCapacity, withOfferLimits, workerDigest, workerId,
  workerProtocolVersion, modelStartRequest, type ModelStartReceipt, type CodeOffer, type CodeReceipt, type WorkerFailureStage } from "../execution/code-worker/protocol.mts";
import { readWorkerTokenTurns } from "../execution/code-worker/usage.mts";
import { IssueDeliveryFailed } from "../delivery/execution-contracts.mts";
import { lockWorkbench } from "./recovery.mts";
import { patchFailureDiagnostic, type PatchDiagnostic } from "../execution/patch-diagnostics.mts";
import { connector } from "./device/connector.mts";
import { doWork, type ReceiptContent } from "./device/execute.mts";
import { openDeviceJournal, type Pending } from "./device/journal.mts";

export class DeviceJobInterrupted extends Error {}

export function fitDeviceReceipt(receipt: CodeReceipt, instance: string, messageBytes: number): CodeReceipt {
  if (Buffer.byteLength(JSON.stringify({ instance, receipt })) <= messageBytes) return receipt;
  // 普通失败回执可精简，启动回执的成功响应却直接授予许可，不能换成另一种回执。
  if (receipt.phase === "start-request" || receipt.phase === "start-confirmed") throw Error("模型启动回执超过消息上限。");
  return compactCodeFailure(receipt);
}

export function openModelStartJournal(checkpoint: Checkpoint<ModelStartReceipt>, device: string, instance: string,
  publish: (job: Pending, receipt: ReceiptContent, at: number) => Promise<unknown>) {
  const process = randomUUID();
  const save = (receipt: ModelStartReceipt) => {
    if (!checkpoint.save(receipt.request, receipt)) throw Error("设备无法保存模型启动记录。");
  };
  return {
    async recover() {
      // 未决意图不可在新进程重放成许可；只有实际线程确证可补发给原派发对账。
      for (const receipt of checkpoint.load()) if (receipt.phase === "start-confirmed") {
        await publish(receipt, receipt, receipt.at).catch(error => {
          if (!(error instanceof DeviceJobInterrupted)) throw error;
        });
      }
    },
    beforeStart(offer: CodeOffer) {
      const version = offer.startVersion;
      if (!version) return;
      return async (round: number) => {
        const identity = { id: offer.id, digest: offer.digest, process, round, version };
        const request = modelStartRequest(device, instance, identity);
        const intent: ModelStartReceipt = { ...identity, request, at: Date.now(), phase: "start-request" };
        save(intent);
        await publish(intent, intent, intent.at);
        return async (thread: string) => {
          const confirmed: ModelStartReceipt = { ...intent, at: Date.now(), phase: "start-confirmed", thread };
          save(confirmed);
          await publish(confirmed, confirmed, confirmed.at);
        };
      };
    },
  };
}

function retryRejectedTerminal(receipt: Extract<CodeReceipt, { phase: "tested" | "failed" }>): CodeReceipt {
  const { id, digest, at, phase } = receipt;
  const tokenTurns = readWorkerTokenTurns(receipt.tokenTurns);
  const base = { id, digest, at, ...(tokenTurns ? { tokenTurns } : {}) };
  const droppedInvalidUsage = receipt.tokenTurns !== undefined && !tokenTurns;
  // 主机只在未受理回执时返回 422。保留同次派发和业务结果，先省略附加证据。
  if (phase === "tested" && (receipt.codexTiming || receipt.codexInterval || receipt.patchDiagnostics || droppedInvalidUsage)) {
    return { ...base, phase, output: receipt.output, patch: receipt.patch };
  }
  if (phase === "failed" && (receipt.patchDiagnostics || receipt.isolation || receipt.candidateDigest || receipt.candidateFiles
    || receipt.candidatePatch || receipt.candidatePatchDigest || droppedInvalidUsage)) {
    return { ...base, phase, ...(receipt.failureStage ? { failureStage: receipt.failureStage } : {}),
      ...(receipt.failureReason ? { failureReason: receipt.failureReason } : {}) };
  }
  return { ...base, phase: "interrupted" };
}

async function readEnrollment(configPath: string | undefined) {
  if (!configPath) throw Error("请通过 SOULFLOW_CODE_WORKER_ENROLLMENT_FILE 指定设备接入文件。");
  const file = resolve(configPath);
  const config = JSON.parse(await readFile(file, "utf8"));
  if (typeof config?.endpoint !== "string" || typeof config.id !== "string" ||
      typeof config.key !== "string" || typeof config.certificate !== "string") throw Error("设备接入文件无效。");
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.pathname !== "/" ||
      endpoint.search || endpoint.hash || !workerId.test(config.id) || !workerDigest.test(config.key)) throw Error("设备接入文件无效。");
  const certificate = new X509Certificate(config.certificate).toString();
  return { file, endpoint, id: config.id as string, key: config.key as string, certificate };
}

function readCapacity(limits: CodeWorkerConfig) {
  const repo = process.env.SOULFLOW_CODE_WORKER_REPO?.trim();
  const slots = runtimeInteger("SOULFLOW_CODE_WORKER_SLOTS", 1, limits.maxSlots);
  const capacity = readWorkerCapacity({ version: workerProtocolVersion, instance: randomUUID(), repo, slots, ready: false,
    modelStart: true,
    editFileBytes: codeEditFileBytes() }, limits.maxSlots);
  if (!capacity) throw Error("设备需配置仓库及有效并发设置。");
  return capacity;
}

async function selfCheck(configPath: string | undefined, limits: CodeWorkerConfig) {
  const enrollment = await readEnrollment(configPath).catch(() => undefined);
  process.stdout.write(enrollment ? "接入文件有效。\n" : "接入文件缺失、无法读取或格式无效。\n");
  const capacity = (() => {
    try { return readCapacity(limits); } catch { return undefined; }
  })();
  if (!capacity) process.stdout.write("请检查设备仓库及并发配置。\n");

  const [network, loggedIn] = await Promise.all([
    enrollment && capacity ? connector(enrollment.endpoint, enrollment, limits)("check", undefined,
      AbortSignal.timeout(limits.httpTimeoutMs)).catch(() => undefined) : undefined,
    probeCodeDeviceLogin(AbortSignal.timeout(limits.httpTimeoutMs)),
  ]);
  if (!enrollment || !capacity) process.stdout.write("设备 HTTPS 接入检查跳过，请先修正配置。\n");
  else if (!network) process.stdout.write("设备 HTTPS 接入失败，请检查网络、服务地址和证书。\n");
  else if (network.status !== 200) process.stdout.write(`设备 HTTPS 已响应，但接入失败（HTTP ${network.status}）。\n`);
  else process.stdout.write("设备 HTTPS 接入通过。\n");
  process.stdout.write(loggedIn ? "本机 Codex 已登录。\n" : "无法确认本机 Codex 登录，请检查 Codex 安装和 ChatGPT 登录。\n");
  if (!enrollment || network?.status !== 200 || !loggedIn) process.exitCode = 1;
}

async function main() {
  loadLocalEnv();
  const limits = readCodeWorkerConfig();
  const args = process.argv.slice(2);
  const check = args[0] === "--check";
  const fileArgs = check ? args.slice(1) : args;
  if (fileArgs.length > 1 || fileArgs[0]?.startsWith("--")) throw Error("设备启动参数无效。");
  const configPath = fileArgs[0] ?? runtimeSetting("SOULFLOW_CODE_WORKER_ENROLLMENT_FILE");
  if (check) { await selfCheck(configPath, limits); return; }
  const config = await readEnrollment(configPath);
  const capacity = readCapacity(limits);
  const { slots } = capacity;
  await chmod(config.file, 0o600);
  const image = process.env.SOULFLOW_GITHUB_CHECK_IMAGE?.trim();
  const timeoutMs = runtimeInteger("SOULFLOW_GITHUB_DELIVERY_TIMEOUT_MS", 1000, 3_600_000);
  const workspaceRoot = runtimeSetting("SOULFLOW_CODE_WORKER_ROOT");
  if (!image || !workspaceRoot) {
    throw Error("设备需配置仓库、隔离检查镜像及有效并发设置。");
  }
  const checkImage = image;
  const root = resolve(workspaceRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const database = join(root, `${config.id}.sqlite`);
  const closeLock = lockWorkbench(database);
  const stop = new AbortController();
  const halt = () => stop.abort();
  process.once("SIGTERM", halt);
  process.once("SIGINT", halt);
  try {
    const store = openActivityStore(database);
    try {
      const journal = openDeviceJournal(store.checkpoint("worker"), capacity.instance);
      const send = connector(config.endpoint, config, limits);
      const publish = async (job: Pending, detail: ReceiptContent, at = Date.now()) => {
        const base = { id: job.id, digest: job.digest, at };
        let receipt: CodeReceipt = { ...base, ...detail };
        const instance = journal.instance;
        if (receipt.phase === "tested") {
          // 消息空间不足时先省略比较证据，尽量保留单会话时间。
          if (receipt.codexInterval && Buffer.byteLength(JSON.stringify({ instance, receipt })) > limits.messageBytes) {
            const { codexInterval: _codexInterval, ...tested } = receipt;
            receipt = tested;
          }
          if (receipt.codexTiming && (receipt.codexTiming.finishedAt > at
            || Buffer.byteLength(JSON.stringify({ instance, receipt })) > limits.messageBytes)) {
            const { codexTiming: _codexTiming, codexInterval: _codexInterval, ...tested } = receipt;
            receipt = tested;
          }
        }
        // 超限是确定性失败，回报简短状态，避免在断线重试循环里反复发送。
        receipt = fitDeviceReceipt(receipt, instance, limits.messageBytes);
        while (!stop.signal.aborted) {
          const result = await send("receipt", { instance, receipt }, stop.signal).catch(() => undefined);
          if (result?.status === 200) return receipt.phase;
          if (result?.status === 410) throw new DeviceJobInterrupted("设备工单已中断。");
          if (result && result.status < 500) {
            process.stderr.write(`设备回执未受理（HTTP ${result.status}，阶段 ${receipt.phase}，派发 ${receipt.id}）。\n`);
            if (result.status === 422 && (receipt.phase === "failed" || receipt.phase === "tested")) {
              receipt = retryRejectedTerminal(receipt);
              continue;
            }
            throw Error("工作台拒绝设备回执。");
          }
          await sleep(limits.retryMs, undefined, { signal: stop.signal });
        }
        stop.signal.throwIfAborted();
      };
      const starts = openModelStartJournal(store.checkpoint<ModelStartReceipt>("model-starts"), config.id, journal.instance,
        publish);
      await starts.recover();
      // 进程重启后把遗留尝试交回主机核对。重新连接期间同一进程继续报告原任务。
      for (const job of journal.pending()) {
        await publish(job, { phase: "interrupted", ...(job.tokenTurns ? { tokenTurns: job.tokenTurns } : {}) }).catch(error => {
          if (!(error instanceof DeviceJobInterrupted)) throw error;
        });
        journal.remove(job.id);
      }
      const active = new Map<string, Promise<void>>();
      async function run(offer: CodeOffer, job: Pending, offersExcerpt: boolean) {
        let completed: ReceiptContent;
        const state: { failureStage: WorkerFailureStage } = { failureStage: "checkout" };
        const patchState = { diagnostics: [] as PatchDiagnostic[], attempt: 1 as 1 | 2, applying: false };
        await publish(offer, { phase: "accepted" });
        process.stdout.write(`已收到 GitHub #${offer.work.issue}。\n`);
        try {
          const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(timeoutMs)]);
          completed = await doWork(offer, root, checkImage, timeoutMs, deadline,
            async (detail, at) => { await publish(offer, detail, at); }, stage => { state.failureStage = stage; }, patchState,
            stage => journal.recordTokenTurn(job, stage), undefined, starts.beforeStart(offer), offersExcerpt ? async (signal, deliver) => {
              const result = await send("excerpt", { instance: journal.instance, id: offer.id, digest: offer.digest,
                round: patchState.attempt }, AbortSignal.any([deadline, signal]));
              if (!signal.aborted && !deadline.aborted && result.status === 200 && typeof result.excerpt === "string") {
                deliver(result.excerpt);
              }
            } : undefined);
        } catch (error) {
          stop.signal.throwIfAborted();
          if (state.failureStage === "patch") patchState.diagnostics.push(patchFailureDiagnostic(error, patchState.attempt, patchState.applying));
          completed = { phase: "failed", failureStage: state.failureStage,
            ...(patchState.diagnostics.length ? { patchDiagnostics: patchState.diagnostics } : {}),
            ...(error instanceof IssueDeliveryFailed && error.failure.isolation ? { isolation: error.failure.isolation } : {}),
            ...(error instanceof IssueDeliveryFailed && error.failure.candidateDigest
              ? { candidateDigest: error.failure.candidateDigest, candidateFiles: error.failure.candidateFiles } : {}),
            ...(error instanceof IssueDeliveryFailed && error.failure.candidatePatch
              ? { candidatePatch: error.failure.candidatePatch, candidatePatchDigest: error.failure.candidatePatchDigest } : {}) };
        }
        const phase = await publish(offer, { ...completed, ...(job.tokenTurns ? { tokenTurns: job.tokenTurns } : {}) });
        process.stdout.write(`GitHub #${offer.work.issue} ${phase === "tested" ? "本机检查已通过，结果已回传" : "未完成，已回报主机"}。\n`);
      }
      let connected = false;
      try {
        while (!stop.signal.aborted) {
          const loggedIn = await probeCodeDeviceLogin(AbortSignal.any([stop.signal, AbortSignal.timeout(limits.httpTimeoutMs)]));
          if (stop.signal.aborted) break;
          const ready = loggedIn && active.size < slots;
          const wait = new AbortController();
          const capacityReport = { ...capacity, version: workerProtocolVersion, instance: journal.instance, ready };
          const polling = send("wait", withOfferLimits(capacityReport, limits),
            AbortSignal.any([stop.signal, wait.signal])).catch(() => undefined);
          const result = ready ? await polling : await Promise.race([polling, ...active.values()]);
          if (!ready && !result) { wait.abort(); if (!stop.signal.aborted) await sleep(limits.retryMs, undefined, { signal: stop.signal }); continue; }
          if (!result || result.status >= 500 || result.status === 409) {
            connected = false;
            await sleep(limits.retryMs, undefined, { signal: stop.signal });
            continue;
          }
          if (result.status !== 200) throw Error("工作台拒绝代码设备接入。");
          if (!connected) process.stdout.write("已连到 souflow，等待调度器派单。\n");
          connected = true;
          if (!ready || result.offer === null) {
            if (!ready) await sleep(limits.retryMs, undefined, { signal: stop.signal });
            continue;
          }
          const offer = readCodeOffer(result.offer, limits);
          if (!offer || offer.work.repo.toLowerCase() !== capacity.repo) throw Error("设备收到无效或仓库不匹配的工单。");
          if (active.has(offer.id)) { await sleep(limits.retryMs, undefined, { signal: stop.signal }); continue; }
          const job = journal.register(offer);
          const task = run(offer, job, !!result.offersExcerpt).then(() => journal.remove(offer.id)).catch(error => {
            if (error instanceof DeviceJobInterrupted) journal.remove(offer.id);
            else if (!stop.signal.aborted) { process.exitCode = 1; halt(); }
          }).finally(() => { active.delete(offer.id); });
          active.set(offer.id, task);
        }
      } finally {
        halt();
        await Promise.allSettled(active.values());
      }
    } finally { store.close(); }
  } catch (error) {
    if (!stop.signal.aborted || !(error instanceof Error) || error.name !== "AbortError") throw error;
  } finally { closeLock(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main().catch(() => {
  process.stderr.write("代码设备未能继续。请检查接入文件、工作台许可和本机配置。\n");
  process.exitCode = 1;
});
