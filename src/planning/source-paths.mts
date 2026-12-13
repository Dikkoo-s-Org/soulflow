import MarkdownIt, { type Token } from "markdown-it";
import { deliveryPath } from "../connections/git/ticket-files.mts";
import type { IssueDetail } from "../connections/issue-tracker.mts";

const markdown = new MarkdownIt();
const separator = /([\s、，。；：！？（）【】,;|]+)/u;

function pathsInBlock(block: Token, add: (text: string) => void) {
  // Markdown 已将链接地址、标题和定义与可见内容分离。裸 URL 可能横跨多个行内代码片段。
  let word = "";
  let codes: string[] = [];
  function flush() {
    if (!word.includes("://")) {
      if (!codes.length) {
        for (const part of word.split(/[():]/u)) add(part.replace(/[.!?]+$/u, ""));
      } else if (codes.length === 1 && /^[\p{Script=Han}():]*[.!?]?$/u.test(word)) add(codes[0] ?? "");
    }
    word = "";
    codes = [];
  }
  for (const token of block.children ?? [block]) {
    if (token.type === "code_inline") codes.push(token.content.trim());
    else if (token.type === "text" || token.type === "fence" || token.type === "code_block") {
      for (const [i, part] of token.content.split(separator).entries()) {
        if (i % 2 === 0) word += part;
        else if (word.includes("://") && /^[,;]+$/.test(part)) word += part;
        else flush();
      }
    } else if (token.type !== "em_open" && token.type !== "em_close"
      && token.type !== "strong_open" && token.type !== "strong_close") flush();
  }
  flush();
}

export function declaredSourcePaths(issues: readonly IssueDetail[]) {
  const paths = new Set<string>();
  const add = (path: string) => {
    if (deliveryPath.test(path) && !path.split("/").some(part => !part || part === "." || part === "..")) paths.add(path);
  };
  for (const issue of issues) {
    for (const token of markdown.parse(issue.body, {})) {
      if (token.type === "inline" || token.type === "fence" || token.type === "code_block") pathsInBlock(token, add);
    }
  }
  return [...paths];
}
