import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { createLocalDispatch, type Run } from "../../src/execution/local-dispatch/batch.mts";
import type { IntakeBatch } from "../../src/execution/local-dispatch/intake.mts";
import { createLocalCodexRuntime } from "../../src/workbench/local-codex-runtime.mts";
import { createDispatchStatus } from "../../src/workbench/snapshot/dispatch.mts";

test("直接录入后独立放行 C，仅重试 A 的无效引用，验收 A 后 B 在重启后只执行一次", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-intake-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "repo");
  await mkdir(join(workspace, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", ...args], {
    encoding: "utf8",
  }).trim();
  git("init", "-q");
  const originals = { A: "export const a = 11;", B: "export const b = 22;", C: "export const c = 33;" };
  for (const id of ["A", "B", "C"] as const) await writeFile(join(workspace, "src", `${id}.mts`), `${originals[id]}\n`);
  git("add", "src");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const batch: IntakeBatch = { batchId: "intake-batch", owner: "implementer", revision: git("rev-parse", "HEAD"),
    tickets: ["A", "B", "C"].map(id => ({ id, files: [`src/${id}.mts`], dependsOn: id === "B" ? ["A"] : [],
      criteria: [{ id: `AC-${id}`, text: `验证工单 ${id}` }] })) };
  let stored: Run | undefined;
  let failStart = true;
  const executions: string[] = [];
  const reviews: string[] = [];
  const usage = { totalTokens: 125, inputTokens: 100, cachedInputTokens: 20, outputTokens: 25, reasoningOutputTokens: 5 };
  const monitor = createDispatchMonitor("fixture");
  const open = () => createLocalDispatch(workspace, 2, {
    monitor,
    artifactRoot: join(root, "artifacts"),
    store: { load: () => stored ? [structuredClone(stored)] : [], save(_id, run, event) {
      if (failStart && event?.kind === "dispatch.started") return false;
      stored = structuredClone(run);
      return true;
    } },
    intakeReviewer: async (packet, _signal, correction) => {
      const id = packet.ticket.id;
      reviews.push(id);
      const [ref, text] = Object.entries(packet.references)[0] ?? assert.fail("未读取固定源码");
      return JSON.stringify({ status: "pass", summary: `已复核工单 ${id}`,
        evidence: [{ ref, quote: id === "A" && !correction ? "这条引文并不存在于源码之中" : text.trim() }] });
    },
    execute(options) {
      const input = JSON.parse(options.prompt.split("\n").at(-1) ?? "") as { title: keyof typeof originals };
      const id = input.title;
      executions.push(id);
      const finished = Promise.resolve().then(() => {
        if (id === "C") options.onTokenUsage?.(usage);
        return "completed" as const;
      });
      return { finished, close() {},
        output: () => JSON.stringify({ report: `工单 ${id} 已运行`, edits: [{
          path: `src/${id}.mts`, before: originals[id], after: originals[id].replace(/\d+/, "999"),
        }] }) };
    },
  });
  async function waitUntil(condition: () => boolean) {
    for (let index = 0; index < 150; index++) {
      if (condition()) return;
      await delay(15);
    }
    assert.fail("工单未到达预期状态");
  }
  let dispatch = open();
  t.after(() => dispatch.close());
  const evidence = (id: string) => [{ criterion: `AC-${id}`, procedure: "运行固定的专项测试", expected: "测试退出码为零" }];
  const status = (id: string) => dispatch.intake.status("implementer", batch.batchId)?.find(job => job.id === id);
  assert.equal((await dispatch.intake.review(batch, "A", [])).status, 422);
  assert.equal(dispatch.intake.approve("implementer", batch.batchId, "A"), 409);
  assert.equal((await dispatch.intake.review(batch, "B", evidence("B"))).status, 200);
  assert.equal(dispatch.intake.approve("implementer", batch.batchId, "B"), 503);
  assert.equal(status("B")?.status, "awaiting-launch");
  assert.equal(stored?.jobs.find(job => job.id === "B")?.intake?.approved, true);
  await dispatch.close();
  failStart = false;
  dispatch = open();
  for (const id of ["B", "C"]) {
    if (id === "C") assert.equal((await dispatch.intake.review(batch, id, evidence(id))).status, 200);
    assert.equal(dispatch.intake.approve("implementer", batch.batchId, id), 200);
  }
  await waitUntil(() => status("C")?.status === "ready");
  assert.deepEqual(executions, ["C"]);
  assert.equal(status("A")?.status, "needs-evidence");
  assert.equal(status("B")?.status, "waiting-dependency");
  const localCodex = createLocalCodexRuntime(2);
  const board = () => createDispatchStatus({ dispatch, monitor, flows: { list: () => [] }, localCodex });
  const owner = { id: "implementer", label: "实施成员" } as const;
  const other = { ...owner, login: "second", label: "其他实施成员" };
  const ownerBoard = board()(owner);
  assert.equal(ownerBoard?.hosts[0]?.recent[0]?.ticketId, "C");
  const jobsWithUsage = ownerBoard?.jobs.filter(job => Object.hasOwn(job, "usage"));
  assert.deepEqual(jobsWithUsage?.map(job => [job.ticketId, job.usage]), [["C", usage]]);
  const otherBoard = board()(other);
  assert.deepEqual(otherBoard?.jobs, []);
  assert.deepEqual(otherBoard?.hosts.flatMap(host => [...host.active, ...host.recent]), []);
  const resultC = status("C")?.finding;
  assert.equal(dispatch.intake.status("second", batch.batchId), undefined);
  assert.equal(dispatch.intake.approve("second", batch.batchId, "C"), 409);
  assert.equal((await dispatch.intake.review(batch, "A", evidence("A"))).status, 200);
  assert.deepEqual(reviews, ["B", "C", "A", "A"]);
  assert.deepEqual(status("C")?.finding, resultC);
  assert.equal(dispatch.intake.approve("implementer", batch.batchId, "A"), 200);
  await waitUntil(() => status("A")?.status === "ready");
  assert.equal(status("B")?.status, "waiting-dependency");
  await dispatch.close();
  const savedJobsWithUsage = stored?.jobs.filter(job => Object.hasOwn(job, "usage"));
  assert.deepEqual(savedJobsWithUsage?.map(job => [job.id, job.usage]), [["C", usage]]);
  dispatch = open();
  const restoredBoard = board();
  assert.deepEqual(restoredBoard(owner)?.jobs.find(job => job.ticketId === "C")?.usage, usage);
  assert.deepEqual(restoredBoard(other)?.jobs, []);
  const pending = dispatch.reviews().find(item => item.job.id === "A") ?? assert.fail("前置验收卡丢失");
  assert.equal(await dispatch.review(pending.artifact.id, { review: "通过此版本" }, [], "implementer"), 409);
  assert.equal(await dispatch.review(pending.artifact.id, { review: "通过此版本" }, [], "reviewer"), 200);
  await waitUntil(() => status("B")?.status === "ready");
  const finishedJobs = restoredBoard(owner)?.jobs ?? assert.fail("重开后未读取到调度状态");
  assert.deepEqual(finishedJobs.filter(job => Object.hasOwn(job, "usage")).map(job => [job.ticketId, job.usage]), [["C", usage]]);
  assert.equal(dispatch.intake.approve("implementer", batch.batchId, "B"), 200);
  assert.deepEqual(executions, ["C", "A", "B"]);
  assert.deepEqual(reviews, ["B", "C", "A", "A"]);
});
