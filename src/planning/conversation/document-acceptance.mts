import MarkdownIt, { type Token } from "markdown-it";
import type { Flow } from "./state.mts";

// 只解析块结构，不渲染 HTML。代码块、注释、引文和表格里的引用都不属于普通定义行。
const markdown = new MarkdownIt({ html: true });
const example = /示例|举例|样例|反例|例如|交叉引用|\bexamples?\b/iu;
const identifier = /^\[?(AC-[1-9]\d*)\b\]?/u;

function substantive(value = "") {
  const body = value.replace(/^[\s：:、.．-]+/u, "").trim();
  return !!body && !/^(?:同上|(?:参见|见|参考|引用|详见|同|至|依赖)?\s*\[?AC-\d+\b)/u.test(body);
}

function definitions(block: Token) {
  // 按 Markdown 的真实换行分段。跨行代码、链接文字和隐藏注释中的编号都不构成定义。
  let text = "";
  let linked = false;
  for (const part of block.children ?? []) {
    if (part.type === "link_open") linked = true;
    if (part.type === "link_close") linked = false;
    if (part.type === "text" && !linked) text += part.content;
    if (part.type === "softbreak" || part.type === "hardbreak") text += "\n";
    if (part.type === "code_inline" || part.type === "link_open") text += "…";
  }
  if (example.test(text.split("\n", 1)[0] ?? "") && !identifier.test(text)) return [];
  return text.split("\n").flatMap(line => {
    const value = line.trim();
    const match = identifier.exec(value);
    if (!match?.[1]) return [];
    return substantive(value.slice(match[0].length)) ? [match[1]] : [];
  });
}

function tableColumns(header: string[]) {
  if (!/^(?:验收)?(?:编号|ID|AC)(?:（AC）)?$/iu.test(header[0] ?? "")) return [];
  const action = header.findIndex(cell => /^(?:操作(?:与异常场景|步骤)?|(?:异常|测试)?场景|(?:验证|测试)?步骤|(?:测试)?用例)$/u.test(cell));
  const result = header.findIndex(cell => /^(?:预期|期望)(?:结果|行为)?$/u.test(cell));
  if (action > 0 && result > 0) return [action, result];
  const criterion = header.findIndex(cell => /^验收(?:条件|项|要求|标准|内容)$/u.test(cell));
  return criterion > 0 ? [criterion] : [];
}

export function documentAcceptanceIds(text: string) {
  if (!text.includes("AC-")) return [];
  const ids: string[] = [];
  const headings: string[] = [];
  let quoteDepth = 0;
  let exampleEnd = 0;
  let row: string[] | undefined;
  let header = false;
  let columns: number[] = [];
  const blocks = markdown.parse(text, {});
  for (const [index, token] of blocks.entries()) {
    if (index < exampleEnd) continue;
    if (token.type === "blockquote_open") quoteDepth++;
    if (token.type === "blockquote_close") quoteDepth--;
    if (quoteDepth) continue;
    if (token.type === "heading_open") {
      const depth = Number(token.tag.slice(1));
      headings.length = depth - 1;
      headings.push(blocks[index + 1]?.content ?? "");
    }
    if (headings.some(title => example.test(title))) continue;
    if (token.type === "table_open") header = true;
    if (token.type === "tr_open") row = [];
    if (token.type === "inline") {
      if (row) {
        row.push(token.content.trim());
        continue;
      }
      ids.push(...definitions(token));
      // 用 Markdown 块边界排除示例说明后的整张表格或整个列表。
      const next = blocks[index + 2];
      if (blocks[index - 1]?.type === "paragraph_open" && example.test(token.content)
        && !identifier.test(token.content) && !token.content.includes("\n") && next?.map && next.type !== "heading_open") {
        const end = next.map[1];
        exampleEnd = index + 2;
        while (exampleEnd < blocks.length && (blocks[exampleEnd]?.map?.[0] ?? -1) < end) exampleEnd++;
      }
    }
    if (token.type === "tr_close" && row) {
      if (header) columns = tableColumns(row);
      else if (columns.length && columns.every(column => substantive(row?.[column]))) {
        const id = row[0];
        if (id && /^AC-[1-9]\d*$/u.test(id)) ids.push(id);
      }
      header = false;
      row = undefined;
    }
  }
  return ids;
}

// 只使用该版本生成时的结构化诊断。旧版计划即使今天能读出编号，也必须经原对话改版。
export function acceptanceBlock(flow: Flow) {
  if (flow.direct) return;
  const documents = flow.outputs.flatMap(output => output.artifacts);
  const prd = documents.find(item => item.kind === "prd");
  const plan = documents.find(item => item.kind === "development-plan");
  const requirements = documents.find(item => item.kind === "requirements");
  if (!plan || !prd) return;
  // 无显式编号的旧需求按行生成编号，沿用既有逐单复核。
  const numbered = requirements?.acceptanceIds?.length && !requirements.evidenceDiagnostics?.some(item => item.code === "acceptance-missing");
  for (const document of numbered || prd.acceptanceIds?.length ? [prd, plan] : [plan]) {
    const changed = document.evidenceDiagnostics?.filter(item => item.code === "acceptance-mismatch").map(item => item.id);
    if (changed?.length) {
      const planError = document.kind === "development-plan";
      const action = planError ? "「修改计划」" : "「修改 PRD」，再核对并保存开发计划";
      return `${planError ? "开发计划" : "PRD"} v${document.version} 与上游验收编号不一致（${changed.join("、")}）。请在原对话打开「项目文档」，选择${action}。`;
    }
  }
}
