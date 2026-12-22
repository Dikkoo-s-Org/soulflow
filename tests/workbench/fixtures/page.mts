import { readFile } from "node:fs/promises";

const conversationScripts = ["issue/reviews.mjs", "conversation/progress.mjs", "conversation/view.mjs"];

export function readConversationViewScript() {
  return readScripts(conversationScripts);
}

export function readWorkbenchPageScript() {
  return readScripts([...conversationScripts, "decision-view.mjs", "conversation/composer.mjs", "session.mjs",
    "ticket-drafts/release.mjs", "ticket-drafts/view.mjs", "app.mjs"]);
}

async function readScripts(files: string[]) {
  const publicRoot = new URL("../../../src/workbench/public/", import.meta.url);
  const parts = await Promise.all(files.map(name => readFile(new URL(name, publicRoot), "utf8")));
  // VM 测试保留页面自己的模块，只替换测试无关的面板和浏览器全局值。
  return parts.join("\n").replace(/^import .*;\n/gm, "").replace(/^export function /gm, "function ");
}
