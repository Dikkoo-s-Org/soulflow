import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createLocalDispatch, runLocalJobs } from "../../src/local-dispatch/batch.mts";
import { createLocalDispatchAttempts } from "../../src/local-dispatch/attempts.mts";
import { createLocalDispatchExecution } from "../../src/local-dispatch/execute.mts";
import { localRunStopped, type Run } from "../../src/local-dispatch/state.mts";
import { createCodexAdmission } from "../../src/execution/codex/admission.mts";
import type { CodexOutcome } from "../../src/execution/codex/attempt.mts";
import { applyLocalCodeChanges, readEditableFiles } from "../../src/execution/local-code-changes.mts";
import type { Flow } from "../../src/planning/conversation/flow.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { evidenceCatalog } from "../../src/local-dispatch/sources.mts";
import { exec, guide, draft } from "./fixtures.mts";

const acceptancePath = "docs/acceptance/report.json";
const frozenJson = '{"version":1}';

async function commitFixture(repo: string, ...paths: string[]) {
  await exec("git", ["-C", repo, "add", "--", ...paths]);
  await exec("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "fixture"]);
}

test("local catalog includes committed acceptance JSON as read-only evidence", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-catalog-test-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const linked = "docs/acceptance/linked.json";
  const outside = "docs/outside.json";
  const untracked = "docs/acceptance/untracked.json";
  const invalidName = "docs/acceptance/invalid name.json";
  const editable = "src/example.mts";
  await exec("git", ["-C", repo, "init", "-q"]);
  await mkdir(join(repo, "docs/acceptance"), { recursive: true });
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, acceptancePath), frozenJson);
  await symlink("report.json", join(repo, linked));
  await writeFile(join(repo, outside), frozenJson);
  await writeFile(join(repo, invalidName), frozenJson);
  await writeFile(join(repo, editable), "export const version = 1;\n");
  await commitFixture(repo, "docs", "src");
  await writeFile(join(repo, untracked), frozenJson);

  const revParse = (object: string) => execFileSync("git", ["-C", repo, "rev-parse", object], { encoding: "utf8" }).trim();
  const revision = revParse("HEAD");
  const local = await evidenceCatalog(repo, revision);
  const github = await evidenceCatalog(repo, revision, true);
  assert.equal(local.get(acceptancePath)?.blob, revParse(`${revision}:${acceptancePath}`));
  assert.equal(local.get(acceptancePath)?.editable, false);
  assert.equal(local.get(editable)?.editable, true);
  for (const path of [linked, outside, untracked, invalidName]) {
    assert.equal(local.has(path), false, path);
  }
  assert.equal(github.has(acceptancePath), false);
});

test("independent jobs overlap and a failed dependency blocks its successor", async () => {
  const jobs = draft.map(ticket => ({ ...ticket, status: "queued" as const }));
  const started: string[] = [];
  await runLocalJobs(jobs, 2, async job => {
    started.push(job.id);
    await delay(0);
    assert.deepEqual(started, ["T1", "T2"]);
    if (job.id === "T1") throw Error("fixture failure");
  });
  assert.deepEqual(jobs.map(job => job.status), ["failed", "ready", "blocked"]);
});

