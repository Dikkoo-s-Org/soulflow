import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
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

test("AC-1 Git 连接层不直接引用交付层，生产源码遵守既有依赖边界", async () => {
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
        if (sources.has(href)) targets.add(href);
      }
      ts.forEachChild(node, inspect);
    }
    inspect(source);
    return [file.href, targets] as const;
  })));

  const gitDirectory = new URL("connections/git/", root).href;
  const deliveryDirectory = new URL("delivery/", root).href;
  for (const [file, targets] of imports) {
    if (!file.startsWith(gitDirectory)) continue;
    for (const target of targets) {
      assert.ok(!target.startsWith(deliveryDirectory), `src/${sources.get(file)} → src/${sources.get(target)}`);
    }
  }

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

test("AC-2 固定提交的规划目录、复核资料路径和原交付出口符合基线", async t => {
  const { execFile } = await import("node:child_process");
  const { createPlanningFileCatalog, qualitySourcePath } = await import("../../src/connections/git/sources.mts");
  const { deliveryPath } = await import("../../src/connections/git/ticket-files.mts");
  const { deliveryPath: legacyDeliveryPath } = await import("../../src/delivery/plan.mts");
  assert.strictEqual(legacyDeliveryPath, deliveryPath);

  const samples = [
    { path: "src/a.mts", delivery: true, quality: true },
    { path: "tests/a.ts", delivery: true, quality: true },
    { path: "docs/guide.md", delivery: false, quality: true },
    { path: "AGENTS.md", delivery: false, quality: true },
    { path: "src/.hidden.mts", delivery: true, quality: false },
    { path: "src/.private/a.mts", delivery: false, quality: false },
    { path: "src/a.json", delivery: false, quality: false },
  ];
  for (const { path, delivery, quality } of samples) {
    assert.equal(legacyDeliveryPath.test(path), delivery, `deliveryPath: ${path}`);
    assert.equal(qualitySourcePath(path), quality, `qualitySourcePath: ${path}`);
  }

  const repository = await mkdtemp(join(tmpdir(), "soulflow-boundaries-"));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const execGit = promisify(execFile);
  const git = (args: string[]) => execGit("git", ["-C", repository, ...args]);
  await git(["init", "--quiet", "--object-format=sha1", "--template="]);
  for (const { path } of samples) {
    const file = join(repository, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "fixture\n");
  }
  await git(["add", "--force", "--", ...samples.map(({ path }) => path)]);
  await git([
    "-c", "user.name=Soulflow Test", "-c", "user.email=soulflow-test@example.invalid",
    "commit", "--quiet", "--no-gpg-sign", "-m", "Record path fixtures",
  ]);

  const { stdout: revision } = await git(["rev-parse", "HEAD"]);
  const catalog = await createPlanningFileCatalog(repository)(revision.trim(), new AbortController().signal);
  assert.deepEqual(catalog.map(({ path }) => path).sort(), ["src/.hidden.mts", "src/a.mts", "tests/a.ts"]);
});
