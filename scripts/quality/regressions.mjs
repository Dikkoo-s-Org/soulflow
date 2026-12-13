import ts from "typescript";
import { sha256Hex } from "../../src/integrity/sha256.mts";

const rules = {
  errorText: "按异常类型或错误码处理失败，不匹配 message 文案",
  criteriaLimit: "复用 maxAcceptanceCriteria 判断验收项上限",
  identifier: "复用 Git 对象、摘要或 UUID 的共享格式校验",
  sha256: "复用 src/integrity/sha256.mts 的 sha256Hex",
  fieldSet: "直接校验必需和可选字段，避免排序后以逗号拼成字段表",
};

function propertyCall(node, name) {
  return node && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === name ? node : undefined;
}

function literalArgument(call, text) {
  const first = call?.arguments[0];
  return call?.arguments.length === 1 && first && ts.isStringLiteralLike(first) && first.text === text;
}

function cryptoBindings(source) {
  const named = new Set();
  const namespace = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)
      || !["crypto", "node:crypto"].includes(statement.moduleSpecifier.text)) continue;
    const binding = statement.importClause?.namedBindings;
    if (statement.importClause?.name) namespace.add(statement.importClause.name.text);
    if (binding && ts.isNamespaceImport(binding)) namespace.add(binding.name.text);
    if (binding && ts.isNamedImports(binding)) {
      for (const element of binding.elements) {
        if ((element.propertyName ?? element.name).text === "createHash") named.add(element.name.text);
      }
    }
  }
  return { named, namespace };
}

function directHexDigest(node, bindings) {
  if (!literalArgument(propertyCall(node, "digest"), "hex")) return false;
  const update = propertyCall(node.expression.expression, "update");
  if (update?.arguments.length !== 1) return false;
  const hash = update.expression.expression;
  if (!ts.isCallExpression(hash) || !literalArgument(hash, "sha256")) return false;
  const fn = hash.expression;
  if (ts.isIdentifier(fn)) return bindings.named.has(fn.text);
  return ts.isPropertyAccessExpression(fn) && fn.name.text === "createHash"
    && ts.isIdentifier(fn.expression) && bindings.namespace.has(fn.expression.text);
}

function sortedFieldList(node) {
  if (!propertyCall(node, "join") || (node.arguments.length && !literalArgument(node, ","))) return false;
  const sorted = propertyCall(node.expression.expression, "sort");
  if (sorted?.arguments.length !== 0) return false;
  const base = sorted.expression.expression;
  const keys = propertyCall(propertyCall(base, "filter")?.expression.expression ?? base, "keys");
  return !!keys && keys.arguments.length === 1
    && ts.isIdentifier(keys.expression.expression) && keys.expression.expression.text === "Object";
}

function messageProperty(node) {
  return ts.isPropertyAccessExpression(node) && node.name.text === "message" && ts.isIdentifier(node.expression);
}

function checksErrorText(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const { name, expression } = node.expression;
  const first = node.arguments[0];
  if (!first) return false;
  if (name.text === "test" || name.text === "exec" || (name.text === "includes" && ts.isArrayLiteralExpression(expression))) {
    return messageProperty(first);
  }
  return ["startsWith", "includes", "endsWith", "match", "search"].includes(name.text) && messageProperty(expression);
}

function inlineCriteriaLimit(node) {
  if (!ts.isBinaryExpression(node) || ![ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
    ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken].includes(node.operatorToken.kind)) return false;
  const limit = ts.isNumericLiteral(node.right) ? node.right : ts.isNumericLiteral(node.left) ? node.left : undefined;
  if (!limit || Number(limit.text) <= 1) return false;
  const length = limit === node.right ? node.left : node.right;
  if (!length || !ts.isPropertyAccessExpression(length) || length.name.text !== "length") return false;
  const list = length.expression;
  return ts.isIdentifier(list) ? list.text === "criteria" : ts.isPropertyAccessExpression(list) && list.name.text === "criteria";
}