test("a ready successor starts while an independent job is still running", { timeout: 8000 }, async t => {
  const jobs: Parameters<typeof runLocalJobs>[0] = draft.map(ticket => ({
    ...ticket, dependsOn: ticket.id === "T3" ? ["T1"] : ticket.dependsOn, status: "queued",
  }));
  const gate = () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
  };
  const t1 = { started: gate(), finish: gate() };
  const t2 = { started: gate(), finish: gate() };
  const started: string[] = [];

  const dispatch = runLocalJobs(jobs, 2, async job => {
    started.push(job.id);
    if (job.id === "T3") return;
    const control = job.id === "T1" ? t1 : t2;
    control.started.release();
    await control.finish.wait;
  });
  t.after(async () => {
    t1.finish.release();
    t2.finish.release();
    await dispatch;
  });

  await Promise.all([t1.started.wait, t2.started.wait]);
  assert.deepEqual(started, ["T1", "T2"]);
  assert.deepEqual(jobs.map(job => job.status), ["running", "running", "queued"]);

  t1.finish.release();
  await setImmediate();
  assert.deepEqual(started, ["T1", "T2", "T3"]);
  assert.equal(jobs[0]?.status, "ready");
  assert.equal(typeof jobs[0]?.finishedAt, "number");
  assert.equal(jobs[1]?.status, "running");
  assert.equal(jobs[1]?.finishedAt, undefined);

  t2.finish.release();
  await dispatch;
  assert.deepEqual(jobs.map(job => job.status), ["ready", "ready", "ready"]);
  assert.ok(jobs.every(job => typeof job.startedAt === "number" && typeof job.finishedAt === "number"));
});

function executionFixture() {
  const flow: Flow = {
    id: "flow", title: "验收", prompt: "核验首版", status: "ready",
    source: { id: "flow/request", version: 1, kind: "request", upstream: [] },
    outputs: [
      { title: "需求澄清", artifacts: [{ id: "flow/requirements", version: 1, kind: "requirements", upstream: [],
        sections: [{ title: "验收条件", text: "版本报告\n依赖报告\n汇总报告" }] }] },
      { title: "开发文档", artifacts: [{ id: "flow/development-plan", version: 1, kind: "development-plan", upstream: [],
        sections: [{ title: "开发计划", text: "两项核验后汇总。" }] }] },
    ],
  };
  const terminal = (outcome: CodexOutcome = "completed") => ({ finished: Promise.resolve(outcome), close() {} });
  const routing = { routine: "fixture-sol", advanced: "fixture-astra" };
  const classified = draft.map(ticket => ({
    ...ticket,
    ...(ticket.id === "T1" ? { sources: [acceptancePath] } : {}),
    difficulty: ticket.id === "T2" ? "advanced" : "routine", routingReason: `核对 ${ticket.id} 的验收范围`,
  }));
  return { flow, terminal, routing, classified };
}

