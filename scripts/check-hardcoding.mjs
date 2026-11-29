import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { basename } from "node:path";
import ts from "typescript";

const credentialSignature = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{32,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/;
const sensitiveName = /^(?:password|passphrase|apiKey|accessToken|refreshToken|authToken|clientSecret|secret|token|(?:.*_)?(?:password|api_key|token|secret|private_key)|SOULFLOW_MEMBER_(?:IMPLEMENTER|REVIEWER)_KEY)$/i;
const machinePath = /(?:\/(?:Users|home)\/[\w.-]+|[A-Z]:[\\/]+Users[\\/]+[\w.-]+)/i;
const fixedModel = /\b(?:gpt-\d[\w.-]*|claude-(?:sonnet|opus|haiku)-[\w.-]+)\b/i;
const operationalName = /^(?:(?:.*_)?(?:host|hostname|port|model|repo|repository)|(?:listen|server|demo|lan)Port|(?:execution|planning|quality)Model|githubRepo)$/i;
const scriptFile = /\.(?:[cm]?[jt]sx?)$/i;
const ticketField = /^(?:(?:github_?)?(?:issue|pull)(?:_?(?:number|id))?)$/i;

function fieldName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return node.argumentExpression?.text;
  return node.text;
}

function locationRule(value) {
  if (machinePath.test(value)) return "machine-path";
  if (fixedModel.test(value)) return "fixed-model";
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.test(value)) return "fixed-identifier";
  if ((value.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? [])
    .some(ip => isIPv4(ip) && ip !== "127.0.0.1")) return "fixed-ip";
  // GitHub 适配器可以拼接运行时仓库；具体 owner/repo 应从配置或 origin 取得。
  if (/(?:github\.com[/:])[\w.-]+\/[\w.-]+/i.test(value)) return "fixed-repository";
  for (const match of value.matchAll(/\b(?:https?|wss?|postgres(?:ql)?|redis|mongodb):\/\/(\[[\da-f:]+\]|[\w.-]+(?::\d+)?)(?![\w.\\-])/gi)) {
    if (match[1].toLowerCase() !== "github.com") return "fixed-endpoint";
  }
}

function inspectScript(file, content, report) {
  const source = file.endsWith(".json") ? ts.parseJsonText(file, content)
    : ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  function check(node) {
    const emit = rule => report(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule);
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const rule = locationRule(node.text);
      if (rule) emit(rule);
    }
    const assignment = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    const value = assignment ? node.right : node.initializer;
    const target = assignment ? node.left : node.name;
    if (value && target) {
      const name = fieldName(target);
      if (["timeout", "timeoutMs"].includes(name) && ts.isNumericLiteral(value)) emit("literal-execution-timer");
      if (name && ts.isStringLiteralLike(value) && value.text.trim() && sensitiveName.test(name)) emit("literal-credential");
      if (name && operationalName.test(name) && (ts.isStringLiteralLike(value) && value.text && value.text !== "127.0.0.1"
        || ts.isNumericLiteral(value))) emit("literal-setting");
      if (name && ticketField.test(name) && ts.isNumericLiteral(value) && Number(value.text) > 0) emit("fixed-ticket");
    }
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind)
      && ts.isNumericLiteral(node.right) && Number(node.right.text) > 0
      && (ticketField.test(fieldName(node.left)) || /\b(?:issue|pull)\.number$/.test(node.left.getText(source)))) emit("fixed-ticket");
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)
      && (ts.isNumericLiteral(node.right) || ts.isStringLiteralLike(node.right) && node.right.text)
      && /\b(?:process\.env|runtimeSetting\s*\(|env\.|env\[)/.test(node.left.getText(source))) emit("inline-env-default");
    if (ts.isCallExpression(node)) {
      const [setting, fallback] = node.arguments;
      const callee = node.expression.getText(source);
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "listen"
        && setting && ts.isNumericLiteral(setting) && Number(setting.text) !== 0) emit("literal-listen-port");
      if (setting && ts.isStringLiteralLike(setting) && setting.text.startsWith("SOULFLOW_")
        && fallback && ts.isNumericLiteral(fallback) && callee !== "runtimeInteger") emit("inline-env-default");
      if (file.startsWith("src/execution/") && (
        callee === "AbortSignal.timeout" && setting && ts.isNumericLiteral(setting)
        || ["setTimeout", "setInterval"].includes(callee) && fallback && ts.isNumericLiteral(fallback)
      )) emit("literal-execution-timer");
    }
    ts.forEachChild(node, check);
  }
  check(source);
}

function inspect(file) {
  const findings = new Set();
  const report = (line, rule) => findings.add(`${file}:${line} [${rule}]`);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return findings;
  // 私有配置若被加入版本控制，按文件名阻断，避免读取或输出内容。
  if (/^\.env(?:\.|$)/.test(basename(file)) && !file.endsWith(".example")) {
    report(1, "private-env-file");
    return findings;
  }
  if (!stat.isFile() || /\.(?:png|jpe?g|gif|webp|ico|pdf|zip)$/i.test(file)) return findings;
  const bytes = readFileSync(file);
  if (bytes.includes(0)) return findings;
  const content = bytes.toString("utf8");
  const fixture = /(?:^|\/)(?:tests?|__tests__|fixtures)\//.test(file) || /(?:^|\/)test_[^/]+\.py$|\.(?:test|spec)\.[^/]+$/.test(file);
  const operational = !fixture && !file.startsWith("docs/") && !file.endsWith(".md")
    && file !== "package-lock.json" && file !== ".env.example";
  const structured = scriptFile.test(file) || file.endsWith(".json");
  for (const [index, line] of content.split(/\r?\n/).entries()) {
    if (credentialSignature.test(line)) report(index + 1, "credential-signature");
    if ((operational && !structured || file === ".env.example") && !line.trimStart().startsWith("#")) {
      const rule = locationRule(line);
      if (rule) report(index + 1, rule);
      const setting = /^\s*(?:export\s+)?["']?([\w-]+)["']?\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|([^#\s,}]+))/.exec(line);
      if (setting) {
        const literal = setting[2] ?? setting[3] ?? setting[4];
        if (!literal || literal.startsWith("$")) continue;
        // Python 赋值右侧可以是函数调用；只有带引号的字符串是固定凭据。
        if (sensitiveName.test(setting[1]) && (!file.endsWith(".py") || setting[4] === undefined)) report(index + 1, "literal-credential");
        if (operational && operationalName.test(setting[1]) && (setting[4] === undefined || /^[\w./-]+$/.test(literal))
          && (!file.endsWith(".py") || setting[4] === undefined || /^\d+$/.test(literal))) report(index + 1, "literal-setting");
      }
    }
  }
  if (operational && structured) inspectScript(file, content, report);
  return findings;
}

// 只展开 Git 管理的文件和未被忽略的新文件，避免遍历本机凭据和运行产物。
const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8" })
  .split("\0").filter(Boolean);
let count = 0;
for (const file of new Set(files)) {
  for (const finding of inspect(file)) {
    console.error(finding);
    count++;
  }
}
console.log(`硬编码检查发现 ${count} 处违规。`);
if (count) process.exitCode = 1;
