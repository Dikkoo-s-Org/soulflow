import { gitObjectIdPattern } from "../connections/git/object-id.mts";
import { publicRepositoryId } from "../connections/github/public-source.mts";
import { matchesGitHubOrigin } from "../connections/github/tracker.mts";
import type { PlanningUseEvent, PlanningUseScope, ResearchPath, ResearchPermission } from "../knowledge/entries.mts";
import type { Knowledge } from "../knowledge/store.mts";
import type { Flow } from "../planning/conversation/flow.mts";
import { sha256Hex } from "../integrity/sha256.mts";
import { execFile } from "node:child_process";
import { basename, posix } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import type * as TS from "typescript";
import { promisify } from "node:util";
import { localGitTimeoutMs, planningSnapshotTimeoutMs, qualitySourceFileBytes, qualitySourceInputBytes,
  qualitySourceMaxFiles, runtimeInteger } from "../config/runtime.mts";
import type { ProjectEvidence, PlanningSourceFile } from "../planning/project-context.mts";
import { qualitySourcePath, qualitySources } from "../connections/git/sources.mts";

const git = promisify(execFile);
const sourceName = /(?<![\w./\\])(?:[a-z\d_.-]+\/)*(?:AGENTS\.md|[a-z\d_-][a-z\d_.-]*\.(?:mts|mjs|md|html|css|ts|js|json))(?![\w./\\])/gi;

type SourceQuery = { question: string; priority?: readonly string[]; signal?: AbortSignal };

function sourceBudget(cancel?: AbortSignal) {
  const timeout = planningSnapshotTimeoutMs();
  const end = performance.now() + timeout;
  const deadline = AbortSignal.timeout(timeout);
  const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
  const check = () => {
    signal.throwIfAborted();
    // 同步解析期间定时器可能还没有机会触发，不能仅凭 signal 判断。
    if (performance.now() >= end) throw new DOMException("固定源码处理超时", "TimeoutError");
  };
  return { signal, check };
}

// 用领域词对齐中文问题和英文标识符。词只影响候选排序，不能当作调用或结论的证据。
const vocabulary: Record<string, string> = {
  任务: "job task", 工单: "issue ticket", 设备: "device worker", 执行: "execute execution", 排队: "queue",
  容量: "capacity", 负载: "load capacity pool", 文件: "file", 并发: "concurrency", 测试: "test", 补丁: "patch",
  执行位: "slot pool", 超限: "limit", 续派: "retry dispatch", 隔离: "isolation",
  诊断: "diagnostics evidence", 失败: "failure", 自动: "auto", 重试: "retry", 恢复: "recovery", 派发: "dispatch",
  计划: "plan planning", 规划: "planning", 项目: "project", 选择: "selection", 选单: "selection", 来源: "source",
  版本: "revision version", 验收: "acceptance", 复核: "review", 审计: "audit", 历史: "history", 归档: "archive",
  对话: "conversation", 账号: "account", 授权: "authorization", 成员: "member", 知识: "knowledge", 经验: "experience",
  连接: "connection", 同步: "sync", 依赖: "dependency", 合并: "merge", 质量: "quality", 配置: "config",
  错误: "error diagnostics", 等待: "wait waiting queue",
  重启: "restart replay", 调度: "schedule scheduler", 审批: "approval",
};

function terms(text: string) {
  const words = text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z][a-z0-9]+/g) ?? [];
  return words.map(word => word.length > 4 && /s$/.test(word) && !/(?:ss|us|is)$/.test(word) ? word.slice(0, -1) : word);
}

