import { gitObjectIdPattern } from "../connections/git/object-id.mts";
import { sha256Hex } from "../integrity/sha256.mts";
import { execFile } from "node:child_process";
import { basename, posix } from "node:path";
import type * as TS from "typescript";
import { promisify } from "node:util";
import { localGitTimeoutMs, planningSnapshotTimeoutMs, qualitySourceInputBytes, runtimeInteger } from "../config/runtime.mts";
import type { ProjectEvidence, PlanningSourceFile } from "../planning/project-context.mts";
import { qualitySourcePath, qualitySources } from "../connections/git/sources.mts";

const git = promisify(execFile);
const sourceName = /(?<![\w./\\])(?:[a-z\d_.-]+\/)*(?:AGENTS\.md|[a-z\d_-][a-z\d_.-]*\.(?:mts|mjs|md|html|css|ts|js|json))(?![\w./\\])/gi;

export async function freezePlanningSources(workspace: string, revision: string, material: readonly string[],
  limit = runtimeInteger("SOULFLOW_PLANNING_SOURCE_MAX_FILES", 1, 12)) {
  const references = [...new Set(material.flatMap(text => [...text.matchAll(sourceName)].map(match => match[0])))];
  if (!references.length || !gitObjectIdPattern.test(revision)) return;
  const { stdout } = await git("git", ["-C", workspace, "ls-tree", "-r", "--name-only", revision], {
    timeout: localGitTimeoutMs(), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
  });
  const catalog = new Set(stdout.split("\n").filter(qualitySourcePath));
  const simple = new Map<string, string | null>();
  for (const path of catalog) {
    const name = basename(path);
    simple.set(name, simple.has(name) ? null : path);
  }
  const paths = [...new Set(references.flatMap(reference => {
    if (catalog.has(reference)) return [reference];
    // 对缩写只在文件名唯一时补全。明确路径找不到时仍标出缺证。
    const path = reference.includes("/") ? (qualitySourcePath(reference) ? reference : undefined) : simple.get(reference);
    return path ? [path] : [];
  }))];
  if (!paths.length) return;
  const requested = paths.slice(0, limit);
  const contents = await qualitySources(workspace, revision, requested, AbortSignal.timeout(planningSnapshotTimeoutMs()));
  return { files: requested.map((path): PlanningSourceFile => {
    const text = contents[path];
    return typeof text === "string" ? { path, status: "read", bytes: Buffer.byteLength(text), sha256: sha256Hex(text) }
      : { path, status: "unavailable" };
  }), omitted: paths.length - requested.length };
}

type PlanningCompiler = typeof import("typescript");
type SourceLocation = { path: string; line: number };
type DefinitionNavigation = {
  symbol: string;
  call: SourceLocation;
  definition: SourceLocation;
  reason: string;
};
type FunctionDefinition = { node: TS.Node; viaNamedExport?: boolean };
type FrozenPlanningInputOptions = {
  loadCompiler?: () => Promise<PlanningCompiler>;
  maxBytes?: number;
};

const frozenRoot = "/frozen-planning/";
const planningTestPath = /\.(?:test|spec)\.mts$/;
// 编译器遇到重复声明或导出冲突时仍可能返回其中一个符号。
const bindingConflicts = new Set([2300, 2308, 2323, 2393, 2440, 2451, 2484, 2528]);

