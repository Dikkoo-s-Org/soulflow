import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createLocalDispatch, } from "../src/execution/local-dispatch.mts";
import { createLocalCodexRuntime } from "../src/workbench/local-codex-runtime.mts";
import { readyQualityFlow, } from "./fixtures/planning-quality.mts";
import { exec, guide, draft } from "./fixtures/local-dispatch.mts";

test("不同对话可以准备并执行各自的本机批次，同一对话仍互斥", { timeout: 8000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-parallel-flows-"));
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await mkdir(join(repo, "docs"));
  await writeFile(join(repo, guide), "归档验收资料");
  await git("add", "docs");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const [first, second] = await Promise.all([readyQualityFlow("核验一次提交"), readyQualityFlow("核验另一份报告")]);
  const runtime = createLocalCodexRuntime(2);
  const active = new Map<string, { workspace: string; finish: () => void }>();
  const dispatch = createLocalDispatch(repo, 2, {
    artifactRoot: join(repo, "artifacts"),
    split: runtime.questions(() => ({ finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify({ tickets: [draft[0]] }) })),
    execute: runtime.readOnly(options => {
      const { admissionGroup, workspace } = options;
      assert.ok(admissionGroup);
      let complete!: (outcome: "completed" | "interrupted") => void;
      const finished = new Promise<"completed" | "interrupted">(resolve => { complete = resolve; });
      active.set(admissionGroup, { workspace, finish: () => complete("completed") });
      return { finished, close: () => complete("interrupted"), output: () => JSON.stringify({ report: `已核对 ${guide}` }) };
    }),
  });
  t.after(async () => {
    runtime.close();
    await dispatch.close();
    await rm(repo, { recursive: true, force: true });
  });
  async function until(check: () => boolean) {
    for (let index = 0; index < 150; index++) {
      if (check()) return;
      await delay(10);
    }
    assert.fail(JSON.stringify(dispatch.list()));
  }
  assert.equal(dispatch.prepare(first), 200);
  assert.equal(dispatch.prepare(first, "code"), 409);
  assert.equal(dispatch.prepare(second), 200);
  await until(() => dispatch.list().every(run => run.status === "ready"));
  const [a, b] = dispatch.list();
  assert.ok(a && b);
  assert.equal(dispatch.start(first, a.id), 200);
  assert.equal(dispatch.start(first, a.id), 200);
  assert.equal(dispatch.start(second, b.id), 200);
  await until(() => active.size === 2);
  assert.deepEqual([...active.keys()].sort(), [first.id, second.id].sort());
  assert.equal(new Set([...active.values()].map(item => item.workspace)).size, 2);
  assert.deepEqual(runtime.snapshot(), { capacity: 2, active: 2, queued: 0 });
  for (const task of active.values()) task.finish();
  await until(() => dispatch.list().every(run => run.status === "finished"));
});