function queryScores(question: string, paths: readonly string[]) {
  const plain = question.replace(sourceName, " ");
  const keys = new Set(terms(plain));
  for (const [term, words] of Object.entries(vocabulary)) {
    if (plain.includes(term)) for (const word of terms(words)) keys.add(word);
  }
  const pairs = new Set([...plain.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map(match => match[1]));
  const frequency = new Map<string, number>();
  // 只利用 Git 目录统计词频，不额外读取正文；广泛出现的业务词不能压过更具体的线索。
  for (const path of paths) for (const word of new Set(terms(path))) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  return (text: string) => {
    const words = new Set(terms(text));
    let score = 0;
    for (const word of words) if (keys.has(word)) score += 1 / Math.log2(2 + (frequency.get(word) ?? 0));
    const matched = new Set<string>();
    for (const [, pair] of text.matchAll(/(?=([\p{Script=Han}]{2}))/gu)) {
      if (pair && pairs.has(pair)) matched.add(pair);
    }
    return score + matched.size;
  };
}

type Score = ReturnType<typeof queryScores>;

function namedFunctions(ts: PlanningCompiler, tree: TS.SourceFile, targets: ReadonlySet<string>) {
  const matches: TS.FunctionLikeDeclaration[] = [];
  for (const statement of tree.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && targets.has(statement.name.text)) matches.push(statement);
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && targets.has(name.text) && initializer
        && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))) matches.push(initializer);
    }
  }
  return matches;
}

// 排序只看当前已读文件。让编译器区分导入别名、局部同名变量和属性，不解析磁盘依赖。
function namedFunctionImports(ts: PlanningCompiler, path: string, text: string, targets: ReadonlySet<string>) {
  const imports = new Set<number>();
  const focused = new Set<number>();
  const initializers = new Set<TS.Expression>();
  const name = frozenRoot + path;
  const program = frozenProgram(ts, new Map([[name, text]]));
  const file = program.getSourceFile(name);
  if (!file || program.getSyntacticDiagnostics(file).length) return imports;
  const checker = program.getTypeChecker();
  function visit(node: TS.Node, focus = false) {
    // 保留返回闭包的计算，跳过另行声明的内部函数及类。
    if (ts.isTypeNode(node) || ts.isFunctionDeclaration(node) || ts.isClassLike(node)
      || ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && ts.isVariableDeclaration(node.parent))) return;
    if (!focus && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
      && targets.has(node.name.text) && node.initializer) initializers.add(node.initializer);
    if (ts.isIdentifier(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const declaration = symbol?.declarations?.length === 1 ? symbol.declarations[0] : undefined;
      if (declaration && (ts.isImportSpecifier(declaration) || ts.isImportClause(declaration) || ts.isNamespaceImport(declaration))) {
        const clause = ts.isImportClause(declaration) ? declaration
          : ts.isNamespaceImport(declaration) ? declaration.parent : declaration.parent.parent;
        const specifier = clause.parent.moduleSpecifier;
        if (ts.isStringLiteral(specifier) && /^\.\.?\//u.test(specifier.text)
          && !clause.isTypeOnly && !(ts.isImportSpecifier(declaration) && declaration.isTypeOnly)) {
          (focus ? focused : imports).add(clause.parent.pos);
        }
      } else if (focus && declaration) {
        const variable = ts.isBindingElement(declaration) ? declaration.parent.parent : declaration;
        if (ts.isVariableDeclaration(variable) && variable.initializer) initializers.add(variable.initializer);
      }
    }
    ts.forEachChild(node, child => visit(child, focus));
  }
  for (const node of namedFunctions(ts, file, targets)) {
    if (!node.body) continue;
    for (const parameter of node.parameters) visit(parameter);
    visit(node.body);
  }
  // 问题同时点名局部计算结果时，先追它的取值来源。按节点去重，循环引用不会反复入队。
  for (const expression of initializers) visit(expression, true);
  return focused.size ? focused : imports;
}