function copiedIdentifier(node, path) {
  if (!ts.isRegularExpressionLiteral(node) || path.startsWith("src/workbench/public/")) return false;
  const pattern = node.text.replaceAll("[0-9a-f]", "[a-f0-9]").replaceAll("[a-f\\d]", "[a-f0-9]");
  if (pattern === "/^[a-f0-9]{40,64}$/") return true;
  if (pattern === "/^[a-f0-9]{40}$/" || pattern === "/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/") {
    return path !== "src/connections/git/object-id.mts";
  }
  if (pattern === "/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/") return path !== "src/audit/checkpoint-validation.mts";
  if (pattern !== "/^[a-f0-9]{64}$/" || path === "src/integrity/sha256.mts") return false;
  // 设备配对码不是内容摘要，保持独立的协议定义。
  return !(path === "src/execution/remote/handoff.mts" && ts.isVariableDeclaration(node.parent) && node.parent.name.text === "keyFormat");
}

function tokens(node, source) {
  const result = [];
  function visit(part) {
    if (part.kind === ts.SyntaxKind.SemicolonToken) return;
    if (ts.isStringLiteral(part)) {
      result.push(["string", part.text]);
      return;
    }
    const children = part.getChildren(source);
    if (children.length) children.forEach(visit);
    else if (part.kind !== ts.SyntaxKind.SyntaxList) result.push(part.getText(source));
  }
  visit(node);
  return result;
}

function fingerprint(parts) {
  return sha256Hex(JSON.stringify(parts));
}

function functionScope(node) {
  let scope = node;
  while (scope.parent && !ts.isFunctionLike(scope)) scope = scope.parent;
  return scope;
}

export function inspectSources(files) {
  const findings = [];
  const comparisons = new Set([
    ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
  ]);
  for (const { path, content } of files) {
    const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
    const bindings = cryptoBindings(source);
    const fieldLists = [];
    const comparedNames = new Map();
    const site = node => `${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`;
    function add(rule, node) {
      findings.push({ key: `${rule} ${path} ${fingerprint(tokens(node, source))}`, site: site(node), message: rules[rule] });
    }
    function markCompared(node) {
      if (ts.isIdentifier(node)) {
        const scope = functionScope(node);
        const names = comparedNames.get(scope) ?? new Set();
        names.add(node.text);
        comparedNames.set(scope, names);
      } else if (sortedFieldList(node)) add("fieldSet", node);
    }
    function inspect(node) {
      if (checksErrorText(node)) add("errorText", node);
      if (inlineCriteriaLimit(node)) add("criteriaLimit", node);
      if (copiedIdentifier(node, path)) add("identifier", node);
      if (ts.isCallExpression(node)) {
        if (path !== "src/integrity/sha256.mts" && directHexDigest(node, bindings)) add("sha256", node);
        if (sortedFieldList(node)) fieldLists.push(node);
        const includes = propertyCall(node, "includes");
        if (includes?.arguments.length === 1 && ts.isArrayLiteralExpression(includes.expression.expression)
          && includes.expression.expression.elements.every(element => ts.isStringLiteralLike(element))) {
          markCompared(includes.arguments[0]);
        }
      }
      if (ts.isBinaryExpression(node) && comparisons.has(node.operatorToken.kind)) {
        for (const [expression, other] of [[node.left, node.right], [node.right, node.left]]) {
          if (!ts.isStringLiteralLike(other) && !ts.isTemplateExpression(other)) continue;
          if (messageProperty(expression)) add("errorText", node);
          markCompared(expression);
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
    for (const list of fieldLists) {
      const parent = ts.isConditionalExpression(list.parent) ? list.parent : list;
      const declaration = parent.parent;
      if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)
        && comparedNames.get(functionScope(declaration))?.has(declaration.name.text)) add("fieldSet", list);
    }
  }
  return findings;
}

export function regressions(findings, baseline) {
  const remaining = new Map();
  for (const key of baseline) remaining.set(key, (remaining.get(key) ?? 0) + 1);
  return findings.filter(({ key }) => {
    const accepted = remaining.get(key) ?? 0;
    if (!accepted) return true;
    remaining.set(key, accepted - 1);
    return false;
  });
}
