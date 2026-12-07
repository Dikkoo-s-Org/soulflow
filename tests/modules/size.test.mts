import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const reviewAbove = 500;
const splitAbove = 800;
const codeFile = /\.(?:[cm]?[jt]sx?|css|html|py|sh)$/i;
const testScript = /(?:^|\/)test_[^/]+\.py$/;

test("盘点源码、工程脚本与测试的文件规模", async t => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const folders = ["src", "scripts", "tests"];
  const groups = await Promise.all(folders.map(async folder => {
    const entries = await readdir(join(root, folder), { recursive: true, withFileTypes: true });
    const files = entries.filter(entry => entry.isFile() && codeFile.test(entry.name));
    return Promise.all(files.map(async entry => {
      const path = join(entry.parentPath, entry.name);
      const content = await readFile(path, "utf8");
      const lines = (content.match(/\r\n|\n|\r/g)?.length ?? 0) + Number(content.length > 0 && !/[\r\n]$/.test(content));
      const file = relative(root, path).split("\\").join("/");
      return { file, lines, group: folder === "tests" || testScript.test(file) ? "测试" : "业务源码及工程脚本" };
    }));
  }));
  const files = groups.flat().sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));
  for (const group of ["业务源码及工程脚本", "测试"]) {
    const scoped = files.filter(file => file.group === group);
    assert.ok(scoped[0], `没有扫描到${group}文件`);
    const oversized = scoped.filter(file => file.lines > reviewAbove);
    t.diagnostic(`${group}共 ${scoped.length} 个文件，最大 ${scoped[0].lines} 行（${scoped[0].file}），${oversized.length} 个超过 ${reviewAbove} 行。`);
    for (const { file, lines } of oversized) {
      const action = lines > splitAbove ? "新增复杂逻辑前先处理拆分边界" : "改动涉及此文件时检查是否可以按职责拆分";
      t.diagnostic(`${file} ${lines} 行，${action}。`);
    }
  }
});