function relatedSources(ts: PlanningCompiler, path: string, text: string, score: Score, targets: ReadonlySet<string>) {
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const direct = namedFunctions(ts, tree, targets).length
    ? namedFunctionImports(ts, path, text, targets) : undefined;
  const names = new Set<string>();
  const conditions = new Set<string>();
  function branch(node: TS.Node) {
    const expression = ts.isIfStatement(node) ? node.expression : ts.isConditionalExpression(node) ? node.condition
      : ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || node.operatorToken.kind === ts.SyntaxKind.BarBarToken) ? node : undefined;
    if (expression) {
      const collect = (part: TS.Node) => {
        if (ts.isIdentifier(part)) conditions.add(part.text);
        ts.forEachChild(part, collect);
      };
      collect(expression);
      if (expression === node) return;
    }
    ts.forEachChild(node, child => { if (child !== expression) branch(child); });
  }
  // 只把命中测试说明的代码块用于提权。下方的类型检查器另行验证实际调用绑定。
  function inspect(node: TS.Node) {
    if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])
      && /^(?:test|it|describe|t\.test)$/.test(node.expression.getText(tree)) && score(node.arguments[0].text)) {
      const collect = (part: TS.Node) => {
        if (ts.isIdentifier(part)) names.add(part.text);
        ts.forEachChild(part, collect);
      };
      collect(node);
    } else ts.forEachChild(node, inspect);
  }
  if (planningTestPath.test(path)) inspect(tree);
  else branch(tree);
  const links = new Map<string, { relevance: number; direct: boolean }>();
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const specifier = node.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier) || !/^\.\.?\//u.test(specifier.text)) continue;
    const target = posix.join(posix.dirname(path), specifier.text);
    const binding = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly || ts.isExportDeclaration(node) && node.isTypeOnly) continue;
    const elements = binding && (ts.isNamedImports(binding) || ts.isNamedExports(binding))
      ? binding.elements.filter(item => !item.isTypeOnly) : [];
    const runtimeBindings = elements.map(item => ({ name: item.name.text, text: item.getText(tree) }));
    const defaultBinding = ts.isImportDeclaration(node) ? node.importClause?.name : undefined;
    if (defaultBinding) runtimeBindings.push({ name: defaultBinding.text, text: defaultBinding.text });
    if (binding && runtimeBindings.length === 0 && (ts.isNamedImports(binding) || ts.isNamedExports(binding))) continue;
    const used = runtimeBindings.filter(item => names.has(item.name));
    const controlsBranch = runtimeBindings.some(item => conditions.has(item.name));
    // 测试夹具也会在命中用例中出现，不能获得与人工指定路径相同的优先级。
    // 实际使用的中性别名保留有限加权，避免只因不含问题词就丢掉真实入口。
    // 条件依赖用于发现候选，实际调用关系仍由固定资料的绑定导航核对。
    const relevance = used.length ? 1 + score(used.map(item => item.text).join(" ")) * 2
      : names.size ? -1 : score(node.getText(tree)) * (controlsBranch ? 2 : 1);
    const previous = links.get(target);
    links.set(target, { relevance: Math.max(previous?.relevance ?? -1, relevance),
      direct: !!previous?.direct || !!direct?.has(node.pos) });
  }
  return links;
}

