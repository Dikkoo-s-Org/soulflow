import { randomUUID } from "node:crypto";
import { startCodexWorkspaceConversation } from "../../execution/codex/attempt.mts";
import type { createLocalCodexRuntime } from "../local-codex-runtime.mts";

type Runtime = Pick<ReturnType<typeof createLocalCodexRuntime>, "questions">;
type Start = ReturnType<Runtime["questions"]>;
type Workspace = Parameters<typeof startCodexWorkspaceConversation>;

// 收件箱只记录公开任务标题。工作区、指令和工具由本机调用方绑定，不能由答复指定。
type Waiting = ((value: boolean) => void) | undefined;
export function workspaceStarter(begin: (title: string, binding: { owner: string; attemptId: string; start: Start; waiting: Waiting }) => number) {
  return (runtime: Runtime, owner: string, title: string, options: Omit<Workspace[0], "onEvent" | "answerMaxLength">,
    run: Workspace[1], waiting?: Waiting) => {
    if (!owner.trim() || !title.trim()) throw new Error("开发会话缺少负责人或标题");
    const schedule = runtime.questions(input => startCodexWorkspaceConversation(input, run));
    let task: ReturnType<Start> | undefined;
    const attemptId = randomUUID();
    const status = begin(title, { owner, attemptId, waiting, start(input) {
      task = schedule({ ...options, onEvent: input.onEvent,
        ...(input.answerMaxLength !== undefined ? { answerMaxLength: input.answerMaxLength } : {}),
        onThread(id) { input.onThread?.(id); options.onThread?.(id); },
        onModel(model) { input.onModel?.(model); options.onModel?.(model); },
        ...(input.onAccount || options.onAccount ? { onAccount(ref) { input.onAccount?.(ref); options.onAccount?.(ref); } } : {}),
      });
      return task;
    } });
    if (!task || status !== 200) throw new Error("开发会话未能启动");
    const { started, finished, close, output } = task;
    return { attemptId, started, finished, close, output };
  };
}
