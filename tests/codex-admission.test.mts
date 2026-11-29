import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { codexDeadline, createCodexAdmission } from "../src/execution/codex-admission.mts";
import type { CodexOutcome } from "../src/execution/codex-command-attempt.mts";
import { createLocalCodexRuntime } from "../src/workbench/local-codex-runtime.mts";
import { githubExecutionMode } from "../src/config/workbench.mts";

function controlledAttempt() {
  let finish!: (outcome: CodexOutcome) => void;
  const finished = new Promise<CodexOutcome>(resolve => { finish = resolve; });
  return { finished, finish, close: () => finish("interrupted") };
}

test("同一容量用于规划、执行和复核，另一对话获得下一个空位", async () => {
  const runtime = createLocalCodexRuntime(1);
  const planning = controlledAttempt();
  const issue = controlledAttempt();
  const review = controlledAttempt();
  const starts: string[] = [];
  const questions = runtime.questions(options => {
    starts.push(options.prompt);
    return { ...planning, output: () => "plan", answerQuestions: id => id === "request" };
  });
  const readOnly = runtime.readOnly(options => {
    starts.push(options.prompt);
    return { ...(options.prompt === "issue" ? issue : review), output: () => options.prompt };
  });
  const options = { workspace: ".", onEvent() {} };
  try {
    const plan = questions({ ...options, prompt: "plan", admissionGroup: "A" });
    assert.equal(plan.answerQuestions("request", {}), false);
    assert.equal(await plan.started, true);
    assert.equal(plan.answerQuestions("request", {}), true);
    const check = readOnly({ ...options, prompt: "review", admissionGroup: "A" });
    const work = readOnly({ ...options, prompt: "issue", admissionGroup: "B" });
    await setImmediate();
    assert.deepEqual(runtime.snapshot(), { capacity: 1, active: 1, queued: 2 });
    planning.finish("completed");
    assert.equal(await work.started, true);
    assert.deepEqual(starts, ["plan", "issue"]);
    issue.finish("completed");
    assert.equal(await check.started, true);
    assert.equal(await work.finished, "completed");
    assert.equal(work.output(), "issue");
    review.finish("completed");
    assert.equal(await check.finished, "completed");
    assert.deepEqual(runtime.snapshot(), { capacity: 1, active: 0, queued: 0 });
  } finally { runtime.close(); }
});

test("排队时间不计入执行超时，取消或关停不会启动已撤销的任务", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = createCodexAdmission(1);
  const old = controlledAttempt();
  const next = controlledAttempt();
  const current = queue.schedule("A", () => old);
  const cancelled = queue.schedule("A", () => assert.fail("撤销后启动"));
  const queued = queue.schedule("B", () => next);
  const cancelDeadline = codexDeadline(queued, 10);
  try {
    await current.started;
    cancelled.close();
    cancelled.close();
    assert.equal(await cancelled.finished, "interrupted");
    t.mock.timers.tick(50);
    assert.deepEqual(queue.snapshot(), { capacity: 1, active: 1, queued: 1 });
    current.close();
    assert.equal(await queued.started, true);
    t.mock.timers.tick(10);
    assert.equal(await queued.finished, "interrupted");
    const unstarted = queue.schedule("B", () => assert.fail("关闭后启动"));
    queue.close();
    assert.equal(await unstarted.started, false);
    assert.equal(await unstarted.finished, "interrupted");
    assert.equal(await queue.schedule(undefined, () => assert.fail()).finished, "interrupted");
  } finally {
    cancelDeadline();
    queue.close();
  }
});

test("启动失败后归还名额，后续任务仍可运行", async () => {
  const queue = createCodexAdmission(1);
  const broken = queue.schedule("A", () => { throw Error("启动失败"); });
  const next = queue.schedule("B", controlledAttempt);
  assert.equal(await broken.started, false);
  assert.equal(await broken.finished, "failed");
  assert.equal(await next.started, true);
  queue.close();
  assert.equal(await next.finished, "interrupted");
});

test("GitHub 设备执行保持自动选择，本机模式可独立配置", () => {
  assert.equal(githubExecutionMode({}), "auto");
  assert.equal(githubExecutionMode({ SOULFLOW_GITHUB_EXECUTION_MODE: "local" }), "local");
  assert.throws(() => githubExecutionMode({ SOULFLOW_GITHUB_EXECUTION_MODE: "unknown" }), /auto 或 local/);
});
