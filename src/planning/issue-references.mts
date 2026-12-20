import MarkdownIt, { type Token } from "markdown-it";
import type { IssueDetail } from "../connections/issue-tracker.mts";

const markdown = new MarkdownIt();
type Reference = { number: number; pull: boolean; dependency: boolean };
const declaration = /^\s*(?:前置工单|依赖(?:于|工单|项)?|depends on)(?=\s|[:：#]|$)\s*[:：]?\s*/iu;
const reference = /https?:\/\/[^\s，。；、（）〈〉<>,;\p{Script=Han}]+|(?<![\w./#-])(?:([\w.-]+\/[\w.-]+))?#([1-9]\d*)\b/giu;

function githubTarget(value: string) {
  const url = URL.parse(value);
  if (url?.origin !== "https://github.com" || url.username || url.password) return;
  const [, owner, repo, kind, id] = url.pathname.toLowerCase().split("/");
  if (!owner || !repo || !id || !/^[1-9]\d*$/.test(id) || !["issues", "pull"].includes(kind ?? "")) return;
  return { repo: `${owner}/${repo}`, number: Number(id), pull: kind === "pull" };
}

// 链接以目的地址为准，标签中的编号可能属于其他仓库。示例、引用块不声明前置。
function referenceLines(children: readonly Token[]) {
  const lines: string[] = [];
  let line = "";
  let link = false;
  for (const token of children) {
    if (token.type === "link_open") {
      link = true;
      const href = token.attrGet("href") ?? "";
      line += ` ${typeof href === "string" && githubTarget(href) ? href : ""} `;
    } else if (token.type === "link_close") link = false;
    else if (!link && (token.type === "text" || token.type === "code_inline")) line += token.content;
    else if (!link && token.type.endsWith("break")) {
      lines.push(line);
      line = "";
    }
  }
  return [...lines, line];
}

function* referenceFields(body: string) {
  let quotes = 0;
  let pendingList = false;
  let listLevel: number | undefined;
  for (const block of markdown.parse(body, {})) {
    if (block.type === "blockquote_open") quotes++;
    if (block.type === "blockquote_close") quotes--;
    if (quotes) {
      // 发布器会把草稿正文整体放入引用块。保留参考资料，不把引用内容提升为前置。
      if (block.type === "inline") {
        for (const value of referenceLines(block.children ?? [])) yield { declared: false, value };
      }
      pendingList = false;
      continue;
    }
    if (pendingList && block.type.endsWith("_list_open")) listLevel = block.level;
    if (block.type.endsWith("_list_close") && block.level === listLevel) listLevel = undefined;
    if (block.type !== "paragraph_close" && block.type !== "heading_close") pendingList = false;
    if (block.type !== "inline") continue;
    let continuation = false;
    for (const line of referenceLines(block.children ?? [])) {
      const field = declaration.exec(line);
      const value = line.slice(field?.[0].length ?? 0);
      const continues: boolean = continuation && /^\s*(?:#|https:\/\/)/iu.test(value);
      const declared = !!field || continues || listLevel !== undefined;
      pendingList = !!field && !value.trim();
      continuation = pendingList || continues;
      yield { declared, value };
    }
  }
}

export function issueReferences(body: string, repositories: ReadonlySet<string>) {
  const result: Reference[] = [];
  for (const { declared, value } of referenceFields(body)) {
    const stop = value.search(/^(?:none\b|无(?=$|[\s，,。；;（(]))|(?:^|[\s，,。；;（(])(?:参考|另见|相关|参见|see\b)/iu);
    for (const match of value.matchAll(reference)) {
      const target = match[2] ? {
        repo: match[1]?.toLowerCase(), number: Number(match[2]),
        pull: /(?:\bPR|pull request)\s*$/iu.test(value.slice(0, match.index)),
      } : githubTarget(match[0].replace(/[.,;:)]+$/u, ""));
      if (!target || (target.repo && !repositories.has(target.repo)) || !Number.isSafeInteger(target.number)) continue;
      const dependency = declared && !target.pull && (stop < 0 || match.index < stop);
      result.push({ number: target.number, pull: target.pull, dependency });
    }
  }
  return result;
}

const requestAction = /^(?:请(?:帮我)?\s*)?(?:继续\s*)?(?:开发\s+[\w.-]+[，,]\s*(?:仅|只)选择并执行|(?:仅|只)?(?:开发|处理|实施|实现|修复|执行))\s*(?:已有\s*)?(?:GitHub\s*)?(?:(?:工单|issue)\s*)?/iu;
const requestedIssue = /^(?:(?:([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}))?#([1-9]\d*)|https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100})\/issues\/([1-9]\d*)\/?)(?=$|\.(?=\s|$)|[「，,。！!\n\r])/iu;

// 标题和验收可以重复原编号，但不能从混有非法、跨仓、示例或其他目标的指令中挑一张执行。
function unambiguousDetails(details: string, number: number) {
  if (/示例|举例|例子|假设|不要|请勿|仅供|取消|暂停|暂不|不(?:执行|开发|处理|实施|修复)|只是测试/iu.test(details)) return false;
  if (/https?:\/\/|\/(?:issues|pull)\/|[\w.-]{1,39}\/[\w.-]{1,100}#|(?:pr|pull request)\s*#/iu.test(details)) return false;
  for (const match of details.matchAll(/(?:[#＃]|(?:工单|issue)\s*(?=\d))(\d*(?:\.\d+)?)/giu)) {
    if (match[1] !== String(number)) return false;
  }
  return true;
}

export function requestedIssueTarget(prompt: string) {
  const input = prompt.trim();
  const action = requestAction.exec(input);
  if (!action || /[\r\n]/u.test(action[0])) return;
  const rest = input.slice(action[0].length);
  const match = requestedIssue.exec(rest);
  // Markdown 解析器按原文识别空行和混合缩进，避免把示例当作指令。
  if (!match || markdown.parse(prompt, {})[0]?.type !== "paragraph_open") return;
  const repo = (match[1] ?? match[3])?.toLowerCase();
  const number = Number(match[2] ?? match[4]);
  if (Number.isSafeInteger(number) && number > 0 && number <= 2_147_483_647
    && unambiguousDetails(rest.slice(match[0].length), number)) return { repo, number };
}

export function requestedIssueNumber(prompt: string, repositories: ReadonlySet<string>) {
  const target = requestedIssueTarget(prompt);
  return target?.repo && !repositories.has(target.repo) ? undefined : target?.number;
}

export function planningRepositories(repo: string, remoteRepo?: string) {
  return new Set([repo.toLowerCase(), ...(remoteRepo ? [remoteRepo.toLowerCase()] : [])]);
}

export function matchesPlanningIssue(issue: IssueDetail, number: number, repositories: ReadonlySet<string>) {
  const target = githubTarget(issue.url);
  if (!target || target.pull || target.number !== number || issue.number !== number || !repositories.has(target.repo)) return false;
  if (issue.previousUrl) {
    const previous = githubTarget(issue.previousUrl);
    if (!previous || previous.pull || previous.number !== number || !repositories.has(previous.repo)) return false;
  }
  return true;
}

export function declaredDependencies(issue: IssueDetail) {
  const repositories = new Set<string>();
  for (const url of [issue.url, issue.previousUrl]) {
    const target = url && githubTarget(url);
    if (target) repositories.add(target.repo);
  }
  return issueReferences(issue.body, repositories).filter(item => item.dependency).map(item => item.number);
}
