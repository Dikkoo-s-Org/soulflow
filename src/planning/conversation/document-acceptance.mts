import MarkdownIt, { type Token } from "markdown-it";
import type { Flow } from "./state.mts";

// 只解析块结构，不渲染 HTML。代码块、注释、引文和表格里的引用都不属于普通定义行。
const markdown = new MarkdownIt({ html: true });
const example = /示例|举例|样例|反例|例如|交叉引用|\bexamples?\b/iu;
const identifier = /^\[?(AC-[1-9]\d*)\]?(?=[\s：:、.．-]|$)/u;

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
    const body = value.slice(match[0].length).replace(/^[\s：:、.．-]+/u, "");
    return body && !/^(?:见|参见|参考|引用|同上|详见|(?:至\s*)?AC-\d)/u.test(body) ? [match[1]] : [];
  });
}

function tableColumns(header: string[]) {
  if (!/^(?:验收)?(?:编号|ID|AC)(?:（AC）)?$/iu.test(header[0] ?? "")) return [];
  const action = header.findIndex(cell => /操作|场景|步骤|用例/u.test(cell));
  const result = header.findIndex(cell => /预期|期望/u.test(cell));
  if (action > 0 && result > 0) return [action, result];
  const criterion = header.findIndex(cell => /验收(?:条件|项|要求|标准|内容)/u.test(cell));
  return criterion > 0 ? [criterion] : [];
}

export function documentAcceptanceIds(text: string) {
  if (!text.includes("AC-")) return [];
  const ids: string[] = [];
  const headings: string[] = [];
  let quoteDepth = 0;
  let caption = false;
  let row: string[] | undefined;
  let header = false;
  let columns: number[] = [];
  const blocks = markdown.parse(text, {});
  for (const [index, token] of blocks.entries()) {
    if (token.type === "blockquote_open") quoteDepth++;
    if (token.type === "blockquote_close") quoteDepth--;
    if (quoteDepth) continue;
    if (token.type === "heading_open") {
      const depth = Number(token.tag.slice(1));
      headings.length = depth - 1;
      headings.push(blocks[index + 1]?.content ?? "");
      caption = false;
    }
    if (headings.some(title => example.test(title))) continue;
    if (token.type === "table_open") header = true;
    if (token.type === "tr_open") row = [];
    if (token.type === "inline") {
      if (row) {
        row.push(token.content.trim());
        continue;
      }
      if (!caption) ids.push(...definitions(token));
      caption = example.test(token.content) && /[：:]\s*$/u.test(token.content);
    }
    if (token.type === "tr_close" && row) {
      if (header) columns = tableColumns(row);
      else if (!caption && columns.length && columns.every(column => row?.[column])) {
        const id = row[0];
        if (id && /^AC-[1-9]\d*$/u.test(id)) ids.push(id);
      }
      header = false;
      row = undefined;
    }
    if (token.type === "table_close") caption = false;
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
