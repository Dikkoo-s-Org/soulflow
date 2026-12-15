import { basename, dirname, join, normalize } from "node:path/posix";
import ts from "typescript";
import { scriptFile } from "./snapshot.mjs";

export function references(files) {
  const edges = [];
  const blindSpots = [];
  const names = new Map();
  for (const file of files.keys()) {
    const named = names.get(basename(file)) ?? [];
    named.push(file);
    names.set(basename(file), named);
  }
  for (const [file, text] of files) {
    const observed = new Set();
    function resolve(value, kind, line, trusted = true) {
      if (value.includes("\n")) return;
      const relative = normalize(join(dirname(file), value));
      const target = value.startsWith(".") && files.has(relative) ? relative : files.has(value) ? value : undefined;
      if (target && target !== file) {
        if (!trusted) {
          blindSpots.push({ file, line, kind: "unclassified-reference", evidence: value, candidates: [target],
            reason: "路径字面量未处于已识别的导入或资源读取入口，可能只是样例数据；不纳入调用图。" });
          return;
        }
        const key = `${target}:${kind}`;
        if (!observed.has(key)) edges.push({ from: file, to: target, kind, line });
        observed.add(key);
      } else if (!value.includes("://") && /\.(?:[cm]?[jt]sx?|sh|css|html|json)$/.test(value)) {
        const matches = names.get(basename(value)) ?? [];
        if (matches.length && !value.startsWith("node:")) {
          blindSpots.push({ file, line, kind: "resource-or-mount", evidence: value, candidates: matches,
            reason: "路径未按源码相对路径解析；可能由 HTTP 路由、工作目录或容器挂载提供，不据此确认独占归属。" });
        }
      }
    }
    if (scriptFile.test(file)) {
      const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      function visit(node) {
        const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
        if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          resolve(node.moduleSpecifier.text, node.isTypeOnly || node.importClause?.isTypeOnly ? "type-import" : "import", line);
        } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(tree) === "require")) {
          const argument = node.arguments[0];
          if (argument && ts.isStringLiteralLike(argument)) resolve(argument.text, "dynamic-import", line);
          else blindSpots.push({ file, line, kind: "dynamic-load", evidence: node.getText(tree).slice(0, 240), reason: "动态加载表达式需要运行时复核；静态图不证明没有其他调用方。" });
        } else if (ts.isStringLiteralLike(node)) {
          const parent = node.parent;
          if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) return;
          if (ts.isCallExpression(parent) && (parent.expression.kind === ts.SyntaxKind.ImportKeyword || parent.expression.getText(tree) === "require")) return;
          const loader = (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && /(?:^|\.)(?:URL|readFile|readFileSync|readScripts|fetch|execFile|execFileSync|spawn|spawnSync)$/.test(parent.expression.getText(tree));
          resolve(node.text, "literal-reference", line, Boolean(loader));
        }
        ts.forEachChild(node, visit);
      }
      visit(tree);
    } else {
      for (const match of text.matchAll(/["']([^"'\r\n]+)["']/g)) {
        resolve(match[1], "text-reference", text.slice(0, match.index).split("\n").length);
      }
    }
  }
  return { edges, blindSpots };
}
