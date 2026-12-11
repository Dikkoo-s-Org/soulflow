import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";

test("审计模块不导入上层业务实现或类型", async () => {
  const audit = new URL("../../src/audit/", import.meta.url);
  const config = new URL("../../src/config/workbench.mts", import.meta.url).href;
  for (const name of await readdir(audit, { recursive: true })) {
    if (!name.endsWith(".mts")) continue;
    const file = new URL(name, audit);
    const source = await readFile(file, "utf8");
    // 类型导入在运行前消失，必须检查源码中的依赖。
    for (const { fileName } of ts.preProcessFile(source, true).importedFiles) {
      const target = new URL(fileName, file).href;
      assert.ok(fileName.startsWith("node:") || (fileName.startsWith(".") && (target.startsWith(audit.href) || target === config)),
        `${name} 引入了 ${fileName}`);
    }
  }
});

test("生产源码无循环，Git、交付和执行模块遵守依赖方向", async () => {
  const root = new URL("../../src/", import.meta.url);
  const files = (await readdir(root, { recursive: true })).filter(name => /\.[cm]?[jt]sx?$/.test(name));
  const sources = new Map(files.map(name => [new URL(name, root).href, name]));
  const imports = new Map(await Promise.all(files.map(async name => {
    const file = new URL(name, root);
    const source = ts.createSourceFile(name, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
    const targets = new Set<string>();
    function inspect(node: ts.Node) {
      let specifier: ts.Node | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) specifier = node.arguments[0];
      if (name.startsWith("planning/") && specifier && ts.isStringLiteralLike(specifier)) {
        assert.doesNotMatch(specifier.text, /^(?:node:)?child_process$/, `${name} 直接调用子进程`);
      }
      if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith(".")) {
        const href = new URL(specifier.text, file).href;
        if (name.startsWith("delivery/")) {
          assert.ok(!href.startsWith(new URL("execution/", root).href), `${name} 引入了 ${specifier.text}`);
        }
        if (name.startsWith("planning/")) {
          assert.ok(!href.startsWith(new URL("execution/", root).href), `${name} 引入了 ${specifier.text}`);
        }
        if (name.startsWith("execution/")) {
          assert.ok(!href.startsWith(new URL("planning/", root).href), `${name} 引入了 ${specifier.text}`);
        }
        if (name.startsWith("connections/git/") && href.startsWith(new URL("delivery/", root).href)) {
          // #348 的旧边尚在交付中，保留唯一现有入口；其他反向依赖会失败。
          const edge = `${name} → ${sources.get(href) ?? href}`;
          assert.equal(edge, "connections/git/sources.mts → delivery/plan.mts", `Git 适配层反向依赖交付层：${edge}`);
        }
        if (sources.has(href)) targets.add(href);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
    return [file.href, targets] as const;
  })));

  const stack: string[] = [];
  const complete = new Set<string>();
  function visit(file: string) {
    if (complete.has(file)) return;
    const cycleStart = stack.indexOf(file);
    if (cycleStart >= 0) assert.fail([...stack.slice(cycleStart), file].map(href => sources.get(href)).join(" → "));
    stack.push(file);
    for (const target of imports.get(file) ?? []) visit(target);
    stack.pop();
    complete.add(file);
  }
  for (const file of imports.keys()) visit(file);
});

test("规划、恢复和执行辅助模块可以脱离 SQLite、Codex 与交付执行器加载", async t => {
  const src = new URL("../../src/", import.meta.url).href;
  const tickets = new URL("../../src/planning/tickets/", import.meta.url).href;
  let loadingRecovery = true;
  let loadingPlanning = false;
  const adapters = new Set([
    "node:sqlite",
    new URL("../../src/execution/issue/deliver.mts", import.meta.url).href,
    new URL("../../src/execution/issue/verify.mts", import.meta.url).href,
    new URL("../../src/workbench/review-adapters/quality.mts", import.meta.url).href,
    new URL("../../src/execution/codex/attempt.mts", import.meta.url).href,
    new URL("../../src/execution/codex/admission.mts", import.meta.url).href,
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      assert.ok(!adapters.has(result.url), `${context.parentURL} 引入了 ${result.url}`);
      if (loadingPlanning) assert.notEqual(result.url, "node:child_process", `${context.parentURL} 引入了 ${result.url}`);
      if (loadingRecovery && result.url.startsWith(src)) {
        assert.ok(!result.url.startsWith(tickets), `${context.parentURL} 引入了 ${result.url}`);
        assert.ok(!result.url.startsWith(new URL("execution/", src).href), `${context.parentURL} 引入了 ${result.url}`);
        assert.doesNotMatch(result.url.slice(src.length), /^(?:connections\/.*github|execution\/.*codex|(?:github|codex)\/)/i,
          `${context.parentURL} 引入了 ${result.url}`);
      }
      return result;
    },
  });
  t.after(() => hooks.deregister());
  await import("../../src/delivery/issue/recovery.mts");
  await import("../../src/delivery/device-wait.mts");
  loadingRecovery = false;
  loadingPlanning = true;
  await import("../../src/planning/github-selection.mts");
  await import("../../src/planning/project-context.mts");
  await import("../../src/planning/delivery-review.mts");
  loadingPlanning = false;
  await import("../../src/connections/git/sources.mts");
  await import("../../src/delivery/plan.mts");
  await import("../../src/delivery/execution-contracts.mts");
  await import("../../src/delivery/recovery-history.mts");
  await import("../../src/execution/issue/source-handoff.mts");
  await import("../../src/execution/issue/isolation.mts");
  await import("../../src/execution/candidate/repair-inspection.mts");
  await import("../../src/execution/code-worker/pool.mts");
});
