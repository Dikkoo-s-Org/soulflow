import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { openNativeWorkspace } from "../../src/execution/code-worker/workspace.mts";
import { readEditableFiles, verifyCodeProposal } from "../../src/execution/local-code-changes.mts";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";
import { createLocalCodexRuntime } from "../../src/workbench/local-codex-runtime.mts";

const image = process.env.SOULFLOW_TEST_NATIVE_IMAGE;
const file = "src/value.js";
const original = "module.exports = 2;";

async function prepare(target: string, name: string, container: string) {
  const dir = join(target, name);
  const root = join(dir, "source");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, ".git"));
  await writeFile(join(root, file), original);
  const sources = await readEditableFiles(root, [file]);
  const work = await openNativeWorkspace(dir, root, container, sources);
  return {
    workspace: await mkdtemp(join(dir, "empty-")), run: work.run,
    async check(expected: number, signal: AbortSignal) {
      const result = await work.run(`node -e "require('node:assert/strict').equal(require('./src/value.js'), ${expected})"`, signal);
      assert.match(result, /^exit=0/);
      const { output, checked } = await work.proposal();
      assert.deepEqual(await verifyCodeProposal(dir, sources, output), checked);
      assert.equal(await readFile(join(root, file), "utf8"), original);
    },
  };
}

test("[Issue #641] [AC-4] 两个原生开发会话在独立容器副本共享一个执行位", {
  skip: (!image || process.env.SOULFLOW_TEST_NATIVE_DEVELOPMENT !== "1") && "需要明确启用真实模型和隔离镜像",
  timeout: 240_000,
}, async t => {
  assert.ok(image);
  const target = await mkdtemp(join(tmpdir(), "souflow-native-dialogues-"));
  const runtime = createLocalCodexRuntime(1);
  const inbox = createCodexInbox(target, { limit: 1, answerMaxLength: 100 });
  t.signal.addEventListener("abort", () => { void inbox.close(); }, { once: true });
  t.after(async () => {
    await inbox.close();
    runtime.close();
    await rm(target, { recursive: true, force: true });
  });
  const a = await prepare(target, "A", image);
  const b = await prepare(target, "B", image);
  const threads: string[] = [];
  const onThread = (id: string) => { threads.push(id); };
  const start = (title: string, work: typeof a, goal: string) => inbox.startWorkspace(runtime, "fixture", title, {
    workspace: work.workspace, onThread, onModel: model => t.diagnostic(title + " " + model),
    onTokenUsage: counts => t.diagnostic(title + " " + JSON.stringify(counts)),
    prompt: "仅使用 workspace_shell 和原生提问。用 Node fs.writeFileSync 原地修改 src/value.js 的 CommonJS 导出值。" + goal,
  }, work.run);
  const first = start("A", a, "先改为 3 并读回，然后必须调用 ask_coordinator 询问最终值，选项标签只写 7 和 9。等答复后再改为选中的数值，检查后结束。");
  while (!inbox.snapshot().requests.length && inbox.snapshot().active) await sleep(100, undefined, { signal: t.signal });
  const card = inbox.snapshot().requests.find(item => item.attemptId === first.attemptId);
  if (!card) assert.fail("没有收到阻塞式提问，会话结果 " + await first.finished);
  assert.equal(card.status, "pending");
  assert.equal(runtime.snapshot().active, 0);
  await a.check(3, t.signal);
  const second = start("B", b, "直接改为 11，不需提问，检查后结束。");
  assert.equal(await second.finished, "completed");
  await b.check(11, t.signal);
  await a.check(3, t.signal);
  const [q] = card.questions;
  assert.ok(q);
  assert.deepEqual(q.options.map(option => option.label).sort(), ["7", "9"]);
  assert.equal(inbox.submit(card.id, { [q.id]: "9" }, "fixture"), 200);
  assert.equal(await first.finished, "completed");
  assert.equal(card.status, "closed");
  assert.equal(threads.length, 2);
  assert.equal(new Set(threads).size, 2);
  await a.check(9, t.signal);
  await b.check(11, t.signal);
});
