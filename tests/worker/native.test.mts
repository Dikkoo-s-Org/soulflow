import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startCodexWorkspaceTask } from "../../src/execution/codex/attempt.mts";
import { readEditableFiles, prepareCodeProposal } from "../../src/execution/local-code-changes.mts";
import { nativeEnabled, openNativeWorkspace } from "../../src/execution/code-worker/workspace.mts";
import { isolatedIssueCheck } from "../../src/execution/issue/isolation.mts";
import { deviceModelContext } from "../../src/workbench/device/proposal.mts";

test("[AC-2] [Issue #604] 设备按仓库、工单和固定提交选择原生模式", () => {
  const work = { repo: "org/name", issue: 9, revision: "a".repeat(40) };
  const selected = `org/name#9@${work.revision}`;
  assert.equal(nativeEnabled(work, {}), false);
  assert.equal(nativeEnabled(work, { SOULFLOW_NATIVE_CODEX_TARGET: selected }), true);
  for (const other of [`${selected}0`, "org/name#9@*", selected.slice(0, -1), selected.replace("9", "8"), selected.replace("org", "other")]) {
    assert.equal(nativeEnabled(work, { SOULFLOW_NATIVE_CODEX_TARGET: other }), false);
  }
});

test("[AC-1] [Issue #606] 同一设备可接多张原生工单，仓库、编号、提交不可交叉匹配", () => {
  const first = { repo: "org/project", issue: 9, revision: "a".repeat(40) };
  const next = { ...first, issue: 12, revision: "b".repeat(40) };
  const env = { SOULFLOW_NATIVE_CODEX_TARGET: `org/project#9@${first.revision},org/project#12@${next.revision}` };
  assert.equal(nativeEnabled(first, env), true);
  assert.equal(nativeEnabled(next, env), true);
  for (const wrong of [{ ...first, revision: next.revision }, { ...next, issue: 9 }, { ...first, issue: 19 },
    { ...first, repo: "other/project" }, { ...next, repo: "Org/project" }]) {
    assert.equal(nativeEnabled(wrong, env), false);
  }
  assert.equal(nativeEnabled(next, { SOULFLOW_NATIVE_CODEX_TARGET: `org/project#9@${first.revision},org/project#*@*` }), false);
});

test("[AC-2] [Issue #606] 仅省去已挂载的同版源码，保留参考、续修和未知字段，补丁仍用完整上下文", () => {
  const path = "src/sample.mts", text = "export const value = 42;\n";
  const sources = new Map([[path, { content: text, mode: 0o644 }]]);
  const evidence = { readOnlySources: { "README.md": "contract" }, sourceHandoff: { version: 1 },
    previousFailureDiagnostics: [{ line: 4 }], regressionCheck: { issue: 5 }, extra: "保留" };
  const context = JSON.stringify({ editableFiles: [{ path, text }], ...evidence });
  const previousCandidatePatch = { patch: "diff --git a/src/sample.mts b/src/sample.mts", sha256: "a".repeat(64) };
  assert.equal(deviceModelContext({ context }), context);
  assert.deepEqual(JSON.parse(deviceModelContext({ context }, sources)), evidence);
  const embedded = JSON.stringify({ ...JSON.parse(context), previousCandidatePatch });
  assert.deepEqual(JSON.parse(deviceModelContext({ context: embedded }, sources)),
    { ...evidence, previousCandidatePatch });
  assert.deepEqual(JSON.parse(deviceModelContext({ context, previousCandidatePatch }, sources)),
    { ...evidence, previousCandidatePatch });
  assert.deepEqual(JSON.parse(deviceModelContext({ context, previousCandidatePatch })),
    { ...JSON.parse(context), previousCandidatePatch });
  assert.throws(() => deviceModelContext({ context: "无效", previousCandidatePatch }), /上次候选补丁/);
  for (const raw of ["资料", "null", "[]", context.replace("42", "43"), context.replace(path, "src/other.mts"),
    JSON.stringify({ editableFiles: [{ path, text, note: "不同来源" }] }), context.replace("{", '{"editableFiles":[],')]) {
    assert.equal(deviceModelContext({ context: raw }, sources), raw);
  }
});

