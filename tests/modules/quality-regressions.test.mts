import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../../src/integrity/sha256.mts";
import { diagnoseIsolationFailure } from "../../src/execution/isolation-evidence.mts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const baselinePath = "scripts/quality/baseline.json";
const original = `export function summarize(items: readonly string[]) {
  const trimmed = items.map(entry => entry.trim());
  const usable = trimmed.filter(entry => entry.length > 0);
  const lower = usable.map(entry => entry.toLowerCase());
  const stable = [...new Set(lower)].sort();
  const display = stable.join(" / ");
  return { length: stable.length, display };
}`;
const renamedCopy = `export function normalize(values) {
  const cleaned = values.map(item => item.trim());
  const nonempty = cleaned.filter(item => item.length > 0);
  const normalized = nonempty.map(item => item.toLowerCase());
  const ordered = [...new Set(normalized)].sort();
  const summary = ordered.join(" / ");
  return summary;
}`;

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "souflow-quality-regressions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of ["scripts/check-quality-regressions.mjs", "scripts/quality", "src/integrity"]) {
    const target = join(directory, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(root, file), target, { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(directory, "node_modules"), "dir");
  function write(file: string, content: string) {
    const target = join(directory, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const baseline = (entries: readonly string[]) => write(baselinePath, JSON.stringify(entries));
  const run = (base = "", gitEnv: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, ["--experimental-strip-types", "scripts/check-quality-regressions.mjs"], {
    cwd: directory, encoding: "utf8", env: { ...process.env, ...gitEnv, SOULFLOW_QUALITY_BASE_REVISION: base },
  });
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  const commit = (message: string) => {
    git("add", "src", baselinePath);
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  baseline([]);
  write("src/original.mts", original);
  git("init", "-q", "--template=");
  const base = commit("source before regression");
  return { baseline, run, write, commit, base, directory };
}

test("原 Git 目录不能创建 worktree 元数据时仍执行查重", t => {
  const { run, write, directory, base } = fixture(t);
  const marker = "原 Git 目录不可写入 worktree 元数据";
  write(".git/worktrees", marker);
  const clean = run(base);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  write("src/copy.mjs", renamedCopy);
  const rejected = run(base);
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.match(rejected.stderr, /1 new clones not in the baseline/);
  assert.equal(readFileSync(join(directory, ".git/worktrees"), "utf8"), marker);
});

test("临时基准签出不受调用方指定的 Git 目录和暂存区影响", t => {
  const { run, write, commit, directory, base } = fixture(t);
  write("src/distinct.mts", "export const sample = 1;");
  commit("advance source branch");
  const gitDir = join(directory, ".git");
  const headFile = join(gitDir, "HEAD");
  const indexFile = join(gitDir, "index");
  const head = readFileSync(headFile);
  const index = readFileSync(indexFile);
  const result = run(base, { GIT_DIR: gitDir, GIT_WORK_TREE: directory, GIT_INDEX_FILE: indexFile });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(readFileSync(headFile), head);
  assert.deepEqual(readFileSync(indexFile), index);
});

test("[AC-1] [Issue #451] 查重拦截跨 TS 和 JS 的改名片段，只定位历史片段的新副本", t => {
  const { run, write, commit, base } = fixture(t);
  write("src/distinct.mjs", `export function first(value) {
    const trimmed = value.trim();
    const normalized = trimmed.toLowerCase();
    return normalized;
  }
  export function second(value) {
    const trimmed = value.trim();
    const normalized = trimmed.toLowerCase();
    return
    normalized;
  }`);
  const clean = run(base);
  assert.equal(clean.status, 0, clean.stderr);

  write("src/copy.mjs", renamedCopy);
  const rejected = run(base);
  assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
  assert.match(rejected.stdout, /original\.mts/);
  assert.match(rejected.stdout, /copy\.mjs/);
  assert.match(rejected.stderr, /1 new clones not in the baseline/);

  const historical = commit("historical duplication");
  const historicalResult = run(historical);
  assert.equal(historicalResult.status, 0);
  assert.doesNotMatch(historicalResult.stdout, /SOUFLOW_JSCPD/);
  write("src/third.mts", original);
  const additional = run(historical);
  assert.equal(additional.status, 1, additional.stdout + additional.stderr);
  assert.match(additional.stdout, /third\.mts/);
  const evidence = diagnoseIsolationFailure({ ...additional, code: additional.status }, false, new AbortController().signal,
    1024, ["src/third.mts", "src/copy.mjs", "src/original.mts"]);
  assert.equal(evidence.exitCode, 1);
  assert.equal(evidence.diagnosticsIncomplete, undefined);
  assert.equal(evidence.diagnostics?.length, 1);
  assert.match(evidence.diagnostics[0] ?? "", /src\/third\.mts:\d+-\d+/);
  assert.match(evidence.diagnostics[0] ?? "", /src\/(?:original\.mts|copy\.mjs):\d+-\d+/);
  assert.match(evidence.diagnostics[0] ?? "", / JSCPD:NEW /);
  assert.doesNotMatch(JSON.stringify(evidence), /summarize|normalize|trimmed/);

  write("src/copy.mjs", "export { summarize as normalize } from './original.mts';");
  write("src/third.mts", "export {};");
  const cleaned = commit("consolidate shared implementation");
  write("src/copy.mjs", renamedCopy);
  assert.equal(run(cleaned).status, 1);
});

test("质量命令约束共享摘要和字段校验", t => {
  const { run, write } = fixture(t);
  write("src/hash.mts", `import { createHash as hash } from "node:crypto";
    export const digest = (name: string) => hash("sha256").update(name).digest("hex");`);
  write("src/shape.mts", `export function valid(value: object) {
    const signature = Object.keys(value).filter(key => key !== "comment").sort().join(",");
    return ["id,name", "id,name,version"].includes(signature);
  }`);
  const rejected = run();
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /src\/hash\.mts:2 .*sha256Hex/);
  assert.match(rejected.stderr, /src\/shape\.mts:2 .*必需和可选字段/);

  write("src/hash.mts", `import * as crypto from "node:crypto";
    export const raw = (name: string) => crypto.createHash("sha256").update(name).digest();
    export const legacy = (name: string) => crypto.createHash("sha256").update(name, "utf16le").digest("hex");`);
  write("src/shape.mts", `export const displayKeys = (value: object) => Object.keys(value).sort().join(",");
    export const valid = (value: object) => Object.hasOwn(value, "id");`);
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
});

test("PR 无法加大历史额度，清理后必须删去已失效的点位", t => {
  const { baseline, run, write, commit } = fixture(t);
  const statement = 'createHash("sha256").update(value).digest("hex")';
  const normalized = ["createHash", "(", ["string", "sha256"], ")", ".", "update", "(", "value", ")", ".", "digest", "(", ["string", "hex"], ")"];
  const key = (path: string) => `sha256 ${path} ${sha256Hex(JSON.stringify(normalized))}`;
  const source = `import { createHash } from "node:crypto"; export const digest = (value: string) => ${statement};`;
  write("src/history.mts", source);
  baseline([key("src/history.mts")]);
  const base = commit("record existing issue");
  assert.equal(run(base).status, 0);
  write("src/new.mts", source);
  baseline([key("src/history.mts"), key("src/new.mts")]);
  const grown = run(base);
  assert.equal(grown.status, 1);
  assert.match(grown.stderr, /历史清单新增点位：sha256 src\/new\.mts/);

  write("src/history.mts", "export {};");
  write("src/new.mts", "export {};");
  baseline([key("src/history.mts")]);
  const obsolete = run(base);
  assert.equal(obsolete.status, 1);
  assert.match(obsolete.stderr, /已消除的点位/);
  baseline([]);
  assert.equal(run(base).status, 0);
});

test("AC-5 检查按文案分流、写死验收上限及重复格式，允许普通格式和共享策略", t => {
  const { run, write } = fixture(t);
  const source = "src/plan.mts";
  write(source, [
    "const expose = /^工单/.test(error.message);",
    "const retry = failure.message.startsWith('重试');",
    "const interrupted = error.message === '中断';",
    "const unavailable = ['未完成'].includes(error.message);",
    "const invalid = plan.criteria.length > 24;",
    "const oversized = 25 <= criteria.length;",
    "const sha = /^[a-f0-9]{40,64}$/;",
    "const digest = /^[a-f0-9]{64}$/;",
  ].join("\n"));
  const rejected = run();
  assert.equal(rejected.status, 1);
  for (const [index, message] of ["异常类型", "异常类型", "异常类型", "异常类型", "maxAcceptanceCriteria", "maxAcceptanceCriteria", "共享格式", "共享格式"].entries()) {
    assert.ok(rejected.stderr.split("\n").some(line => line.startsWith(`${source}:${index + 1} `) && line.includes(message)), rejected.stderr);
  }
  write(source, `const message = error instanceof InvalidPlan ? error.message : "重试";
    const invalid = plan.criteria.length > maxAcceptanceCriteria;
    const present = criteria.length > 0;
    const valid = /^[0-9]+$/.test(text) && gitSha1Pattern.test(head);`);
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
});