test("prepares without executing, rejects stale confirmation and reads only the pinned Git blobs", { timeout: 8000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-dispatch-test-"));
  const commit = () => commitFixture(repo, "docs");
  await exec("git", ["-C", repo, "init", "-q"]);
  await mkdir(join(repo, "docs/acceptance"), { recursive: true });
  await writeFile(join(repo, acceptancePath), frozenJson);
  await writeFile(join(repo, guide), "frozen evidence");
  await symlink(guide, join(repo, "docs", "linked.md"));
  await commit();
  let allowValid = false;
  const actualWorkspaces: string[] = [];
  const acceptanceReads: string[] = [];
  const { flow, terminal, routing, classified } = executionFixture();
  const monitor = createDispatchMonitor("测试机器");
  let snapshotsChecked = 0;
  const dispatch = createLocalDispatch(repo, 2, {
    routing, monitor,
    split(options) {
      assert.equal(options.disableWebSearch, true);
      assert.doesNotMatch(options.prompt, /docs\/linked\.md/);
      return { ...terminal(), answerQuestions() { return false; },
        output: () => JSON.stringify({ tickets: allowValid ? classified : [{ ...classified[0], sources: ["docs/linked.md"] }, ...classified.slice(1)] }) };
    },
    execute(options) {
      actualWorkspaces.push(options.workspace);
      const input = JSON.parse(options.prompt.split("\n\n").at(-1) ?? "{}");
      for (const entry of input.evidence) {
        if (entry.path === acceptancePath) acceptanceReads.push(entry.text);
        else assert.equal(entry.text, "frozen evidence");
      }
      assert.ok(options.model);
      options.onModel?.(options.model);
      const threadId = `thread-${actualWorkspaces.length}`;
      // 在真实派发回调前后读取，确保测试观察的是同一个会话。
      const before = monitor.snapshot().hosts[0]?.active.find(session => session.status === "connecting");
      assert.ok(before);
      const readSession = () => monitor.snapshot().hosts[0]?.active.find(session => session.id === before.id);
      options.onThread?.(threadId);
      const after = readSession();
      assert.ok(after);
      assert.equal(before.status, "connecting");
      assert.equal(before.threadId, undefined);
      assert.equal(after.status, "running");
      assert.equal(after.threadId, threadId);
      after.status = "connecting";
      assert.equal(readSession()?.status, "running");
      snapshotsChecked++;
      const names = [...input.evidence.map((item: { path: string }) => item.path), ...input.previousReports.map((item: { id: string }) => item.id)];
      return { ...terminal(), output: () => JSON.stringify({ report: `核验 ${names.join(" ")}` }) };
    },
  });
  t.after(async () => {
    await dispatch.close();
    for (const run of dispatch.list()) {
      if (run.directory) await rm(run.directory, { recursive: true, force: true });
    }
    await rm(repo, { recursive: true, force: true });
  });
  type Batch = ReturnType<typeof dispatch.list>[number];
  const waitFor = async (matches: (run: Batch) => boolean) => {
    for (let round = 0; round < 100; round++) {
      const run = dispatch.list().find(matches);
      if (run) return run;
      await delay(20);
    }
    throw Error("等待本地派发状态超时");
  };
  const waitForResult = (id: string) => waitFor(run => run.id === id && !["preparing", "running"].includes(run.status));
  const prepare = async () => {
    const existingIds = new Set(dispatch.list().map(run => run.id));
    assert.equal(dispatch.prepare(flow), 200);
    const added = await waitFor(run => !existingIds.has(run.id));
    return waitForResult(added.id);
  };
  const rejected = await prepare();
  assert.equal(rejected.status, "failed");
  assert.equal(actualWorkspaces.length, 0);
  allowValid = true;
  const ready = await prepare();
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.jobs.map(job => job.modelRoute?.requestedModel), ["fixture-sol", "fixture-astra", "fixture-sol"]);
  assert.notEqual(ready.id, rejected.id);
  assert.equal(dispatch.start(flow, rejected.id), 409);
  const updatedPlan = structuredClone(flow);
  const documentOutput = updatedPlan.outputs[1];
  assert.ok(documentOutput?.artifacts[0]);
  updatedPlan.outputs[1] = { ...documentOutput, artifacts: [{ ...documentOutput.artifacts[0], version: 2 }] };
  assert.equal(dispatch.start(updatedPlan, ready.id), 409);
  assert.equal(actualWorkspaces.length, 0);
  await writeFile(join(repo, acceptancePath), '{"version":2}');
  await writeFile(join(repo, guide), "later evidence");
  await commit();
  assert.equal(dispatch.start(flow, ready.id), 200);
  assert.equal(dispatch.start(flow, ready.id), 200);
  const done = await waitForResult(ready.id);
  assert.equal(done.status, "finished");
  assert.deepEqual(acceptanceReads, [frozenJson]);
  assert.equal(actualWorkspaces.length, 3);
  assert.equal(snapshotsChecked, actualWorkspaces.length);
  assert.equal(new Set(actualWorkspaces).size, 3);
  assert.equal(new Set(done.jobs.map(job => job.threadId)).size, 3);
  assert.deepEqual(done.jobs.map(job => job.model), ["fixture-sol", "fixture-astra", "fixture-sol"]);
  const host = monitor.snapshot().hosts[0];
  assert.ok(host);
  assert.equal(host.name, "测试机器");
  assert.deepEqual(host.active, []);
  for (const job of done.jobs) {
    const session: (typeof host.recent)[number] | undefined = host.recent.find(item => item.ticketId === job.id);
    assert.ok(session);
    assert.equal(session.batchId, done.id);
    assert.equal(session.flowId, flow.id);
    assert.equal(session.planVersion, 1);
    assert.equal(session.threadId, job.threadId);
    assert.equal(session.model, job.model);
    assert.equal(session.status, "completed");
    assert.ok(session.connectedAt && session.finishedAt && session.finishedAt >= session.connectedAt);
  }
  assert.equal(JSON.parse(await readFile(join(done.directory ?? "", "run.json"), "utf8")).status, "finished");
});

