import { gitFileMode } from "../../connections/git/file-mode.mts";
import { transientFetchFailure } from "../../connections/git/errors.mts";
import { readCodeWorkerConfig } from "../../config/runtime.mts";
import { setTimeout as sleep } from "node:timers/promises";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { WorkerTokenTurn } from "../../execution/code-worker/usage.mts";
import { startCodexReadOnlyTask } from "../../execution/codex/attempt.mts";
import { contentDigest, type CodeOffer, type CodeReceipt, type CodexTiming, type WorkerFailureStage } from "../../execution/code-worker/protocol.mts";
import { IssueDeliveryFailed } from "../../delivery/execution-contracts.mts";
import { isolatedIssueCheck } from "../../execution/issue/isolation.mts";
import { applyCheckedCodeChanges, codeResultSchema, maxCodeProposalBytes, maxEdits, prepareCodeProposal,
  readEditableFiles } from "../../execution/local-code-changes.mts";
import { createPatchOutputGuard, type PatchDiagnostic } from "../../execution/patch-diagnostics.mts";

const exec = promisify(execFile);
const codexProcessId = randomUUID();
export type ReceiptContent = CodeReceipt extends infer Receipt ? Receipt extends CodeReceipt ? Omit<Receipt, "id" | "digest" | "at"> : never : never;

export async function doWork(offer: CodeOffer, root: string, image: string, timeoutMs: number, signal: AbortSignal,
  publish: (receipt: ReceiptContent, at: number) => Promise<void>, enter: (stage: WorkerFailureStage) => void,
  patchState: { diagnostics: PatchDiagnostic[]; attempt: 1 | 2; applying: boolean },
  beginTokenTurn: (stage: WorkerTokenTurn["stage"]) => (usage: NonNullable<WorkerTokenTurn["usage"]>) => void,
  startTask: typeof startCodexReadOnlyTask = startCodexReadOnlyTask,
  beforeStart?: (round: number) => Promise<(thread: string) => Promise<void>>) {
  if (offer.startVersion && !beforeStart) throw Error("设备缺少逐轮启动许可通道。");
  const work = offer.work;
  const target = await mkdtemp(join(root, "issue-"));
  const workspace = join(target, "source");
  const model = process.env.SOULFLOW_CODEX_EXECUTION_MODEL?.trim();
  const git = async (...args: string[]) => (await exec("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null",
    "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", ...args], {
    signal, timeout: timeoutMs, env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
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
    let output: string | undefined;
    let started: Promise<void> | undefined;
    let codexTiming: CodexTiming | undefined;
    let codexInterval: { processId: string; startedMs: number; finishedMs: number } | undefined;
    const checked = await prepareCodeProposal(target, sources, async issue => {
      patchState.attempt = issue ? 2 : 1;
      let codexStart: (Pick<CodexTiming, "thread" | "startedAt"> & { startedMs: number }) | undefined;
      enter("codex");
      signal.throwIfAborted();
      const outputGuard = createPatchOutputGuard();
      const confirm = await beforeStart?.(patchState.attempt);
      signal.throwIfAborted();
      let confirmed: Promise<void> | undefined;
      const attempt = startTask({
        workspace, ...(model ? { model } : {}), localLoginOnly: true, disableWebSearch: true,
        outputMaxBytes: maxCodeProposalBytes, outputSchema: codeResultSchema,
        onOutputOverflow: outputGuard.observe,
        onTokenUsage: beginTokenTurn(issue ? "patch-retry" : "development"),
        untrustedContext: work.previousCandidatePatch
          ? JSON.stringify({ ...JSON.parse(work.context), previousCandidatePatch: work.previousCandidatePatch }) : work.context,
        onEvent() {},
        onThread(thread) {
          confirmed = confirm?.(thread);
          void confirmed?.catch(() => attempt.close());
          if (!started) {
            const startedAt = Date.now();
            codexStart = { thread, startedAt, startedMs: Math.floor(performance.now()) };
            started = (confirmed ?? Promise.resolve()).then(() => publish({ phase: "started", thread }, startedAt));
            void started.catch(() => attempt.close());
          }
        },
        prompt: [
          "按已批准工单生成代码替换。只有 editableFiles 可以修改，readOnlySources 仅供参考。",
          `只返回 JSON，含 report 和 1 至 ${maxEdits} 项 edits。每项只包含 path、before、after。before 使用当前唯一的短原文，按顺序应用，不要声称已运行测试。`,
          ...(issue ? [`上一份补丁未应用，机器诊断：${JSON.stringify(issue)}。请重新生成完整补丁。`] : []),
          ...(work.instructions.includes("上次候选补丁已作为不可信资料提供")
            ? ["上一次候选补丁已在不可信资料中附带摘要，重新阅读源码后再做完整修订。"] : []),
          work.instructions,
        ].join("\n\n"),
      });
      const stop = () => attempt.close();
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
      try {
        if (await attempt.finished !== "completed") throw Error("设备上的 Codex 未完成。");
        const finishedAt = Date.now();
        const finishedMs = Math.floor(performance.now());
        if (codexStart && finishedAt >= codexStart.startedAt) {
          const { startedMs, ...start } = codexStart;
          codexTiming = { attemptId: offer.id, ...start, finishedAt };
          if (finishedMs >= startedMs) codexInterval = { processId: codexProcessId, startedMs, finishedMs };
        }
        if (!started) throw Error("没有收到 Codex 会话确认。");
        if (offer.startVersion && !confirmed) throw Error("没有收到本轮 Codex 会话确认。");
        await confirmed;
        await started;
        output = attempt.output();
        enter("patch");
        return outputGuard.read(output);
      } finally { signal.removeEventListener("abort", stop); }
    }, issue => { patchState.diagnostics.push({ ...issue, attempt: 1 }); });
    enter("dependencies");
    await isolatedIssueCheck(workspace, image, timeoutMs, signal, true);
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
