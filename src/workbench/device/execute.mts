import { gitFileMode } from "../../connections/git/file-mode.mts";
import { transientFetchFailure } from "../../connections/git/errors.mts";
import { readCodeWorkerConfig } from "../../config/runtime.mts";
import { setTimeout as sleep } from "node:timers/promises";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { WorkerTokenTurn } from "../../execution/code-worker/usage.mts";
import { startCodexReadOnlyTask } from "../../execution/codex/attempt.mts";
import { nativeEnabled } from "../../execution/code-worker/workspace.mts";
import { contentDigest, type CodeOffer, type CodeReceipt, type WorkerFailureStage } from "../../execution/code-worker/protocol.mts";
import { IssueDeliveryFailed } from "../../delivery/execution-contracts.mts";
import { isolatedIssueCheck } from "../../execution/issue/isolation.mts";
import { applyCheckedCodeChanges, readEditableFiles } from "../../execution/local-code-changes.mts";
import type { PatchDiagnostic } from "../../execution/patch-diagnostics.mts";
import { prepareDeviceProposal } from "./proposal.mts";

const exec = promisify(execFile);
export type ReceiptContent = CodeReceipt extends infer Receipt ? Receipt extends CodeReceipt ? Omit<Receipt, "id" | "digest" | "at"> : never : never;

export async function doWork(offer: CodeOffer, root: string, image: string, timeoutMs: number, signal: AbortSignal,
  publish: (receipt: ReceiptContent, at: number) => Promise<void>, enter: (stage: WorkerFailureStage) => void,
  patchState: { diagnostics: PatchDiagnostic[]; attempt: 1 | 2; applying: boolean },
  beginTokenTurn: (stage: WorkerTokenTurn["stage"]) => (usage: NonNullable<WorkerTokenTurn["usage"]>) => void,
  startTask: typeof startCodexReadOnlyTask = startCodexReadOnlyTask,
  beforeStart?: (round: number) => Promise<(thread: string) => Promise<void>>,
  excerpt?: Parameters<typeof startCodexReadOnlyTask>[0]["excerpt"]) {
  if (offer.startVersion && !beforeStart) throw Error("设备缺少逐轮启动许可通道。");
  const work = offer.work;
  const target = await mkdtemp(join(root, "issue-"));
  const workspace = join(target, "source");
  const native = nativeEnabled(work);
  // 原生模式允许模型查看固定提交的完整公开源码，匿名拉取，隔离宿主 Git 配置和登录凭据。
  const gitEnv = native ? { PATH: process.env.PATH, HOME: target, GIT_ALLOW_PROTOCOL: "https" } : process.env;
  const git = async (...args: string[]) => (await exec("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null",
    "-c", "credential.helper=", ...(native ? [] : ["-c", "credential.helper=!gh auth git-credential"]), ...args], {
    signal, timeout: timeoutMs, env: { ...gitEnv, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
  try {
    await mkdir(workspace, { mode: 0o700 });
    await git("init", "--quiet");
    const fetchRevision = () => git("fetch", "--no-tags", "--no-recurse-submodules", "--depth=1", `https://github.com/${work.repo}.git`, work.revision);
    try {
      await fetchRevision();
    } catch (error) {
      // 沿用设备传入的总截止信号和原派发，只补取一次同一提交，不重放会话或发布。
      signal.throwIfAborted();
      if (!transientFetchFailure(error)) throw error;
      await sleep(readCodeWorkerConfig().retryMs, undefined, { signal });
      await fetchRevision();
    }
    await git("switch", "--detach", "FETCH_HEAD");
    if (await git("rev-parse", "HEAD") !== work.revision) throw Error("设备签出的提交与工单不同。");
    const sources = await readEditableFiles(workspace, work.files.map(file => file.path));
    for (const { path, sha256, bytes } of work.files) {
      const source = sources.get(path);
      if (!source || contentDigest(source.content) !== sha256 || (bytes !== undefined && Buffer.byteLength(source.content) !== bytes)) {
        throw Error("设备签出的文件与工单不同。");
      }
    }
    async function install() {
      enter("dependencies");
      await isolatedIssueCheck(workspace, image, timeoutMs, signal, true);
    }
    if (native) await install();
    const { checked, output, codexTiming, codexInterval } = await prepareDeviceProposal({
      offer, target, workspace, sources, image, native, signal, publish, enter, patchState,
      beginTokenTurn, startTask, beforeStart, excerpt,
    });
    if (!native) await install();
    enter("patch");
    patchState.applying = true;
    const applied = await applyCheckedCodeChanges(target, workspace, sources, checked);
    enter("tests");
    try {
      // 断言只能归因于实际补丁；类型和 lint 诊断仍覆盖全部获批文件。
      await isolatedIssueCheck(workspace, image, timeoutMs, signal, false, false,
        { revision: work.revision, approvedFiles: checked.changes.map(file => file.path) },
        work.files.map(file => file.path));
    } catch (error) {
      if (error instanceof IssueDeliveryFailed && error.failure.isolation) {
        const candidateFiles = checked.changes.map(file => ({ path: file.path, before: file.before, after: file.after,
          mode: gitFileMode(file.mode) }));
        const candidatePatch = await readFile(applied.patchPath, "utf8");
        return { phase: "failed", failureStage: "tests", isolation: error.failure.isolation,
          candidateDigest: contentDigest(JSON.stringify(candidateFiles)), candidateFiles,
          candidatePatch, candidatePatchDigest: applied.patchSha256,
          ...(patchState.diagnostics.length ? { patchDiagnostics: patchState.diagnostics } : {}) } as const;
      }
      throw error;
    }
    if (output === undefined) throw Error("设备未生成补丁。");
    return { phase: "tested", output, patch: contentDigest(JSON.stringify(checked.changes)),
      ...(patchState.diagnostics.length ? { patchDiagnostics: patchState.diagnostics } : {}),
      // 自动重跑会产生另一场会话，只有首场补丁直接通过时才能附上单场时点。
      ...(patchState.attempt === 1 && codexTiming ? { codexTiming, ...(codexInterval ? { codexInterval } : {}) } : {}) } as const;
  } finally {
    await rm(target, { recursive: true, force: true });
  }
}