export async function freezePlanningSources(workspace: string, revision: string, material: readonly string[],
  limit = runtimeInteger("SOULFLOW_PLANNING_SOURCE_MAX_FILES", 1, 12), query?: SourceQuery) {
  if (!gitObjectIdPattern.test(revision)) return;
  if (!query && !material.some(text => text.match(sourceName))) return;
  const { signal, check } = sourceBudget(query?.signal);
  check();
  const { stdout } = await git("git", ["-C", workspace, "ls-tree", "-r", "-l", "-z", revision], {
    signal, timeout: localGitTimeoutMs(), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  }).catch(error => {
    check();
    throw error;
  });
  const catalog = new Map<string, number>();
  const simple = new Map<string, string | null>();
  for (const row of stdout.split("\0")) {
    const match = /^100(?:644|755) blob [a-f0-9]+ +(\d+)\t(.+)$/u.exec(row);
    const path = match?.[2];
    if (!path || !qualitySourcePath(path)) continue;
    catalog.set(path, Number(match[1]));
    const name = basename(path);
    simple.set(name, simple.has(name) ? null : path);
  }
  const paths = (texts: readonly string[]) => texts.flatMap(text => [...text.matchAll(sourceName)].flatMap(([reference]) => {
    if (catalog.has(reference) || reference.includes("/") && qualitySourcePath(reference)) return [reference];
    const unique = !reference.includes("/") && simple.get(reference);
    return unique ? [unique] : [];
  }));
  const question = query?.question ?? "";
  const targets = new Set(question.replace(sourceName, " ").match(/[$a-zA-Z_][$\w]*/gu) ?? []);
  const candidates = [...catalog.keys()].filter(path => /^(?:src|tests)\/.*\.[cm]?[jt]s$/u.test(path));
  const score = queryScores(question, candidates);
  const queue = new Map<string, { weight: number; reason: string; linked: boolean; direct: boolean }>();
  const files: (PlanningSourceFile & { reason?: string })[] = [];
  function suggest(path: string, weight: number, reason: string, linked = false, direct = false) {
    const prior = queue.get(path);
    if (files.some(file => file.path === path) || prior?.weight === Infinity) return;
    if (!prior || (direct && !prior.direct) || (direct === prior.direct && prior.weight < weight)) {
      queue.set(path, { weight, reason, linked, direct });
    }
  }
  for (const path of paths([...(query?.priority ?? []), question])) suggest(path, Infinity, "问题或复核明确指定");
  for (const path of paths(material)) suggest(path, 0, "辅助资料提及");
  const rank = (path: string) => {
    const stem = basename(path).replace(/(?:\.(?:test|spec))?\.[^.]+$/, "");
    // 同分时优先选择名称更贴合问题的入口，减少仅因父目录命中而反复读取同类文件。
    const direct = score(stem);
    const matches = score(path) + direct;
    if (!matches) return 0;
    return matches + direct / Math.max(1, terms(stem).length) + 1 / path.split("/").length;
  };
  if (question) {
    let folder = "";
    for (const path of candidates) {
      if (folder !== posix.dirname(path)) {
        folder = posix.dirname(path);
        await yieldTurn();
        check();
      }
      const weight = rank(path);
      if (weight) suggest(path, weight, "问题词匹配目录或文件名");
    }
    // 没有命名线索时在预算内抽查测试入口，不能把全仓正文扫描隐藏在候选发现中。
    if (!queue.size) {
      for (const path of candidates.filter(path => planningTestPath.test(path)).slice(0, limit)) suggest(path, 1, "抽查测试入口");
    }
  }
  check();
  if (!queue.size) return;
  const compiler = query ? await loadPlanningCompiler().catch(() => undefined) : undefined;
  const maxFiles = Math.min(limit, qualitySourceMaxFiles(), runtimeInteger("SOULFLOW_PLANNING_SOURCE_MAX_FILES", 1, 12));
  const maxBytes = qualitySourceInputBytes();
  const fileLimit = qualitySourceFileBytes();
  let remaining = maxBytes;
  let packageBytes = Buffer.byteLength(JSON.stringify({ kind: "frozen-planning-sources", revision, files: {} }));
  let reads = 0;
  while (queue.size && files.length < maxFiles) {
    check();
    // 优先保留明确指定的入口。其余名额先覆盖匹配的测试和实现，避免沿单条依赖链耗尽预算。
    const seenFolders = new Set(files.filter(file => file.status === "read").map(file => posix.dirname(file.path)));
    const priority = ([path, item]: [string, { weight: number; linked: boolean }]) =>
      !item.linked && seenFolders.has(posix.dirname(path)) ? item.weight / 2 : item.weight;
    const tier = (item: { weight: number; direct: boolean }) => item.weight === Infinity ? 2 : item.direct ? 1 : 0;
    const ranked = [...queue].sort((a, b) => tier(b[1]) - tier(a[1]) || priority(b) - priority(a));
    const has = (test: boolean) => files.some(file => file.status === "read" && planningTestPath.test(file.path) === test);
    const needTest = !has(true);
    const next = ranked[0]?.[1].weight === Infinity || !query || (!needTest && has(false)) ? ranked[0]
      : ranked.find(([path, item]) => item.weight > 0 && planningTestPath.test(path) === needTest) ?? ranked[0];
    if (!next) break;
    const [path, { reason }] = next;
    queue.delete(path);
    const size = catalog.get(path);
    const readable = size !== undefined && size <= Math.min(remaining, fileLimit);
    const selected = readable ? (await qualitySources(workspace, revision, [path], signal, remaining))[path] : undefined;
    const bytes = selected === undefined ? 0 : Buffer.byteLength(selected);
    // 读过但未装入输入包的正文同样计费，跳过的路径也占一个候选名额。
    if (readable) remaining -= Math.max(size, bytes);
    const cost = selected === undefined ? 0 : Buffer.byteLength(JSON.stringify({ [path]: selected })) - 2 + (reads ? 1 : 0);
    if (selected === undefined || packageBytes + cost > maxBytes) {
      files.push({ path, status: "unavailable", ...(query ? { reason: "不可读取或超出字节预算，未核实" } : {}) });
      continue;
    }
    packageBytes += cost;
    reads++;
    files.push({ path, status: "read", bytes, sha256: sha256Hex(selected), ...(query ? { reason } : {}) });
    if (!compiler || !/\.[cm]?[jt]s$/u.test(path)) continue;
    for (const [target, { relevance, direct }] of relatedSources(compiler, path, selected, score, targets)) {
      if (catalog.has(target)) suggest(target, 1 + rank(target) + relevance, direct
        ? "点名函数内引用的相对导入，实际定义待核对" : "已读文件的相对导入或转导出，调用关系待核对", true, direct);
    }
  }
  await yieldTurn();
  check();
  if (!query) return { files, omitted: queue.size };
  const gaps = [];
  if (queue.size) {
    const pending = [...queue].sort((a, b) => b[1].weight - a[1].weight).slice(0, maxFiles);
    gaps.push({ reason: "文件额度已用完，以下候选未读，不可据此断言调用关系或规则已核实", paths: pending.map(([path]) => path) });
  }
  if (!compiler) gaps.push({ reason: "编译器不可用，未沿导入补查" });
  if (!files.some(file => file.status === "read" && planningTestPath.test(file.path))) gaps.push({ reason: "未取得测试依据" });
  if (!files.some(file => file.status === "read" && file.path.startsWith("src/"))) gaps.push({ reason: "未取得实现依据" });
  return { files, omitted: queue.size, ...(gaps.length ? { gaps } : {}) };
}