function appendDefinitionNavigation(compiler: PlanningCompiler, contents: Record<string, string>,
  append: (entry: DefinitionNavigation) => boolean) {
  const files = new Map<string, string>();
  for (const [path, text] of Object.entries(contents)) {
    if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)) files.set(`${frozenRoot}${path}`, text);
  }
  const program = compiler.createProgram([...files.keys()], {
    module: compiler.ModuleKind.NodeNext, noEmit: true, allowJs: true, checkJs: true,
    allowImportingTsExtensions: true, noLib: true, types: [],
  }, {
    getSourceFile(name, version) {
      const text = files.get(name);
      return text === undefined ? undefined : compiler.createSourceFile(name, text, version, true);
    },
    fileExists: name => files.has(name),
    readFile: name => files.get(name),
    getDefaultLibFileName: () => `${frozenRoot}lib.d.ts`,
    getCurrentDirectory: () => frozenRoot,
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
    writeFile() {},
  });
  const checker = program.getTypeChecker();
  const reliability = new Map<TS.SourceFile, boolean>();

  function reliable(file: TS.SourceFile) {
    const cached = reliability.get(file);
    if (cached !== undefined) return cached;
    // 跳过可能抑制冲突诊断的文件，不能把没有报错当成唯一绑定。
    const result = !/@ts-(?:nocheck|ignore|expect-error)\b/i.test(file.text)
      && program.getSyntacticDiagnostics(file).length === 0
      && !program.getSemanticDiagnostics(file).some(diagnostic => bindingConflicts.has(diagnostic.code));
    reliability.set(file, result);
    return result;
  }

  function importReference(declaration: TS.Declaration) {
    const named = compiler.isImportSpecifier(declaration) ? declaration : undefined;
    const clause = named ? named.parent.parent : compiler.isImportClause(declaration) ? declaration : undefined;
    if (!clause || clause.isTypeOnly || named?.isTypeOnly) return;
    const statement = clause.parent;
    if (!compiler.isImportDeclaration(statement) || !compiler.isStringLiteral(statement.moduleSpecifier)) return;
    return { specifier: statement.moduleSpecifier, name: named ? (named.propertyName ?? named.name).text : "default" };
  }

  function moduleDefinition(specifier: TS.Expression, name: string, visited: Set<TS.Symbol>): FunctionDefinition | undefined {
    if (!compiler.isStringLiteral(specifier) || !/^\.\.?\//.test(specifier.text) || specifier.text.includes("\\")) return;
    const origin = specifier.getSourceFile().fileName.slice(frozenRoot.length);
    const relative = posix.join(posix.dirname(origin), specifier.text);
    if (relative === ".." || relative.startsWith("../")) return;
    const module = checker.getSymbolAtLocation(specifier);
    const file = module?.declarations?.[0];
    if (module?.declarations?.length !== 1 || !file || !compiler.isSourceFile(file)
      || !files.has(file.fileName) || !reliable(file)) return;
    // TypeScript 可能优先把 .mjs 映射到 .mts。原路径也在清单时不能替调用方二选一。
    const explicit = frozenRoot + relative;
    if (files.has(explicit) && file.fileName !== explicit) return;
    const exported = checker.getExportsOfModule(module).find(candidate => candidate.name === name);
    // 只沿当前模块声明的导出定位，避免从通配转导出中选择一个候选。
    if (!exported?.declarations?.length || !exported.declarations.every(declaration => declaration.getSourceFile() === file)) return;
    return bindingDefinition(exported, visited);
  }

  function bindingDefinition(symbol: TS.Symbol | undefined, visited: Set<TS.Symbol>): FunctionDefinition | undefined {
    if (!symbol?.declarations?.length || visited.has(symbol)) return;
    visited.add(symbol);
    const declarations = symbol.declarations;
    const [declaration] = declarations;
    if (!declaration) return;
    if (declarations.every(compiler.isFunctionDeclaration)) {
      const implementations = declarations.filter(item => item.body);
      const implementation = implementations[0];
      if (implementations.length === 1 && implementation) return { node: implementation.name ?? implementation };
      return;
    }
    if (declarations.length !== 1) return;
    const imported = importReference(declaration);
    if (imported) return moduleDefinition(imported.specifier, imported.name, visited);
    if (compiler.isExportSpecifier(declaration)) {
      const statement = declaration.parent.parent;
      if (declaration.isTypeOnly || statement.isTypeOnly) return;
      const definition = statement.moduleSpecifier
        ? moduleDefinition(statement.moduleSpecifier, (declaration.propertyName ?? declaration.name).text, visited)
        : bindingDefinition(checker.getExportSpecifierLocalTargetSymbol(declaration), visited);
      return definition && { ...definition, viaNamedExport: true };
    }
    if (compiler.isExportAssignment(declaration) && !declaration.isExportEquals) {
      const expression = declaration.expression;
      if (compiler.isIdentifier(expression)) return bindingDefinition(checker.getSymbolAtLocation(expression), visited);
      if (compiler.isArrowFunction(expression) || compiler.isFunctionExpression(expression)) return { node: expression };
    }
    if (compiler.isVariableDeclaration(declaration) && (declaration.parent.flags & compiler.NodeFlags.Const)) {
      const initializer = declaration.initializer;
      if (initializer && (compiler.isArrowFunction(initializer) || compiler.isFunctionExpression(initializer))) {
        return { node: declaration.name };
      }
    }
  }

  function location(node: TS.Node): SourceLocation {
    const file = node.getSourceFile();
    return { path: file.fileName.slice(frozenRoot.length), line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 };
  }

  function navigation(callee: TS.Expression): DefinitionNavigation | undefined {
    if (!compiler.isIdentifier(callee)) return;
    const declarations = checker.getSymbolAtLocation(callee)?.declarations;
    const declaration = declarations?.length === 1 ? declarations[0] : undefined;
    const reference = declaration && importReference(declaration);
    if (!reference) return;
    const definition = moduleDefinition(reference.specifier, reference.name, new Set());
    if (!definition) return;
    const route = definition.viaNamedExport ? "，沿具名导出" : "";
    return { symbol: callee.text, call: location(callee), definition: location(definition.node),
      reason: `相对导入 ${reference.specifier.text} 的 ${reference.name}${route}，定位到唯一函数实现。` };
  }

  function visit(node: TS.Node): true | undefined {
    if (compiler.isCallExpression(node)) {
      const entry = navigation(node.expression);
      if (entry && !append(entry)) return true;
    }
    return compiler.forEachChild(node, visit);
  }
  for (const path of files.keys()) {
    if (!planningTestPath.test(path)) continue;
    const source = program.getSourceFile(path);
    if (source && reliable(source) && visit(source)) break;
  }
}

