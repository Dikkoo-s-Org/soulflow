import { credentialField, scrubAuditText } from "../../audit/redaction.mts";
import { gitObjectIdPattern, gitSha1Pattern } from "../../connections/git/object-id.mts";
import type { IssueDetail } from "../../connections/issue-tracker.mts";
import type { CheckedIssue } from "../../delivery/execution-contracts.mts";

const checkNames = {
  install: "依赖安装",
  focused: "相关测试",
  hardcoding: "硬编码检查",
  check: "仓库全量检查",
  jest: "Jest 专项测试",
} as const;

function safeText(value: string, limit: number): string | undefined {
  const text = scrubAuditText(value).trim();
  // 只接受单行纯文本。即使没有赋值符，也不公开疑似凭据或 GitHub 引用。
  if (!text || text !== value.trim() || credentialField(text)
    || !/^[\p{L}\p{M}\p{N} \u3000，。！？、；：（）“”‘’·,.!?;:()_+\-]+$/u.test(value)
    || /(?:https?|ftp):|www\.|gh-\d|\b(?:token|pin|bearer|basic)\b|gh[pousr]_|github_pat_/i.test(text)
    || text.toLowerCase().split(/\b/).some(part => gitObjectIdPattern.test(part))) return;
  const characters = Array.from(text);
  return characters.length <= limit ? text : characters.slice(0, limit - 1).join("").trimEnd() + "…";
}

// 只识别工单首段。发布器可以在引用之前插入版本行和前置工单。
function issueGoal(body: string) {
  const lines = body.replace(/\r\n/g, "\n").trimStart().split("\n");
  let index = 0;
  if (/^工单 [\w-]+ · 开发计划 v\d+$/.test(lines[0] ?? "")) {
    index++;
    while (lines[index] === "" || /^依赖 #\d+$/.test(lines[index] ?? "")) index++;
  }
  const goal = lines[index]?.match(/^> 可演示结果：(.*)$/u)?.[1];
  return goal && safeText(goal, 240);
}

export function describeIssuePull(issue: Pick<IssueDetail, "title" | "body">, checked: CheckedIssue | undefined,
  head: string): { title: string; body: string } {
  const title = safeText(issue.title, 120) ?? "工单改动说明";
  const target = issueGoal(issue.body) || title;
  const commands = gitSha1Pattern.test(head) && checked?.head === head && Array.isArray(checked.validation?.commands)
    ? checked.validation.commands : [];
  const passed = Object.entries(checkNames).flatMap(([step, name]) => {
    const matching = commands.filter(command => command?.step === step);
    // 相同检查存在矛盾回执时，不能只挑其中成功的一条。
    return matching.length && matching.every(command => command.exitCode === 0) ? [name] : [];
  });
  return { title, body: [
    `**预期变化**\n\n${target}`,
    passed.length
      ? `**创建草稿时已成功运行的检查**（提交 \`${head.slice(0, 8)}\`）\n\n${passed.join("、")}。`
      : "本次提交的检查结果待核实。",
    "**合并前请确认**\n\n查看 GitHub CI 的最新结果，并按工单验收条件确认实际效果。",
  ].join("\n\n") };
}