export async function publicPlanningFile(workspace: string, repo: string, { revision, path }: ResearchPath) {
  const { signal, check } = sourceBudget();
  try {
    const repositoryId = await publicRepositoryId(workspace, repo, revision, signal);
    if (!repositoryId) return;
    const contents = await qualitySources(workspace, revision, [path], signal);
    check();
    if (Object.hasOwn(contents, path)) return repositoryId;
  } catch {
    return undefined;
  }
}

export async function researchExperienceInput(workspace: string,
  store: Pick<Knowledge, "repo" | "recommendResearchPaths" | "sendCurrent">, flow: Pick<Flow, "project" | "prompt">,
  base: string | undefined, cancel: AbortSignal, send: (extra: string) => void) {
  const project = flow.project;
  const revision = project?.repository?.revision;
  if (!revision || project.github.repo?.toLowerCase() !== store.repo) return;
  const frozen = new Set(project.planningSources?.files.filter(file => file.status === "read").map(file => file.path));
  const maxFiles = qualitySourceMaxFiles() - frozen.size;
  const remaining = qualitySourceInputBytes() - (base ? Buffer.byteLength(base) + 1 : 0);
  const pack = (files: Record<string, string>) => JSON.stringify({ kind: "authorized-research-sources", revision, files });
  if (maxFiles <= 0 || remaining <= Buffer.byteLength(pack({}))) return;
  const { signal, check } = sourceBudget(cancel);
  const question = flow.prompt;
  try {
    const ranked = await store.recommendResearchPaths(revision, question, signal);
    if (!ranked.length) return;
    const score = queryScores(question, ranked.map(row => row.path));
    const selected = new Map<string, { permission: ResearchPermission; source: string }>();
    const files: Record<string, string> = Object.create(null);
    for (const permission of ranked) {
      check();
      const { path } = permission;
      if (permission.revision !== revision || frozen.has(path) || selected.has(path)) continue;
      const source = (await qualitySources(workspace, revision, [path], signal))[path];
      if (!source || (!question.includes(path) && score(path) === 0 && score(source) < 2)) continue;
      files[path] = source;
      if (Buffer.byteLength(pack(files)) > remaining) {
        delete files[path];
        continue;
      }
      selected.set(path, { permission, source });
      if (selected.size === maxFiles) break;
    }
    if (!selected.size) return;
    const repositoryId = await publicRepositoryId(workspace, store.repo, revision, signal);
    if (!repositoryId) return;
    await store.sendCurrent(revision, async readCurrent => {
      check();
      if (!await matchesGitHubOrigin(workspace, store.repo, signal)) return;
      const current = new Map(readCurrent().map(row => [row.id, row]));
      check();
      if (flow.project?.repository?.revision !== revision || flow.project.github.repo?.toLowerCase() !== store.repo) return;
      const verified = Object.fromEntries([...selected].flatMap(([path, { permission, source }]) => {
        const latest = current.get(permission.id);
        return latest && latest.version === permission.version && latest.path === path && latest.revision === revision
          && latest.repositoryId === repositoryId && latest.repositoryId === permission.repositoryId ? [[path, source]] : [];
      }));
      if (Object.keys(verified).length) send(pack(verified));
    });
  } catch {
    return undefined;
  }
}

