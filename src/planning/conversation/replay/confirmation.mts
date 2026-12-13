import MarkdownIt from "markdown-it";

const markdown = new MarkdownIt();
const unresolved = new Set([
  "待定", "待明确", "待补充", "待确认", "待产品确认", "未定", "未确定", "未明确", "未知", "暂无",
  "tbd", "tbc", "todo", "pending", "unknown", "unspecified",
]);
const emptyAnswers = new Set(["正常", "通过", "完成", "n/a"]);
const resultLabel = /验收条件|验收标准|预期结果|预期行为|预期|结果|返回值|输出值|[（(]|\b(?:acceptance criteria|expected (?:result|behaviou?r|output)|return value)\b/iu;
const riskTerms = [
  "权限", "鉴权", "授权", "认证", "并发", "竞态", "迁移", "安全边界", "沙箱", "持久化",
  "permission", "authorization", "authentication", "concurren", "migration", "race condition", "sandbox",
];

// 风险字段和调用方确认由准入层校验。正文只能否决简版，不能用关键词推断已获确认。
export function hasRiskConflict(text: string) {
  const normalized = text.toLowerCase();
  return riskTerms.some(term => normalized.includes(term)) || /auth\b/u.test(normalized);
}

function pendingResult(part: string) {
  const value = part.trim().replace(/^[：:]\s*/u, "")
    .replace(/^(?:仍|尚|有)?\s*(?:是|为)?\s*/u, "").replace(/^(?:(?:is|are|still)\s+)+/u, "");
  const answer = value.split(/[\s，。；、：:（）(),.;!?！？]/u, 1)[0] ?? "";
  return unresolved.has(answer) || /^to be (?:determined|confirmed|defined)\b/u.test(value);
}

export function contradictsConfirmation(criterion: string) {
  const text = markdown.parseInline(criterion, {}).flatMap(token => token.children ?? [])
    .map(token => token.type.endsWith("break") ? " " : token.content).join("")
    .replace(/\bAC-\d+\b/gi, "").trim().toLowerCase();
  if (/[?？]$/u.test(text)) return true;
  const description = text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .replace(/^(?:验收条件|验收标准|预期结果|结果|acceptance criteria|expected result)\s*[：:]?\s*/u, "");
  if (!/\p{L}/u.test(description) || /^\p{L}$/u.test(description)) return true;
  const heading = description.split(/[:：（(]/u, 1)[0]?.trim() ?? "";
  return emptyAnswers.has(heading) || description.split(resultLabel).some(pendingResult);
}
