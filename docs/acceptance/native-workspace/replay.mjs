// #629 隔离实验。默认只复验归档，真实模型仅用于可信的合成样例。
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { codexLoginEnvironment } from "../../../src/execution/codex/accounts/status.mts";
import { startCodexCommandAttempt } from "../../../src/execution/codex/attempt.mts";
import { readEditableFiles, verifyCodeProposal } from "../../../src/execution/local-code-changes.mts";
import { offlineContainerArgs } from "../../../src/execution/offline-container.mts";
import { prepareDeviceProposal } from "../../../src/workbench/device/proposal.mts";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
const fixture = read("case.json");
assert.equal(createHash("sha256").update(fixture).digest("hex"), "3a68f482a8ca8aa08ea0a002529f46f0c89476b8a62e9b0ee3956445d3c15fa5");
const { goal, files } = JSON.parse(fixture);
const rows = JSON.parse(read("runs.json"));
const targets = ["src/shelf/card.mjs", "src/runner/pick.mjs"];
const scopes = { B: targets.slice(0, 1), Bplus: targets, Bwide: Object.keys(files).filter(k => k.startsWith("src/")) };
const model = "gpt-6.1-sol";
const image = process.env.SOULFLOW_TRIAL_IMAGE || "souflow-stage2-check:node22-git-umask";
assert(!image.startsWith("-") && process.getuid() > 0);
const timeout = 180_000;
const root = realpathSync(mkdtempSync(join(tmpdir(), "souflow-629-")));
assert(!root.includes(":"));
console.log("临时副本", root);

function materialize(dir, changes) {
  for (const path of Object.keys(changes)) assert(targets.includes(path));
  for (const [path, text] of Object.entries({ ...files, ...changes })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text, { flag: "wx" });
  }
}

function collect(workspace) {
  const changes = {};
  const seen = new Set();
  function scan(dir) {
    for (const name of readdirSync(join(workspace, dir))) {
      if (!dir && name === ".git") continue;
      const path = join(dir, name);
      const stat = lstatSync(join(workspace, path));
      if (stat.isDirectory()) { scan(path); continue; }
      assert(stat.isFile() && stat.size <= 16384 && !(stat.mode & 0o111) && Object.hasOwn(files, path));
      seen.add(path);
      const text = readFileSync(join(workspace, path), "utf8");
      if (text !== files[path]) changes[path] = text;
    }
  }
  scan("");
  assert.equal(seen.size, Object.keys(files).length);
  return changes;
}

function verify(dir, changes) {
  materialize(dir, changes);
  writeFileSync(join(dir, "oracle.mjs"), read("oracle.mjs.txt"), { flag: "wx" });
  const results = ["--test", "oracle.mjs"].map(command => {
    const result = spawnSync("docker", ["run", "--rm", "--pull=never", ...offlineContainerArgs,
      "--read-only", "--user", String(process.getuid()), "--cap-drop=ALL", "--security-opt=no-new-privileges",
      "--pids-limit=80", "--memory=512m", "--cpus=1", "-v", `${dir}:/workspace:ro`, "-w", "/workspace",
      "--entrypoint", "node", image, command], { timeout: 20_000, encoding: "utf8" });
    assert([0, 1].includes(result.status), result.stderr || result.error?.message);
    return result;
  });
  return { exit: results.map(r => r.status), counts: JSON.parse(results[1].stdout) };
}

async function run(label) {
  const target = join(root, label);
  const workspace = join(target, "source");
  materialize(workspace, {});
  if (scopes[label]) mkdirSync(join(workspace, ".git"));
  else assert.equal(spawnSync("git", ["init", "--quiet"], { cwd: workspace }).status, 0);
  let threads = 0, usage, changes;
  const start = performance.now();
  if (label === "A") {
    const cli = promisify(execFile)("codex", ["--disable", "memories", "--disable", "external_agent_memory_import",
      "-c", "memories.use_memories=false", "-c", "memories.generate_memories=false",
      "exec", "-s", "workspace-write", "-m", model, "--ephemeral", "--json", goal],
      { cwd: workspace, timeout, env: codexLoginEnvironment(), maxBuffer: 4_096_000 });
    cli.child.stdin.end();
    for (const line of (await cli).stdout.trim().split("\n")) {
      const event = JSON.parse(line);
      if (event.type === "thread.started") threads++;
      if (event.type === "turn.completed") usage = event.usage;
    }
  } else if (label === "C") {
    const attempt = startCodexCommandAttempt({ workspace, model, prompt: goal, localLoginOnly: true,
      onEvent(event) { if (event.kind === "approval-requested") attempt.answer(event.approval.id, "decline"); },
      onThread() { threads++; }, onTokenUsage(u) { usage = u; } });
    const timer = setTimeout(() => attempt.close(), timeout);
    try { assert.equal(await attempt.finished, "completed"); } finally { clearTimeout(timer); }
  } else {
    const paths = scopes[label];
    const sources = await readEditableFiles(workspace, paths);
    const context = JSON.stringify({ editableFiles: paths.map(path => ({ path, text: files[path] })) });
    const { output, checked } = await prepareDeviceProposal({ target, workspace, sources, native: true, image,
      offer: { id: randomUUID(), startVersion: 1, work: { instructions: goal, context } },
      signal: AbortSignal.timeout(timeout), publish: async () => { threads++; }, enter() {},
      patchState: { diagnostics: [], attempt: 1, applying: false },
      beginTokenTurn: () => u => { usage = u; }, beforeStart: async () => async () => {} });
    assert.deepEqual(await verifyCodeProposal(target, sources, output), checked);
    assert.deepEqual(collect(workspace), {});
    changes = Object.fromEntries(checked.proposed);
    for (const path of Object.keys(changes)) assert(paths.includes(path));
  }
  const ms = Math.round(performance.now() - start);
  changes ??= collect(workspace);
  assert.equal(threads, 1);
  const result = { label, threads, ms, usage: usage ?? null, changes, ...verify(join(target, "verified"), changes) };
  writeFileSync(join(target, "result.json"), JSON.stringify(result, null, 2), { flag: "wx" });
  console.log(label, ms, result.exit, result.counts);
}

if (process.argv.length === 2) {
  for (const label of ["original", "C", "B", "Bplus", "A", "Bwide"]) {
    const { changes, exit, counts } = rows[label];
    const result = verify(join(root, label), changes);
    assert.deepEqual(result, { exit, counts });
    console.log(label, counts);
  }
} else {
  assert.equal(process.argv[2], "--live");
  const labels = process.argv.slice(3);
  assert(labels.length && labels.every(label => ["A", "C", ...Object.keys(scopes)].includes(label)));
  process.env.SOULFLOW_CODEX_EXECUTION_MODEL = model;
  // 仅对子进程加实验参数，保留设备启动 App Server 时指定的参数。
  writeFileSync(join(root, "codex"), `#!/bin/sh
PATH="\${PATH#*:}"
export PATH
exec codex -c 'model_reasoning_effort="high"' -c 'web_search="disabled"' --disable apps --disable plugins --disable hooks --disable multi_agent "$@"
`, { mode: 0o700, flag: "wx" });
  process.env.PATH = `${root}:${process.env.PATH}`;
  for (const label of labels) await run(label);
}
