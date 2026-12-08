import { createCodexAdmission } from "../execution/codex/admission.mts";
import { startCodexQuestionAttempt, startCodexReadOnlyTask, type CodexAttempt } from "../execution/codex/attempt.mts";
import type { IssueUsage } from "./issue/usage.mts";

export function createLocalCodexRuntime(capacity: number, issueUsage?: IssueUsage) {
  const admission = createCodexAdmission(capacity);
  function startTracked<T extends CodexAttempt>(options: Parameters<typeof startCodexReadOnlyTask>[0], start: (input: typeof options) => T) {
    if (!issueUsage || !options.issueUsage) return start(options);
    return issueUsage.track(options.issueUsage, observe => start({ ...options, onTokenUsage(usage) {
      observe(usage);
      options.onTokenUsage?.(usage);
    } }));
  }
  return {
    snapshot: admission.snapshot,
    questions(start = startCodexQuestionAttempt) {
      return (options: Parameters<typeof startCodexQuestionAttempt>[0]) => {
        const task = admission.schedule(options.admissionGroup, () => startTracked(options, start));
        return { started: task.started, finished: task.finished, close: task.close,
          slot: { yield: task.yieldSlot, resume: task.resumeSlot, cancelResume: task.cancelResume },
          answerQuestions: (...args: Parameters<ReturnType<typeof startCodexQuestionAttempt>["answerQuestions"]>) =>
            task.attempt?.answerQuestions(...args) ?? false,
          output: () => task.attempt?.output() };
      };
    },
    readOnly(start = startCodexReadOnlyTask): typeof startCodexReadOnlyTask {
      return options => {
        const task = admission.schedule(options.admissionGroup, () => startTracked(options, start));
        return { started: task.started, finished: task.finished, close: task.close, output: () => task.attempt?.output() };
      };
    },
    close: admission.close,
  };
}
