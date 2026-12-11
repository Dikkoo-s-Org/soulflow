import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../../src/integrity/sha256.mts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const baselinePath = "scripts/quality/baseline.json";
const objectRead = "if (value && typeof value === 'object' && !Array.isArray(value)) return value;";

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
  const run = (base = "") => spawnSync(process.execPath, ["--experimental-strip-types", "scripts/check-quality-regressions.mjs"], {
    cwd: directory, encoding: "utf8", env: { ...process.env, SOULFLOW_QUALITY_BASE_REVISION: base },
  });
  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: directory, encoding: "utf8" }).trim();
  baseline([]);
  return { baseline, run, write, git };
}

test("质量命令拦截跨 TS 和 JS 复制的函数与共享规则回潮", t => {
  const { run, write } = fixture(t);
  write("src/original.mts", `export function read(value: unknown) { ${objectRead} }`);
  write("src/copy.mjs", `export function preview(value) {
    // 保留这段格式差异以验证比较忽略注释和引号风格。
    ${objectRead.replace("'object'", '"object"')}
  }`);
  write("src/hash.mts", `import { createHash as hash } from "node:crypto";
    export const digest = (name: string) => hash("sha256").update(name).digest("hex");`);
  write("src/shape.mts", `export function valid(value: object) {
    const signature = Object.keys(value).filter(key => key !== "comment").sort().join(",");
    return ["id,name", "id,name,version"].includes(signature);
  }`);
  const rejected = run();
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /src\/copy\.mjs:1 .*src\/original\.mts:1/);
  assert.match(rejected.stderr, /src\/hash\.mts:2 .*sha256Hex/);
  assert.match(rejected.stderr, /src\/shape\.mts:2 .*必需和可选字段/);

  write("src/copy.mjs", "export { read as preview } from './original.mts';");
  write("src/hash.mts", `import * as crypto from "node:crypto";
    export const raw = (name: string) => crypto.createHash("sha256").update(name).digest();
    export const legacy = (name: string) => crypto.createHash("sha256").update(name, "utf16le").digest("hex");`);
  write("src/shape.mts", `export const displayKeys = (value: object) => Object.keys(value).sort().join(",");
    export const valid = (value: object) => Object.hasOwn(value, "id");`);
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
});

test("PR 无法加大历史额度，清理后必须删去已失效的点位", t => {
  const { baseline, run, write, git } = fixture(t);
  const statement = 'createHash("sha256").update(value).digest("hex")';
  const normalized = ["createHash", "(", ["string", "sha256"], ")", ".", "update", "(", "value", ")", ".", "digest", "(", ["string", "hex"], ")"];
  const key = (path: string) => `sha256 ${path} ${sha256Hex(JSON.stringify(normalized))}`;
  const source = `import { createHash } from "node:crypto"; export const digest = (value: string) => ${statement};`;
  write("src/history.mts", source);
  baseline([key("src/history.mts")]);
  git("init", "-q", "--template=");
  git("add", baselinePath);
  git("commit", "-qm", "record existing issue");
  const base = git("rev-parse", "HEAD");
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
