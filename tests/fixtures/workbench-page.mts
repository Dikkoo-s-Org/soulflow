import { readFile } from "node:fs/promises";

export async function readWorkbenchPageScript() {
  const parts = await Promise.all(["conversation-view", "decision-view", "workflow-composer", "app"].map(name =>
    readFile(new URL("../../src/workbench/public/" + name + ".mjs", import.meta.url), "utf8")));
  // VM 测试保留页面自己的模块，只替换测试无关的面板和浏览器全局值。
  return parts.join("\n").replace(/^import .*;\n/gm, "").replace(/^export function /gm, "function ");
}
