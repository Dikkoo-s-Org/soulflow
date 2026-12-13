import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const worker = fileURLToPath(new URL("../../src/workbench/public/souflow-worker.mjs", import.meta.url));

test("独立设备程序保留明确提示，隐藏带相同前缀的文件系统异常", async () => {
  await assert.rejects(exec(process.execPath, [worker]), error => {
    assert.equal((error as { stderr: string }).stderr, "请传入工作台下载的设备接入 JSON 文件。\n");
    return true;
  });
  for (const prefix of ["请传入", "设备", "工作台", "远端"]) {
    const replacement = `export const chmod = () => {}, rename = () => {}, writeFile = () => {};
      export async function readFile() { throw Error(${JSON.stringify(`${prefix}：外部细节`)}); }`;
    const preload = `import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, next) {
        if (url !== 'node:fs/promises') return next(url, context);
        return { format: 'module', shortCircuit: true, source: ${JSON.stringify(replacement)} };
      } });`;
    await assert.rejects(exec(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, worker, "fixture.json"]), error => {
      assert.equal((error as { stderr: string }).stderr, "设备启动失败，请核对接入文件。\n");
      return true;
    });
  }
});