const image = process.env.SOULFLOW_TEST_NATIVE_IMAGE;
test("[AC-2] [Issue #604] Docker 连接丢失时不能把仍在写入的进程当成普通测试失败", async t => {
  if (process.getuid) t.mock.method(process as { getuid(): number }, "getuid", () => 1000);
  const root = await mkdtemp(join(tmpdir(), "souflow-native-disconnect-"));
  const path = process.env.PATH;
  t.after(async () => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, "source"));
  await writeFile(join(root, "docker"), `#!/bin/sh
case "$1" in
  create) exit 0 ;;
  start) exit 1 ;;
  ps) echo running ;;
  rm) echo cleaned > "$(dirname "$0")/receipt" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  process.env.PATH = root + ":" + path;
  const workspace = await openNativeWorkspace(root, join(root, "source"), "fixture", new Map());
  await assert.rejects(workspace.run("ignored", t.signal), /隔离命令中断/);
  assert.equal(await readFile(join(root, "receipt"), "utf8"), "cleaned\n");
});

test("[AC-1][AC-2] [Issue #604] 仅授权文件副本跨命令保留，失败后能修正并独立提取",
  { skip: !image && "需要本机隔离检查镜像" }, async t => {
    assert.ok(image);
    const target = await mkdtemp(join(tmpdir(), "souflow-native-test-"));
    t.after(() => rm(target, { recursive: true, force: true }));
    const root = join(target, "source");
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(root, "src"));
    await writeFile(join(root, ".git", "config"), "private");
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { check: "node proxies.js" } }));
    await writeFile(join(root, "proxies.js"),
      "process.exit(Object.entries(process.env).some(([k,v]) => /^(https?|ftp|all|no)_proxy$/i.test(k) && v) ? 1 : 0);");
    await isolatedIssueCheck(root, image, 30_000, t.signal, false);
    const path = "src/sample.js";
    await writeFile(join(root, path), "process.exit(1);");
    const sources = await readEditableFiles(root, [path]);
    const workspace = await openNativeWorkspace(target, root, image, sources);
    await assert.rejects(prepareCodeProposal(target, sources, async () => workspace.proposal()), /有效的代码改动/);
    assert.match(await workspace.run("node src/sample.js", t.signal), /exit=1/);
    assert.match(await workspace.run("echo bad > package.json", t.signal), /exit=[1-9]/);
    const isolated = "test ! -r .git/config && test ! -S /var/run/docker.sock && "
      + "node proxies.js && "
      + "node -e 'process.exit(Object.values(require(\"node:os\").networkInterfaces()).flat().some(a => !a.internal) ? 1 : 0)'";
    assert.match(await workspace.run(isolated, t.signal), /exit=0/);
    assert.match(await workspace.run("echo 'process.exit(0);' > src/sample.js", t.signal), /exit=0/);
    assert.match(await workspace.run("node src/sample.js", t.signal), /exit=0/);
    const checked = await prepareCodeProposal(target, sources, async () => workspace.proposal());
    assert.deepEqual(checked.changes.map(c => c.path), [path]);
    assert.equal(await readFile(join(root, path), "utf8"), "process.exit(1);");
    const controller = new AbortController();
    const running = assert.rejects(workspace.run("hostname > src/sample.js && sleep 30", controller.signal));
    const dir = (await readdir(target)).find(entry => entry.startsWith("native-"));
    assert.ok(dir);
    let id = "";
    try {
      for (let i = 0; i < 100; i++) {
        id = (await readFile(join(target, dir, path), "utf8")).trim();
        if (/^[a-f0-9]{12}$/.test(id)) break;
        await sleep(50);
      }
      assert.match(id, /^[a-f0-9]{12}$/);
    } finally {
      controller.abort();
      await running;
    }
    assert.equal(execFileSync("docker", ["ps", "-aq", "--filter", `id=${id}`], { encoding: "utf8" }).trim(), "");
  });

test("[AC-1] [Issue #604] 真机 Codex 在同一会话看到失败、修改副本并重新运行", {
  skip: (!image || process.env.SOULFLOW_TEST_NATIVE_DEVELOPMENT !== "1") && "需要明确启用真实模型和隔离镜像",
  timeout: 120_000,
}, async t => {
  assert.ok(image);
  const target = await mkdtemp(join(tmpdir(), "souflow-native-session-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  const root = join(target, "source");
  await mkdir(join(root, ".git"), { recursive: true });
  await mkdir(join(root, "src"));
  const path = "src/value.js";
  await writeFile(join(root, path), "module.exports = 2;");
  await writeFile(join(root, "check.js"), [
    "const value = require('./src/value.js');",
    "console.log('observed-value=' + value);",
    "require('node:assert/strict').equal(value, 7);",
  ].join("\n"));
  const sources = await readEditableFiles(root, [path]);
  const workspace = await openNativeWorkspace(target, root, image, sources);
  const checks: string[] = [];
  const threads: string[] = [];
  const attempt = startCodexWorkspaceTask({
    workspace: await mkdtemp(join(target, "empty-")), onEvent() {}, onThread(id) { threads.push(id); },
    prompt: "使用 workspace_shell。先运行 node check.js，按报错用 Node fs.writeFileSync 原地改容器内可写的 src/value.js，再运行 node check.js。不可改测试。成功即结束。",
  }, async (cmd, signal) => {
    const result = await workspace.run(cmd, signal);
    // 允许写入和复测合并成一条命令，核对真实输出，不要求固定的命令拼写。
    for (const match of result.matchAll(/^observed-value=\d+$/gm)) checks.push(match[0]);
    return result;
  });
  t.signal.addEventListener("abort", () => attempt.close(), { once: true });
  t.after(attempt.close);
  assert.equal(await attempt.finished, "completed");
  assert.equal(threads.length, 1);
  assert.equal(checks[0], "observed-value=2");
  assert.equal(checks.at(-1), "observed-value=7");
  assert.match(await workspace.run("node check.js", t.signal), /^exit=0/);
  assert.equal(await readFile(join(root, path), "utf8"), "module.exports = 2;");
});
