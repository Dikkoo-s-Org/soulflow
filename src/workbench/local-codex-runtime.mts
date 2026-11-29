import { createCodexAdmission } from "../execution/codex-admission.mts";
import { startCodexQuestionAttempt, startCodexReadOnlyTask } from "../execution/codex-command-attempt.mts";

export function createLocalCodexRuntime(capacity: number) {
  const admission = createCodexAdmission(capacity);
  return {
    snapshot: admission.snapshot,
    questions(start = startCodexQuestionAttempt): typeof startCodexQuestionAttempt {
      return options => {
        const task = admission.schedule(options.admissionGroup, () => start(options));
        return { started: task.started, finished: task.finished, close: task.close,
          answerQuestions: (id, input) => task.attempt?.answerQuestions(id, input) ?? false,
          output: () => task.attempt?.output() };
      };
    },
    readOnly(start = startCodexReadOnlyTask): typeof startCodexReadOnlyTask {
      return options => {
        const task = admission.schedule(options.admissionGroup, () => start(options));
        return { started: task.started, finished: task.finished, close: task.close, output: () => task.attempt?.output() };
      };
    },
    close: admission.close,
  };
}
