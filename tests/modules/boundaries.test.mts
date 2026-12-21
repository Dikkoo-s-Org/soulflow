import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function buildSourceGraph(root: URL, files: string[], readSource: (file: URL) => Promise<string>) {
  const sources = new Map(files.map(name => [new URL(name, root).href, name]));
  const imports = new Map(await Promise.all(files.map(async name => {
    const file = new URL(name, root);
    const source = ts.createSourceFile(name, await readSource(file), ts.ScriptTarget.Latest, true);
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
        if (name.startsWith("connections/git/")) {
          assert.ok(!href.startsWith(new URL("delivery/", root).href), `src/${name} → src/${href.slice(root.href.length)}`);
        }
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

  return { sources, imports };
}

type SourceGraph = Awaited<ReturnType<typeof buildSourceGraph>>;

function assertAcyclic({ sources, imports }: SourceGraph) {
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
}

function reportCandidates({ sources, imports }: SourceGraph, diagnostic: (message: string) => void) {
  const referenced = new Set<string>();
  for (const [file, targets] of imports) {
    for (const target of targets) {
      // 自环仍由循环检查处理，不能视为其他文件对该节点的引用。
      if (target !== file) referenced.add(target);
    }
  }
  const candidates = [...sources]
    .filter(([file]) => !referenced.has(file))
    .map(([, name]) => `src/${name.replaceAll("\\", "/")}`)
    .sort();
  diagnostic(`未被其他生产源码静态引用的候选文件总数：${candidates.length}`);
  for (const path of candidates) diagnostic(path);
  diagnostic("仅供清理前复核，动态加载、CLI 和测试入口需另行核实，不自动删除或阻断");
}

test("AC-1：Git 模块不依赖交付，生产源码无循环，交付不依赖执行，执行不依赖规划", async t => {
  const root = new URL("../../src/", import.meta.url);
  const files = (await readdir(root, { recursive: true })).filter(name => /\.[cm]?[jt]sx?$/.test(name));
  const graph = await buildSourceGraph(root, files, file => readFile(file, "utf8"));
  reportCandidates(graph, message => t.diagnostic(message));
  assertAcyclic(graph);
});

function memoryGraph(entries: [string, string][]) {
  const root = new URL("file:///fixture/src/");
  const contents = new Map(entries.map(([name, source]) => [new URL(name, root).href, source] as const));
  return buildSourceGraph(root, entries.map(([name]) => name), async file => {
    const source = contents.get(file.href);
    assert.ok(source !== undefined);
    return source;
  });
}

function candidateDiagnostics(graph: SourceGraph) {
  const messages: string[] = [];
  reportCandidates(graph, message => messages.push(message));
  return messages;
}

test("[AC-1] [Issue #584] 候选总数、相对路径和稳定排序", async () => {
  const entries: [string, string][] = [
    ["z.mts", 'import "./shared.mts"; import "./shared.mts";'],
    ["shared.mts", "export const marker = 1;"],
    ["nested\\entry.mts", 'import "../shared.mts";'],
    ["A.mts", 'type Marker = import("./types.mts").Marker;'],
    ["types.mts", "export type Marker = string;"],
  ];
  const hint = "仅供清理前复核，动态加载、CLI 和测试入口需另行核实，不自动删除或阻断";
  const expected = [
    "未被其他生产源码静态引用的候选文件总数：3",
    "src/A.mts",
    "src/nested/entry.mts",
    "src/z.mts",
    hint,
  ];
  for (const order of [entries, [...entries].reverse()]) {
    const graph = await memoryGraph(order);
    assert.deepEqual(candidateDiagnostics(graph), expected);
    assert.doesNotThrow(() => assertAcyclic(graph));
  }
  assert.deepEqual(candidateDiagnostics(await memoryGraph([])), [
    "未被其他生产源码静态引用的候选文件总数：0",
    hint,
  ]);
  await assert.rejects(memoryGraph([
    ["delivery/entry.mts", 'import "../execution/worker.mts";'],
    ["execution/worker.mts", "export {};"],
  ]), /delivery\/entry\.mts 引入了 \.\.\/execution\/worker\.mts/);
});

test("[AC-2] [Issue #584] 引用目标、独立入口、孤立文件与循环检查", async () => {
  const graph = await memoryGraph([
    ["entry.mts", 'import "./ordinary.mts"; export * from "./reexport.mts"; void import("./dynamic.mts");'],
    ["ordinary.mts", "export {};"],
    ["reexport.mts", "export const value = 1;"],
    ["dynamic.mts", "export {};"],
    ["isolated.mts", "export {};"],
  ]);
  const hint = "仅供清理前复核，动态加载、CLI 和测试入口需另行核实，不自动删除或阻断";
  assert.deepEqual(candidateDiagnostics(graph), [
    "未被其他生产源码静态引用的候选文件总数：2",
    "src/entry.mts",
    "src/isolated.mts",
    hint,
  ]);
  assert.doesNotThrow(() => assertAcyclic(graph));

  const cycle = await memoryGraph([
    ["a.mts", 'import "./b.mts";'],
    ["b.mts", 'import "./a.mts";'],
  ]);
  assert.deepEqual(candidateDiagnostics(cycle), [
    "未被其他生产源码静态引用的候选文件总数：0",
    hint,
  ]);
  assert.throws(() => assertAcyclic(cycle), { message: "a.mts → b.mts → a.mts" });

  const self = await memoryGraph([["self.mts", 'import "./self.mts";']]);
  assert.deepEqual(candidateDiagnostics(self), [
    "未被其他生产源码静态引用的候选文件总数：1",
    "src/self.mts",
    hint,
  ]);
  assert.throws(() => assertAcyclic(self), { message: "self.mts → self.mts" });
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
  await import("../../src/delivery/plan.mts");
  loadingPlanning = false;
  await import("../../src/connections/git/sources.mts");
  await import("../../src/delivery/execution-contracts.mts");
  await import("../../src/delivery/recovery-history.mts");
  await import("../../src/execution/issue/source-handoff.mts");
  await import("../../src/execution/issue/isolation.mts");
  await import("../../src/execution/candidate/repair-inspection.mts");
  await import("../../src/execution/code-worker/pool.mts");
});

test("AC-2：固定提交的文件目录保留路径规则、字节数、顺序和数量上限", async t => {
  const { qualitySourceFileBytes } = await import("../../src/config/runtime.mts");
  const { createPlanningFileCatalog, qualitySourcePath } = await import("../../src/connections/git/sources.mts");
  const { deliveryPath } = await import("../../src/delivery/plan.mts");
  const { deliveryPath: gitDeliveryPath } = await import("../../src/connections/git/ticket-files.mts");
  assert.strictEqual(deliveryPath, gitDeliveryPath);

  for (const [path, quality, delivery] of [
    ["src/a.ts", true, true],
    ["tests/a.mjs", true, true],
    ["docs/a.md", true, false],
    ["AGENTS.md", true, false],
    ["src/.a.mts", false, true],
    ["src/.dir/a.mts", false, false],
    ["src/a.json", false, false],
  ] as const) {
    assert.equal(qualitySourcePath(path), quality, `质量资料路径：${path}`);
    assert.equal(deliveryPath.test(path), delivery, `交付路径：${path}`);
  }

  const extensions = ["mjs", "mts", "ts", "js", "css", "html"];
  const extensionPaths = extensions.flatMap(extension => [
    `src/extensions/lower-${extension}.${extension}`,
    `src/extensions/upper-${extension}.${extension.toUpperCase()}`,
  ]).sort();
  for (const path of extensionPaths) {
    assert.ok(qualitySourcePath(path), `质量资料路径：${path}`);
    assert.ok(deliveryPath.test(path), `交付路径：${path}`);
  }

  const repository = await mkdtemp(join(tmpdir(), "soulflow-file-catalog-"));
  t.after(() => rm(repository, { recursive: true, force: true }));
  const execGit = promisify(execFile);
  const git = (...args: string[]) => execGit("git", ["-C", repository,
    "-c", "user.name=Catalog Test", "-c", "user.email=catalog-test@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", "-c", "core.filemode=true", ...args]);
  await git("init", "--quiet", "--object-format=sha1");

  for (const directory of ["docs", "src/.dir", "src/extensions", "tests"]) {
    await mkdir(join(repository, directory), { recursive: true });
  }
  for (const [path, contents] of Object.entries({
    "AGENTS.md": "agents",
    "docs/a.md": "docs",
    "src/.a.mts": "hidden",
    "src/.dir/a.mts": "hidden dir",
    "src/a.json": "{}",
    "src/a.ts": "汉字\n",
    "src/run.js": "#!/bin/sh\n",
    "tests/a.mjs": "test\n",
  })) {
    await writeFile(join(repository, path), contents);
  }
  for (const path of extensionPaths) await writeFile(join(repository, path), "x");
  await chmod(join(repository, "src/run.js"), 0o755);
  await symlink("a.ts", join(repository, "src/link.ts"));
  await writeFile(join(repository, "src/large.ts"), Buffer.alloc(qualitySourceFileBytes() + 1, 0x61));
  await git("add", "--force", "--", ".");
  await git("commit", "--quiet", "-m", "File catalog fixture");
  const revision = (await git("rev-parse", "HEAD")).stdout.trim();
  await writeFile(join(repository, "src/a.ts"), "working tree changed\n");

  const catalog = createPlanningFileCatalog(repository);
  const { signal } = new AbortController();
  assert.deepEqual(await catalog(revision, signal, [
    "tests/a.mjs", "src/a.ts", "tests/a.mjs", "src/link.ts", "src/large.ts",
  ]), [
    { path: "tests/a.mjs", size: 5 },
    { path: "src/a.ts", size: 7 },
    { path: "src/.a.mts", size: 6 },
    ...extensionPaths.map(path => ({ path, size: 1 })),
    { path: "src/run.js", size: 10 },
  ]);

  const bulkPaths = Array.from({ length: 241 }, (_, index) => `src/catalog/${String(index).padStart(3, "0")}.ts`);
  await mkdir(join(repository, "src/catalog"));
  for (const path of bulkPaths) await writeFile(join(repository, path), "x");
  await git("add", "--force", "--", "src/catalog");
  await git("commit", "--quiet", "-m", "File catalog limit fixture");
  const bulkRevision = (await git("rev-parse", "HEAD")).stdout.trim();

  assert.deepEqual(await catalog(bulkRevision, signal), [
    { path: "src/.a.mts", size: 6 },
    { path: "src/a.ts", size: 7 },
    ...bulkPaths.slice(0, 238).map(path => ({ path, size: 1 })),
  ]);
  await assert.rejects(catalog(bulkRevision, signal, bulkPaths), {
    message: "工单校验未通过：正文声明了 241 个合规文件，选单目录上限为 240 个。",
  });
});