test("local code jobs distinguish deadlines and missing output and release their execution slot", { timeout: 15000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-code-deadline-test-"));
  const { flow, terminal, routing, classified } = executionFixture();
  const editable = "src/example.mts";
  const original = "export const version = 1;\n";
  const edit = { path: editable, before: original, after: "export const version = 2;\n" };
  const invalidEdits = [{ ...edit, before: "missing anchor" }];
  const attempts = createLocalDispatchAttempts();
  const admission = createCodexAdmission(1);
  const controller = new AbortController();
  const monitor = createDispatchMonitor("测试机器");
  const batches = createLocalDispatch(repo, 1, {
    routing,
    split() {
      return { ...terminal(), answerQuestions() { return false; }, output: () => JSON.stringify({ tickets: classified }) };
    },
  });
  t.after(async () => {
    controller.abort();
    attempts.close();
    admission.close();
    await batches.close();
    await rm(repo, { recursive: true, force: true });
  });
  await exec("git", ["-C", repo, "init", "-q"]);
  await mkdir(join(repo, "docs/acceptance"), { recursive: true });
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, acceptancePath), frozenJson);
  await writeFile(join(repo, guide), "frozen evidence");
  await writeFile(join(repo, editable), original);
  await commitFixture(repo, "docs", "src");

  assert.equal(batches.prepare(flow), 200);
  for (let round = 0; round < 100 && !batches.list().some(run => run.status === "ready"); round++) {
    await delay(20);
  }
  const ready = batches.list().find(run => run.status === "ready");
  assert.ok(ready?.revision);
  const prepared = ready;
  const firstJob = prepared.jobs[0];
  assert.ok(firstJob);
  const ticket = firstJob;
  const newJob = (): Run["jobs"][number] => ({
    ...ticket, status: "queued", dependsOn: [], sources: [guide], editPaths: [editable],
  });
  // 对照调度器原有的失败处理，避免把其默认文案固定在执行层测试中。
  async function originalFailure(message: string) {
    const job = newJob();
    await runLocalJobs([job], 1, async () => { throw Error(message); });
    assert.equal(job.status, "failed");
    return job.error;
  }
  const failedError = await originalFailure("本机 Codex 未正常完成工单。");
  const invalidReportError = await originalFailure("未收到包含所需内容的报告。");
  const files = await readEditableFiles(repo, [editable]);
  let patchError: string | undefined;
  await assert.rejects(applyLocalCodeChanges(repo, repo, files, invalidEdits), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /^(未收到|改动|工作区内容)/);
    patchError = error.message;
    return true;
  });
  assert.ok(patchError);

  const timeoutMs = 40;
  const previousTimeout = process.env.SOULFLOW_CODEX_TASK_TIMEOUT_MS;
  t.after(() => {
    if (previousTimeout === undefined) delete process.env.SOULFLOW_CODEX_TASK_TIMEOUT_MS;
    else process.env.SOULFLOW_CODEX_TASK_TIMEOUT_MS = previousTimeout;
    assert.equal(process.env.SOULFLOW_CODEX_TASK_TIMEOUT_MS, previousTimeout);
  });
  process.env.SOULFLOW_CODEX_TASK_TIMEOUT_MS = String(timeoutMs);

  const replies = {
    timeout: undefined,
    missing: undefined,
    overflow: undefined,
    missingAfterOverflow: undefined,
    success: JSON.stringify({ report: "更新版本。", edits: [edit] }),
    failed: undefined,
    reconciliation: undefined,
    invalid: "{",
    invalidReport: JSON.stringify({ report: " ", edits: [edit] }),
    invalidPatch: JSON.stringify({ report: "校验补丁。", edits: invalidEdits }),
    cancelled: undefined,
  };
  type Scenario = keyof typeof replies;
  let scenario: Scenario = "timeout";
  const calls: { scenario: Scenario; closes: number }[] = [];
  const saved = new Map<string, Run>();
  const dispatch = createLocalDispatchExecution({
    workspace: repo, concurrency: 1, artifactRoot: join(repo, "artifacts"), monitor,
    codexAccounts: undefined, signal: controller.signal, persistent: false,
    async reviewChanged() {}, result: attempts.run,
    save(run, event) {
      if (event?.kind === "dispatch.finished") saved.set(run.id, structuredClone(run));
      return true;
    },
    execute(options) {
      const current = scenario;
      const call = { scenario: current, closes: 0 };
      calls.push(call);
      const scheduled = admission.schedule(options.admissionGroup, () => {
        if (current === "timeout" || current === "cancelled") {
          let settle!: (outcome: CodexOutcome) => void;
          const finished = new Promise<CodexOutcome>(resolve => { settle = resolve; });
          if (current === "cancelled") queueMicrotask(() => {
            controller.abort();
            attempts.close();
          });
          // 只有 close 才结算，超时和普通失败故意使用相同终态。
          return { finished, close() { settle(current === "cancelled" ? "interrupted" : "failed"); } };
        }
        return terminal(current === "failed" ? "failed" : current === "reconciliation" ? "needs-reconciliation" : "completed");
      });
      if (current === "overflow" || current === "missingAfterOverflow") options.onOutputOverflow?.(17_000);
      if (current === "missingAfterOverflow") options.onOutputOverflow?.(undefined);
      return {
        started: scheduled.started, finished: scheduled.finished, output: () => replies[current],
        close() { call.closes++; scheduled.close(); },
      };
    },
  });

  const expectedCalls: typeof calls = [];
  async function check(current: Scenario, expectedError?: string) {
    scenario = current;
    const run: Run = {
      ...prepared, id: `code-${calls.length}`, kind: "code", status: "running", jobs: [newJob()],
    };
    expectedCalls.push({ scenario: current, closes: current === "timeout" || current === "cancelled" ? 1 : 0 });
    await dispatch(run, flow.title);
    const done = saved.get(run.id);
    assert.ok(done?.directory, current);
    const job = done.jobs.find(item => item.id === ticket.id);
    assert.ok(job, current);
    assert.equal(done.status, current === "success" ? "finished" : "failed", current);
    assert.equal(job.status, current === "success" ? "ready" : "failed", current);
    assert.equal(job.error, expectedError, current);
    if (current === "success") assert.ok(job.artifact);
    if (current === "cancelled") assert.equal(done.error, localRunStopped);
    const persisted: Run = JSON.parse(await readFile(join(done.directory, "run.json"), "utf8"));
    const persistedJob = persisted.jobs.find(item => item.id === job.id);
    assert.ok(persistedJob);
    assert.equal(persistedJob.status, job.status);
    assert.equal(persistedJob.error, job.error);
    assert.deepEqual(admission.snapshot(), { capacity: 1, active: 0, queued: 0 });
    assert.deepEqual(monitor.snapshot().hosts[0]?.active, []);
    assert.deepEqual(calls, expectedCalls, current);
  }

  await check("timeout", "本地代码工单执行超时。");
  await check("success");
  await check("missing", "本地代码工单未返回产物。");
  await check("overflow", "本地代码工单输出超过长度限制。");
  await check("missingAfterOverflow", "本地代码工单未返回产物。");
  await check("success");
  await check("failed", failedError);
  await check("reconciliation", failedError);
  await check("invalid", invalidReportError);
  await check("invalidReport", invalidReportError);
  await check("invalidPatch", patchError);
  await check("cancelled", failedError);
  await delay(timeoutMs * 2);
  assert.deepEqual(calls, expectedCalls, "截止计时器不得迟到关闭已结束的尝试");
  attempts.close();
  assert.deepEqual(calls, expectedCalls, "已结束的尝试应从活动集合移除");
});