type SentPlanningSource = { revision: string; path: string; source: string };

// 对照已交接的文件和归档正文。未给行号时只接受唯一命中，显式错误的行号不能靠搜索纠正。
function quotedLine(lines: readonly string[], quote: unknown, position: unknown) {
  if (typeof quote !== "string" || !/[\p{L}\p{N}]/u.test(quote) || /^<\/?[\w-]+>$/.test(quote.trim())) return;
  const text = quote.trim();
  if (position !== undefined) {
    if (typeof position === "number" && Number.isSafeInteger(position) && position > 0 && lines[position - 1]?.trim() === text) return position;
    return;
  }
  const at = lines.findIndex(line => line.trim() === text);
  if (at >= 0 && !lines.slice(at + 1).some(line => line.trim() === text)) return at + 1;
}

export function planningUseOutcomes(sent: readonly SentPlanningSource[], plan?: string, receipt?: string): PlanningUseEvent[] {
  let citations: Record<string, unknown>[] | undefined;
  if (receipt && plan) {
    try {
      const parsed: unknown = JSON.parse(receipt);
      if (Array.isArray(parsed) && parsed.every(item => item && typeof item === "object" && !Array.isArray(item))) citations = parsed;
    } catch { /* 结论证据缺失，保留原计划。 */ }
  }
  const conclusionLines = plan?.split(/\r?\n/u) ?? [];
  return sent.map(({ path, revision, source }) => {
    const location = { path, revision };
    if (!citations) return { ...location, state: "unknown", reason: "missing-receipt" };
    const matches = citations.filter(item => item.path === path && item.revision === revision);
    if (!matches.length) return { ...location, state: "unknown", reason: citations.length ? "unmatched-receipt" : "not-referenced" };
    const [claim] = matches;
    if (matches.length === 1 && claim?.decision === "discarded"
      && (claim.reason === "irrelevant" || claim.reason === "conflicting" || claim.reason === "insufficient")) {
      return { ...location, state: "discarded", reason: claim.reason };
    }
    if (matches.length === 1 && claim?.decision === "adopted") {
      const planLine = quotedLine(conclusionLines, claim.conclusion, claim.planLine);
      const sourceLine = quotedLine(source.split(/\r?\n/u), claim.excerpt, claim.sourceLine);
      if (planLine && sourceLine) {
        return { ...location, state: "adopted", planLine, sourceLine };
      }
    }
    return { ...location, state: "unknown", reason: "invalid-evidence" };
  });
}

