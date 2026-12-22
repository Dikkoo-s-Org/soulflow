import MarkdownIt, { type Token } from "markdown-it";
import type { Flow } from "./state.mts";

// 只解析块结构，不渲染 HTML。代码块、注释、引文和表格里的引用都不属于普通定义行。
const markdown = new MarkdownIt({ html: true });
const exampleHeading = /示例|举例|样例|反例|例如|交叉引用|\bexamples?\b/iu;
const exampleCaption = /^(?:例如|举例)|(?:示例|举例|样例|反例|例如|交叉引用|\bexamples?\b)(?:如下|表格|说明)?(?:$|[：:。()（）])/iu;
const identifier = /^\[?(AC-[1-9]\d*)\b\]?/u;

function substantive(value = "") {
  const body = value.replace(/^[\s：:、.．-]+/u, "").trim();
  return !!body && !/^(?:同上|(?:参见|见|参考|引用|详见|同|至|依赖)?\s*\[?AC-\d+\b)/u.test(body);
}

function visibleLines(block: Token) {
  // 链接或代码里的编号不能作为行首定义，但必须保留其可见文本，才能识别「参见 AC-1」。
  const lines = [];
  let text = "";
  let linked = false;
  let plain = true;
  for (const part of block.children ?? []) {
    if (part.type === "link_open") linked = true;
    if (part.type === "link_close") linked = false;
    if (part.type === "text" || part.type === "code_inline") {
      if (!text.trim() && (linked || part.type === "code_inline")) plain = false;
      text += part.content;
    }
    if (part.type === "softbreak" || part.type === "hardbreak") {
      lines.push({ text: text.trim(), plain });
      text = "";
      plain = true;
    }
  }
  lines.push({ text: text.trim(), plain });
  return lines;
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
  const exampleSections: boolean[] = [];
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
      exampleSections.length = depth - 1;
      const inline = blocks[index + 1];
      const title = inline ? visibleLines(inline).map(line => line.text).join(" ") : "";
      exampleSections.push(!identifier.test(title) && exampleHeading.test(title));
    }
    if (exampleSections.includes(true)) continue;
    if (token.type === "table_open") header = true;
    if (token.type === "tr_open") row = [];
    if (token.type === "inline") {
      const lines = visibleLines(token);
      if (row) {
        const cell = lines[0];
        row.push(cell && (row.length || cell.plain) ? cell.text : "");
        continue;
      }
      let caption = false;
      for (const line of lines) {
        const match = line.plain ? identifier.exec(line.text) : null;
        if (match?.[1] && !caption && substantive(line.text.slice(match[0].length))) ids.push(match[1]);
        if (!match && exampleCaption.test(line.text)) caption = true;
      }
      // 用 Markdown 块边界排除示例说明后的整张表格或整个列表。
      const next = blocks[index + 2];
      if (caption && exampleCaption.test(lines.at(-1)?.text ?? "") && blocks[index - 1]?.type === "paragraph_open"
        && next?.map && next.type !== "heading_open") {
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
