import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { startCodexReadOnlyTask, startCodexWorkspaceTask } from "../../execution/codex/attempt.mts";
import type { CodeOffer, CodexTiming, WorkerFailureStage } from "../../execution/code-worker/protocol.mts";
import { openNativeWorkspace } from "../../execution/code-worker/workspace.mts";
import { workspaceModelContext, workspacePrompt } from "../../execution/code-worker/model-input.mts";
import type { WorkerTokenTurn } from "../../execution/code-worker/usage.mts";
import { codeResultSchema, maxCodeProposalBytes, maxEdits, prepareCodeProposal,
  type readEditableFiles, type PatchIssue } from "../../execution/local-code-changes.mts";
import { createPatchOutputGuard, type PatchDiagnostic } from "../../execution/patch-diagnostics.mts";

const codexProcessId = randomUUID();

export { workspaceModelContext as deviceModelContext };

export async function prepareDeviceProposal(input: {
  offer: CodeOffer; target: string; workspace: string; sources: Awaited<ReturnType<typeof readEditableFiles>>;
  image: string; native: boolean; signal: AbortSignal;
  publish: (receipt: { phase: "started"; thread: string }, at: number) => Promise<void>;
  enter: (stage: WorkerFailureStage) => void;
  patchState: { diagnostics: PatchDiagnostic[]; attempt: 1 | 2; applying: boolean };
  beginTokenTurn: (stage: WorkerTokenTurn["stage"]) => (usage: NonNullable<WorkerTokenTurn["usage"]>) => void;
  startTask?: typeof startCodexReadOnlyTask;
  excerpt?: Parameters<typeof startCodexReadOnlyTask>[0]["excerpt"];
  beforeStart: ((round: number) => Promise<(thread: string) => Promise<void>>) | undefined;
}) {
  const { offer, target, workspace, sources, signal, publish, enter, patchState, beginTokenTurn,
    startTask = startCodexReadOnlyTask, beforeStart } = input;
  const work = offer.work;
  const model = process.env.SOULFLOW_CODEX_EXECUTION_MODEL?.trim();
  const native = input.native && await openNativeWorkspace(target, workspace, input.image, sources);
  const cwd = native ? await mkdtemp(join(target, "session-")) : workspace;
  let output: string | undefined;
  let started: Promise<void> | undefined;
  let codexTiming: CodexTiming | undefined;
  let codexInterval: { processId: string; startedMs: number; finishedMs: number } | undefined;
  async function generate(issue?: PatchIssue) {
    patchState.attempt = issue ? 2 : 1;
    let codexStart: (Pick<CodexTiming, "thread" | "startedAt"> & { startedMs: number }) | undefined;
    enter("codex");
    signal.throwIfAborted();
    const outputGuard = createPatchOutputGuard();
    const confirm = await beforeStart?.(patchState.attempt);
    signal.throwIfAborted();
    let confirmed: Promise<void> | undefined;
    const options: Parameters<typeof startTask>[0] = {
      workspace: cwd, ...(model ? { model } : {}), localLoginOnly: true, disableWebSearch: true,
      outputMaxBytes: maxCodeProposalBytes, ...(native ? {} : { outputSchema: codeResultSchema }),
      onOutputOverflow: outputGuard.observe,
      onTokenUsage: beginTokenTurn(issue ? "patch-retry" : "development"),
      untrustedContext: workspaceModelContext(work, native ? sources : undefined),
      excerpt: input.excerpt,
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
      prompt: native ? workspacePrompt(sources, work.instructions) : [
        "按已批准工单生成代码替换。只有 editableFiles 可以修改，readOnlySources 仅供参考。",
        `只返回 JSON，含 report 和 1 至 ${maxEdits} 项 edits。每项只包含 path、before、after。before 使用当前唯一的短原文，按顺序应用，不要声称已运行测试。`,
        ...(issue ? [`上一份补丁未应用，机器诊断：${JSON.stringify(issue)}。请重新生成完整补丁。`] : []),
        ...(work.instructions.includes("上次候选补丁已作为不可信资料提供")
          ? ["上一次候选补丁已在不可信资料中附带摘要，重新阅读源码后再做完整修订。"] : []),
        work.instructions,
      ].join("\n\n"),
    };
    const attempt = native ? startCodexWorkspaceTask(options, async (command, stopSignal) => {
      if (!started || (offer.startVersion && !confirmed)) throw Error("设备尚未确认本次执行。");
      await started;
      return native.run(command, AbortSignal.any([signal, stopSignal]));
    }) : startTask(options);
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
      enter("patch");
      signal.throwIfAborted();
      output = outputGuard.read(native ? undefined : attempt.output());
      return output;
    } finally { signal.removeEventListener("abort", stop); }
  }
  if (native) {
    await generate();
    return { ...await native.proposal(), codexTiming, codexInterval };
  }
  const checked = await prepareCodeProposal(target, sources, generate,
    issue => { patchState.diagnostics.push({ ...issue, attempt: 1 }); });
  return { checked, output, codexTiming, codexInterval };
}