export function createPlanningExperience(workspace: string, store: Pick<Knowledge, "repo" | "planningAvailable" |
  "recommendPlanningPaths" | "sendPlanning" | "recordPlanningUsage">, flow: Pick<Flow, "project" | "prompt">, scope: PlanningUseScope) {
  const sent: SentPlanningSource[] = [];
  let handoff: Promise<void> | undefined;
  const record = (events: PlanningUseEvent[]) => store.recordPlanningUsage(scope, events);
  const skip = (reason: NonNullable<PlanningUseEvent["reason"]>, reference?: ResearchPath): PlanningUseEvent => ({
    ...(reference ? { path: reference.path, revision: reference.revision } : {}), state: "skipped", reason,
  });
  return {
    async load(base: string | undefined, cancel: AbortSignal, send: (extra: string) => boolean) {
      const { signal, check } = sourceBudget(cancel);
      let available = false;
      let failure: NonNullable<PlanningUseEvent["reason"]> = "lookup-failed";
      try {
        available = await store.planningAvailable();
        if (!available) return;
        check();
        const project = flow.project;
        const revision = project?.repository?.revision;
        if (!revision || project.github.repo?.toLowerCase() !== store.repo) return await record([skip("project-mismatch")]);
        const frozen = new Set(project.planningSources?.files.filter(file => file.status === "read").map(file => file.path));
        const maxFiles = qualitySourceMaxFiles() - frozen.size;
        const remaining = qualitySourceInputBytes() - (base ? Buffer.byteLength(base) + 1 : 0);
        const pack = (files: Record<string, string>) => JSON.stringify({ kind: "authorized-planning-sources", revision, files });
        let empty: NonNullable<PlanningUseEvent["reason"]> = "no-match";
        const ranked = await store.recommendPlanningPaths(revision, flow.prompt, signal, reason => { empty = reason; });
        check();
        if (!ranked.length) return await record([skip(empty)]);
        await record(ranked.map(({ path, revision }) => ({ state: "matched", path, revision })));
        if (maxFiles <= 0 || remaining <= Buffer.byteLength(pack({}))) return await record(ranked.map(row => skip("budget", row)));
        check();
        const score = queryScores(flow.prompt, ranked.map(row => row.path));
        failure = "handoff-unavailable";
        handoff = store.sendPlanning(revision, scope, async readCurrent => {
          check();
          // 等待仓库锁时公开状态可能变化，不能沿用取锁前的仓库身份。
          failure = "public-identity-unverified";
          const repositoryId = await publicRepositoryId(workspace, store.repo, revision, signal);
          check();
          if (!repositoryId) return ranked.map(row => skip("public-identity-unverified", row));
          failure = "handoff-unavailable";
          const files: Record<string, string> = Object.create(null);
          const selected = new Map<string, { grant: typeof ranked[number]; source: string }>();
          const events: PlanningUseEvent[] = [];
          const sameProject = () => flow.project?.repository?.revision === revision && flow.project.github.repo?.toLowerCase() === store.repo;
          const matches = (row: typeof ranked[number], latest?: typeof ranked[number]) => latest?.generation === row.generation
            && latest.version === row.version && latest.revision === revision && row.revision === revision
            && latest.path === row.path && latest.repositoryId === repositoryId && row.repositoryId === repositoryId;
          const active = new Map(readCurrent().map(row => [row.id, row]));
          if (!sameProject()) return ranked.map(row => skip("project-mismatch", row));
          for (const grant of ranked) {
            check();
            const { path } = grant;
            if (grant.repositoryId !== repositoryId) events.push(skip("public-identity-unverified", grant));
            else if (!matches(grant, active.get(grant.id))) events.push(skip("permission-changed", grant));
            else if (frozen.has(path)) events.push(skip("already-frozen", grant));
            else if (selected.has(path)) events.push(skip("duplicate-path", grant));
            else if (selected.size >= maxFiles) events.push(skip("budget", grant));
            else {
              const source = (await qualitySources(workspace, revision, [path], signal, remaining))[path];
              check();
              if (!source) { events.push(skip("source-unavailable", grant)); continue; }
              if (!flow.prompt.includes(path) && score(path) === 0 && score(source) < 2) {
                events.push(skip("source-unrelated", grant));
                continue;
              }
              files[path] = source;
              if (Buffer.byteLength(pack(files)) > remaining) {
                delete files[path];
                events.push(skip("budget", grant));
                continue;
              }
              selected.set(path, { grant, source });
            }
          }
          if (!selected.size) return events;
          if (!await matchesGitHubOrigin(workspace, store.repo, signal) || !sameProject()) {
            return [...events, ...[...selected.values()].map(({ grant }) => skip("project-mismatch", grant))];
          }
          const latest = new Map(readCurrent().map(row => [row.id, row]));
          const verified: SentPlanningSource[] = [];
          for (const [path, { grant, source }] of selected) {
            if (matches(grant, latest.get(grant.id))) verified.push({ revision, path, source });
            else {
              delete files[path];
              events.push(skip("permission-changed", grant));
            }
          }
          check();
          if (verified.length && send(pack(files))) {
            const at = new Date().toISOString();
            sent.push(...verified);
            events.push(...verified.map(({ path, revision }) => ({ state: "sent" as const, path, revision, at })));
          } else events.push(...verified.map(row => skip("handoff-unavailable", row)));
          return events;
        });
        await handoff;
      } catch {
        if (available) await record([sent.length ? { state: "unknown", reason: "handoff-receipt-failed" }
          : skip(signal.aborted ? "timeout-or-cancelled" : failure)]).catch(() => undefined);
      }
    },
    async finish(plan?: string, receipt?: string) {
      if (!sent.length) return;
      // 只有实际交接已成功写入回执，才追加模型报告的使用结果。
      try {
        await handoff;
        await record(planningUseOutcomes(sent, plan, receipt));
      } catch { /* 缺回执时，界面仅显示已持久化的记录。 */ }
    },
  };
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

function frozenProgram(compiler: PlanningCompiler, files: ReadonlyMap<string, string>) {
  return compiler.createProgram([...files.keys()], {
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
}

function appendDefinitionNavigation(compiler: PlanningCompiler, contents: Record<string, string>,
  append: (entry: DefinitionNavigation) => boolean, includeCallers: boolean) {
  const files = new Map<string, string>();
  for (const [path, text] of Object.entries(contents)) {
    if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)) files.set(`${frozenRoot}${path}`, text);
  }
  const program = frozenProgram(compiler, files);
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
    if (!includeCallers && !planningTestPath.test(path)) continue;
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
  const { signal, check } = sourceBudget();
  const contents = await qualitySources(workspace, revision, manifest.map(entry => entry.path), signal, sourceLimit);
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
  const includeCallers = manifest.some(entry => "reason" in entry);
  check();
  if (remaining <= 0 || !includeCallers && !Object.keys(contents).some(path => planningTestPath.test(path))) return original;
  const entries = new Set<string>();
  try {
    const compiler = await loadCompiler();
    check();
    appendDefinitionNavigation(compiler, contents, entry => {
      check();
      const json = JSON.stringify(entry);
      if (entries.has(json)) return true;
      const bytes = Buffer.byteLength(json) + (entries.size ? 1 : 0);
      if (bytes > remaining) return false;
      remaining -= bytes;
      entries.add(json);
      return true;
    }, includeCallers);
  } catch {
    check();
    return original;
  }
  check();
  return entries.size ? `${original.slice(0, -1)}${prefix}${[...entries].join(",")}]}` : original;
}