async function loadPlanningCompiler(): Promise<PlanningCompiler> {
  return (await import("typescript")).default;
}

export async function frozenPlanningInput(workspace: string, evidence: ProjectEvidence | undefined,
  { loadCompiler = loadPlanningCompiler, maxBytes = Infinity }: FrozenPlanningInputOptions = {}) {
  const revision = evidence?.repository?.revision;
  const manifest = evidence?.planningSources?.files.filter(entry => entry.status === "read");
  if (!revision || !manifest?.length) return;
  const sourceLimit = qualitySourceInputBytes();
  const contents = await qualitySources(workspace, revision, manifest.map(entry => entry.path),
    AbortSignal.timeout(planningSnapshotTimeoutMs()), sourceLimit);
  if (!manifest.every(entry => typeof contents[entry.path] === "string" && sha256Hex(contents[entry.path] ?? "") === entry.sha256)) {
    throw Error("固定规划源码资料已不可读，请重新绑定项目资料。");
  }
  const original = JSON.stringify({ kind: "frozen-planning-sources", revision, files: contents });
  const limit = Math.min(sourceLimit, maxBytes);
  const originalBytes = Buffer.byteLength(original);
  if (originalBytes > limit) throw Error("固定规划源码资料超过输入字节预算，请重新绑定项目资料。");

  const prefix = ',"definitionNavigation":[';
  // 原包末尾的大括号会复用。预算额外计入数组的前缀、右括号、逗号和已转义条目。
  let remaining = limit - originalBytes - Buffer.byteLength(prefix) - 1;
  if (remaining <= 0 || !Object.keys(contents).some(path => planningTestPath.test(path))) return original;
  const entries = new Set<string>();
  try {
    appendDefinitionNavigation(await loadCompiler(), contents, entry => {
      const json = JSON.stringify(entry);
      if (entries.has(json)) return true;
      const bytes = Buffer.byteLength(json) + (entries.size ? 1 : 0);
      if (bytes > remaining) return false;
      remaining -= bytes;
      entries.add(json);
      return true;
    });
  } catch {
    return original;
  }
  return entries.size ? `${original.slice(0, -1)}${prefix}${[...entries].join(",")}]}` : original;
}
