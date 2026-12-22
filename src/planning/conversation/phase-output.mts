import { issueReferences, requestedIssueTarget } from "../issue-references.mts";
import { issueRevision } from "../../connections/issue-tracker.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { isStoredResearchEvaluation } from "./research-evaluation.mts";
import { isText } from "../../audit/checkpoint-validation.mts";
import { definitions, planningPath, publicResearchHeader, publicResearchQuery, type PlanningRoute } from "./phases.mts";
import { documentAcceptanceIds } from "./document-acceptance.mts";
import type { ArtifactKind, ArtifactVersion, ClarificationOrigin, Flow, Phase, PhaseTarget, PlanningRound } from "./state.mts";
import { isRecord, isPositiveInteger } from "../../audit/checkpoint-validation.mts";

type DocumentArtifact = import("./state.mts").Artifact;
export function isRepositorySource(value: unknown): value is NonNullable<DocumentArtifact["repositorySource"]> {
  return isRecord(value) && isText(value.repo) && /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(value.repo)
    && !value.repo.endsWith("/.") && !value.repo.endsWith("/..")
    && isText(value.revision) && gitSha1Pattern.test(value.revision);
}

type Evidence = import("./state.mts").PlanningEvidence;
type Conclusion = import("./state.mts").PlanningConclusion;
type Diagnostic = import("./state.mts").EvidenceDiagnostic;
type DocumentData = Pick<DocumentArtifact, "sections" | "evidence" | "conclusions" | "evidenceDiagnostics" | "evidenceStatus" | "acceptanceIds">;
const evidenceId = /^[a-z][a-z\d._-]{0,63}$/i;
const diagnosticCodes = new Set(["missing", "duplicate", "invalid", "stale", "acceptance-mismatch", "acceptance-missing", "acceptance-duplicate", "acceptance-order"]);
const judgments = new Set(["fact", "inference", "recommendation", "unverified"]);
// JSON 字符串内的注释结束符属于数据；不完整标记从起点起整段隐藏。
const evidenceMarker = /<!--\s*souflow-evidence:v1\b((?:"(?:\\[\s\S]|[^"\\])*"|(?!"|-->)[\s\S])*?)(?:-->|$)|<!--\s*souflow-evidence:v1\b[\s\S]*$/g;

export function documentEvidenceMarkers(text: string) {
  return text.matchAll(evidenceMarker);
}

export function trimDocument(text: string) {
  // 保留首个代码块的缩进，去掉它会把示例变成正式验收正文。
  const body = text.replace(/^(?:[ \t]*\r?\n)+/u, "");
  return /^(?: {4}| {0,3}\t)/u.test(body) ? body.trimEnd() : body.trim();
}

export function stripDocumentEvidence(text: string): string {
  return trimDocument(text.replace(evidenceMarker, ""));
}

function publicText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 6000;
}

function publicUrl(value: unknown): value is string {
  if (!publicText(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch { return false; }
}

function readEvidenceSource(value: unknown, repository: DocumentArtifact["repositorySource"], codePaths?: readonly string[]): Evidence["source"] | undefined {
  if (!isRecord(value)) return;
  if (value.kind === "code") {
    if (!repository || value.repo !== repository.repo || value.revision !== repository.revision
      || !publicText(value.path) || value.path.startsWith("/") || value.path.includes("\\")
      || value.path.split("/").some(part => !part || part === "." || part === "..")
      || (codePaths && !codePaths.includes(value.path)) || !isPositiveInteger(value.line)
      || (value.endLine !== undefined && (!isPositiveInteger(value.endLine) || value.endLine < value.line))) return;
    return { kind: "code", repo: repository.repo, revision: repository.revision, path: value.path,
      line: value.line, ...(typeof value.endLine === "number" ? { endLine: value.endLine } : {}) };
  }
  if (value.kind === "web" && publicUrl(value.url) && typeof value.accessedAt === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(value.accessedAt)) {
    const date = new Date(`${value.accessedAt}T00:00:00Z`);
    if (!Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value.accessedAt
      && value.accessedAt <= new Date().toISOString().slice(0, 10)) {
      return { kind: "web", url: scrubAuditText(value.url), accessedAt: value.accessedAt };
    }
  }
  if (value.kind === "paper" && publicText(value.identifier)
    && /^(?:doi:10\.\d{4,9}\/\S+|arxiv:\d{4}\.\d{4,5}(?:v[1-9]\d*)?)$/i.test(value.identifier)
    && (value.url === undefined || publicUrl(value.url))) {
    return { kind: "paper", identifier: scrubAuditText(value.identifier),
      ...(typeof value.url === "string" ? { url: scrubAuditText(value.url) } : {}) };
  }
  if (value.kind === "experiment" && repository && value.revision === repository.revision
    && publicText(value.record) && publicText(value.command) && publicText(value.result)) {
    return { kind: "experiment", revision: repository.revision, record: scrubAuditText(value.record),
      command: scrubAuditText(value.command), result: scrubAuditText(value.result) };
  }
}

function documentData(sections: DocumentArtifact["sections"], repository: DocumentArtifact["repositorySource"],
  definitions: readonly unknown[], statements: readonly unknown[], previousDiagnostics: readonly Diagnostic[] = [],
  codePaths?: readonly string[], savedIds?: readonly string[]): DocumentData {
  const evidence: Evidence[] = [];
  const conclusions: Conclusion[] = [];
  const restricted = new Set([...definitions, ...statements].filter(value => isRecord(value)
    && value.visibility !== "public" && typeof value.id === "string").map(value => (value as { id: string }).id));
  const diagnostics: Diagnostic[] = previousDiagnostics.filter(item => diagnosticCodes.has(item.code)
    && evidenceId.test(item.id) && !restricted.has(item.id) && Number.isSafeInteger(item.sectionIndex) && item.sectionIndex >= 0
    && item.sectionIndex < sections.length).map(({ code, id, sectionIndex }) => ({ code, id, sectionIndex }));
  const add = (code: Diagnostic["code"], id: string, sectionIndex = 0) => {
    if (!diagnostics.some(item => item.code === code && item.id === id && item.sectionIndex === sectionIndex)) {
      diagnostics.push({ code, id, sectionIndex });
    }
  };
  // 分别核对证据和结论的标识。重复定义全部作废，不能因输入顺序不同就选中某个来源。
  function uniquePublic(values: readonly unknown[]) {
    const entries = new Map<string, (Record<string, unknown> & { id: string }) | undefined>();
    for (const value of values) {
      if (!isRecord(value) || value.visibility !== "public" || restricted.has(String(value.id))) continue;
      if (typeof value.id !== "string" || !evidenceId.test(value.id)) { add("invalid", "metadata"); continue; }
      if (entries.has(value.id)) {
        const index = value.sectionIndex;
        add("duplicate", value.id, typeof index === "number" && Number.isSafeInteger(index)
          && index >= 0 && index < sections.length ? index : 0);
        entries.set(value.id, undefined);
      } else entries.set(value.id, { ...value, id: value.id });
    }
    return [...entries.values()].filter(value => value !== undefined);
  }
  for (const value of uniquePublic(definitions)) {
    const source = readEvidenceSource(value.source, repository, codePaths);
    if (!source) {
      const stale = isRecord(value.source) && (value.source.kind === "code" || value.source.kind === "experiment")
        && value.source.revision !== repository?.revision;
      add(stale ? "stale" : "invalid", value.id);
      continue;
    }
    evidence.push({ id: value.id, visibility: "public", source });
  }
  for (const value of uniquePublic(statements)) {
    const sectionIndex = typeof value.sectionIndex === "number" && Number.isSafeInteger(value.sectionIndex)
      && value.sectionIndex >= 0 && value.sectionIndex < sections.length ? value.sectionIndex : undefined;
    if (sectionIndex === undefined || !publicText(value.text) || typeof value.judgment !== "string"
      || !judgments.has(value.judgment) || !Array.isArray(value.evidenceIds) || value.evidenceIds.length > 64
      || !value.evidenceIds.every(id => typeof id === "string" && evidenceId.test(id))
      || (value.conditions !== undefined && !publicText(value.conditions))
      || (value.limitations !== undefined && !publicText(value.limitations))) {
      add("invalid", value.id, sectionIndex ?? 0); continue;
    }
    // 同一来源可以支撑多项结论，重复引用不是重复定义。
    const evidenceIds = [...new Set(value.evidenceIds as string[])].filter(id => !restricted.has(id));
    const missing = evidenceIds.filter(id => !evidence.some(item => item.id === id));
    for (const id of missing) add("missing", id, sectionIndex);
    if (!evidenceIds.length) add("missing", value.id, sectionIndex);
    conclusions.push({ id: value.id, visibility: "public", sectionIndex, text: scrubAuditText(value.text),
      judgment: missing.length || !evidenceIds.length || evidenceIds.length !== new Set(value.evidenceIds as string[]).size
        || evidence.some(item => evidenceIds.includes(item.id) && (item.source.kind === "experiment" || item.source.kind === "code"))
        ? "unverified" : value.judgment as Conclusion["judgment"], evidenceIds,
      ...(typeof value.conditions === "string" ? { conditions: scrubAuditText(value.conditions) } : {}),
      ...(typeof value.limitations === "string" ? { limitations: scrubAuditText(value.limitations) } : {}) });
  }
  // 需求验收以每个非空行分配 AC 编号，与实际拆单入口保持一致；正文中的交叉引用不是定义。
  const acceptanceLine = /^\s*(?:[-*+]\s+|#{1,6}\s+|\d+[.)]\s+)?(?:\*{1,2}|\[)?(AC-[1-9]\d*)\b/;
  const criteriaSection = sections.findIndex(section => section.title === "验收条件");
  const requirementLines = criteriaSection < 0 ? undefined : sections[criteriaSection]?.text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const acceptanceIds = requirementLines ? requirementLines.map((_line, index) => `AC-${index + 1}`)
    : savedIds ? [...savedIds] : [...new Set(sections.flatMap(section => documentAcceptanceIds(section.text)))];
  if (requirementLines) {
    const seen = new Set<string>();
    requirementLines.forEach((line, index) => {
      const expected = `AC-${index + 1}`;
      const actual = acceptanceLine.exec(line)?.[1];
      if (!actual) add("acceptance-missing", expected, criteriaSection);
      else {
        if (seen.has(actual)) add("acceptance-duplicate", actual, criteriaSection);
        if (actual !== expected) add("acceptance-order", actual, criteriaSection);
        seen.add(actual);
      }
    });
    if (!requirementLines.length) add("acceptance-missing", "AC-1", criteriaSection);
  }
  return { sections, evidence, conclusions, evidenceDiagnostics: diagnostics, acceptanceIds,
    // 目前只有已读文件清单，没有可核对的行正文；源码位置与实测自述都不能冒充已核实事实。
    evidenceStatus: !evidence.length ? "missing" : diagnostics.length || evidence.some(item => item.source.kind === "experiment" || item.source.kind === "code")
      || conclusions.some(item => item.judgment === "unverified")
      ? "unverified" : "verified" };
}

export function readDocumentEvidence(sections: DocumentArtifact["sections"], repository?: DocumentArtifact["repositorySource"],
  previous: readonly Conclusion[] = [], codePaths?: readonly string[]): DocumentData {
  const definitions: unknown[] = [];
  const statements: unknown[] = [];
  const diagnostics: Diagnostic[] = [];
  const clean = sections.map((section, sectionIndex) => ({ title: section.title,
    text: trimDocument(section.text.replace(evidenceMarker, (_marker, json: string | undefined) => {
      try {
        const value: unknown = JSON.parse(json?.trim() ?? "");
        if (!isRecord(value) || (value.evidence !== undefined && !Array.isArray(value.evidence))
          || (value.conclusions !== undefined && !Array.isArray(value.conclusions))
          || (Array.isArray(value.evidence) && value.evidence.length > 128)
          || (Array.isArray(value.conclusions) && value.conclusions.length > 128)) throw Error();
        definitions.push(...(Array.isArray(value.evidence) ? value.evidence : []));
        statements.push(...(Array.isArray(value.conclusions) ? value.conclusions : []));
      } catch { diagnostics.push({ code: "invalid", id: "metadata", sectionIndex }); }
      return "";
    })),
  }));
  // 修订没有重新提供依据时，仅保留正文仍出现的旧结论，重新按缺失来源处理。
  for (const conclusion of previous) {
    const sectionIndex = clean.findIndex(section => section.text.split(/\r?\n/).some(line => line.trim() === conclusion.text.trim()));
    if (conclusion.visibility === "public" && sectionIndex >= 0
      && !statements.some(value => isRecord(value) && value.id === conclusion.id)) {
      // 旧编号不能绑定到修订中同名的新来源，保留的文字需要重新提供依据。
      statements.push({ ...conclusion, sectionIndex, judgment: "unverified", evidenceIds: [] });
    }
  }
  return documentData(clean, repository, definitions, statements, diagnostics, codePaths);
}

// 早期检查点没有编号。只在脱敏正文一致时复用解析结果，文档释放后不留跨会话索引。
const legacyIds = new WeakMap<DocumentArtifact, { texts: string[]; ids: readonly string[] }>();

export function projectArtifact(artifact: DocumentArtifact): DocumentArtifact {
  const repositorySource = isRepositorySource(artifact.repositorySource) ? {
    repo: artifact.repositorySource.repo, revision: artifact.repositorySource.revision,
  } : undefined;
  // 旧记录中的标记不代表曾获准读取，不从标记或当前项目快照补造历史来源。
  const sections = artifact.sections.map(({ title, text }) => ({ title, text: stripDocumentEvidence(text) }));
  // 展示已校验的版本编号与同期诊断。轮询不重新解释历史正文，只有未存编号时才补读。
  const cached = legacyIds.get(artifact);
  const unchanged = cached && cached.texts.length === sections.length && sections.every((section, i) => section.text === cached.texts[i]);
  const data = documentData(sections, repositorySource, artifact.evidence ?? [], artifact.conclusions ?? [],
    artifact.evidenceDiagnostics ?? [], undefined, artifact.acceptanceIds ?? (unchanged ? cached.ids : undefined));
  if (!artifact.acceptanceIds && !unchanged && data.acceptanceIds && artifact.kind !== "requirements") {
    legacyIds.set(artifact, { texts: sections.map(section => section.text), ids: [...data.acceptanceIds] });
  }
  const evaluation = artifact.kind === "research" ? artifact.researchEvaluation : undefined;
  const checked = evaluation && isStoredResearchEvaluation(evaluation, { ...artifact, sections },
    { id: evaluation.flowId, prompt: evaluation.question?.text, source: { id: evaluation.question?.id } }, true)
    ? evaluation : undefined;
  if (artifact.kind === "research") {
    // 本轮只能核验固定仓库资料。链接或论文的引用格式正确，不代表读过原文。
    // 模型对仓库事实给出的独立评价另存，不能替报告中的其他来源背书。
    data.conclusions = data.conclusions?.map(item => item.judgment === "fact"
      || checked && (checked.state !== "evaluated" || !checked.conclusions.some(result =>
        result.locator.section === item.sectionIndex && result.locator.quote === item.text
        && result.judgment === "supported" && result.nature === item.judgment))
      ? { ...item, judgment: "unverified" } : item) ?? [];
    if (data.evidenceStatus === "verified") data.evidenceStatus = "unverified";
  }
  return { kind: artifact.kind, id: artifact.id, version: artifact.version,
    upstream: artifact.upstream.map(({ id, version }) => ({ id, version })), ...data,
    ...(checked ? { researchEvaluation: checked } : {}),
    ...(artifact.replaces ? { replaces: { id: artifact.replaces.id, version: artifact.replaces.version } } : {}),
    ...(artifact.clarificationInputs ? { clarificationInputs: artifact.clarificationInputs.map(({ cardId, questionId }) => ({ cardId, questionId })) } : {}),
    ...(repositorySource ? { repositorySource } : {}) };
}

// 公开检索只核对原文片段。后续生成和手工修订必须沿用本轮来源，不能用同名编号换网址或把推论改成事实。
function bindResearchSources(artifact: DocumentArtifact, flow: Flow): DocumentArtifact {
  if (flow.discoveredIssue || !publicResearchHeader.test(flow.prompt.split(/\r?\n/u, 1)[0]?.trim() ?? "")) return artifact;
  const query = !flow.replan && publicResearchQuery(flow.prompt);
  const initial = artifact.kind === "research" && query && scrubAuditText(query) === query
    && artifact.sections[1]?.text.includes("\n\n公开检索 · ");
  const original = flow.outputs.flatMap(output => output.artifacts).find(item => item.kind === "research");
  const evidence = (artifact.evidence ?? []).filter(({ id, source }) => {
    if (source.kind !== "web" && source.kind !== "paper") return true;
    if (initial) return source.kind === "web";
    return original?.evidence?.some(item => item.id === id && item.source.kind === "web" && source.kind === "web"
      && item.source.url === source.url && item.source.accessedAt === source.accessedAt);
  });
  const conclusions = artifact.conclusions?.map(item => item.judgment === "fact"
    ? { ...item, judgment: "unverified" as const } : item);
  return projectArtifact({ ...artifact, evidence, conclusions: conclusions ?? [] });
}

export function checkDocumentAcceptance(artifact: DocumentArtifact, parents: readonly DocumentArtifact[], flow?: Flow): DocumentArtifact {
  if (flow) artifact = bindResearchSources(artifact, flow);
  const parentKind = artifact.kind === "prd" ? "requirements" : artifact.kind === "development-plan" ? "prd" : undefined;
  if (!parentKind) return artifact;
  const parent = parents.find(item => item.kind === parentKind && artifact.upstream.some(ref => ref.id === item.id && ref.version === item.version));
  if (!parent) return artifact;
  const expected = projectArtifact(parent).acceptanceIds ?? [];
  const actual = artifact.acceptanceIds ?? [];
  const changed = [...new Set([...expected, ...actual])].filter(id => expected.includes(id) !== actual.includes(id));
  if (!changed.length) return artifact;
  return { ...artifact, evidenceStatus: "unverified", evidenceDiagnostics: [...(artifact.evidenceDiagnostics ?? []),
    ...changed.map(id => ({ code: "acceptance-mismatch" as const, id, sectionIndex: 0 }))] };
}

export function readPlanningDecision(input: string | undefined): (Record<string, unknown> & { reason: string }) | undefined {
  try {
    const value: unknown = JSON.parse(input ?? "");
    if (isRecord(value) && typeof value.reason === "string" && value.reason.trim() && value.reason.length <= 200) {
      return { ...value, reason: scrubAuditText(value.reason.trim()) };
    }
  } catch {
    // 无法核实的判断由完整流程处理，原始候选内容无需落库。
  }
}

// 这些检查只能否决精简，不能代替调研判断、质量复核或执行授权。
export function conflictsWithShortcut(text: string) {
  return /权限|鉴权|认证|授权|并发|竞态|迁移|沙箱|安全边界|持久化|permission|auth(?:orization|entication)?\b|concurren|migration|sandbox|race condition/iu.test(text)
    || /(?:验收|范围|依赖|前置|方案|结果|标准|边界)[^。；\n]{0,16}(?:待定|待确认|未定|不明确|未确定|未知|待补充|待明确)|尚?未(?:就绪|合入|合并)|\b(?:tbd|blocked by|depends on)\b/iu.test(text);
}

function referencedIssues(text: string) {
  return [...text.matchAll(/(?:[#＃]|\/issues\/|(?:工单|issue)\s*)([1-9]\d*)/giu)].map(match => Number(match[1]));
}

function planningEvidenceMatches(flow: Flow, basis: unknown, issue: unknown) {
  const { project, discoveredIssue } = flow;
  if (conflictsWithShortcut(flow.prompt) || conflictsWithShortcut(flow.replan?.findings ?? "")) return false;
  const frozen = gitSha1Pattern.test(project?.repository?.revision ?? "");
  const cited = referencedIssues(flow.prompt);
  if (basis === "issue") {
    if (!isPositiveInteger(issue) || project?.github.status !== "read" || !project.github.repo || !frozen) return false;
    const repo = project.github.repo.toLowerCase();
    const qualified = flow.prompt.matchAll(/(?:github\.com\/)?([\w.-]+\/[\w.-]+)(?=(?:[#＃]|\/issues\/)\d+)/giu);
    for (const match of qualified) if (match[1]?.toLowerCase() !== repo) return false;
    if (cited.some(number => number !== issue) || (!discoveredIssue && !cited.length)) return false;
    if (discoveredIssue && (discoveredIssue.number !== issue
      || discoveredIssue.repo.toLowerCase() !== repo)) return false;
    const candidate = project.issueCandidates?.find(item => item.number === issue);
    if (!candidate?.body?.trim() || candidate.truncated
      || candidate.revision !== issueRevision({ title: candidate.title, body: candidate.body })) return false;
    // 引用其他工单时需要核对交付与依赖，单凭候选正文不能证明前置已满足。
    const text = [candidate.title, candidate.body].join("\n");
    const references = issueReferences(text, new Set([repo]));
    return !conflictsWithShortcut(text) && !references.some(item => item.dependency || item.number !== issue)
      && !referencedIssues(text).some(number => number !== issue)
      && !/依赖于|需要先|必须先|合并后|合入后|前置条件[：:]\s*(?!无)/u.test(text);
  }
  if (discoveredIssue || issue !== null || cited.length) return false;
  if (basis === "request") return !!flow.prompt.trim();
  return basis === "repository" && frozen && project?.planningSources?.omitted === 0
    && project.planningSources.files.length > 0 && project.planningSources.files.every(file => file.status === "read");
}

function isDescriptiveList(before: string) {
  const lines = before.split("\n");
  const listItem = /^[ \t]*(?:[-*+]|\d+[.)、])[ \t]+/u;
  if (!listItem.test(lines.pop() ?? "")) return false;
  // 示例标题约束整个连续列表；空行和前面的列表项都不代表示例已结束。
  while (lines.length) {
    const line = lines.pop() ?? "";
    if (/(?:示例|例子|例如|比如|验收|用例|输入|引文|引用|样例|文案|名称)[^\n。！？；，,]*[：:][^\n]*$/u.test(line)) return true;
    if (line.trim() && !listItem.test(line)) return false;
  }
  return false;
}

// 切换要求需要完整的指令分句。描述系统或其他用户的操作不能改变本轮范围。
function planningDirective(subject: string) {
  const request = subject.replace(/(?:把|将)(?:本轮|本次|这次)(?:任务|规划|需求)?(?=改为|转为|改成|切换到)/u, "");
  const match = /^(?:本次|本轮|这次|现在|接下来|我|我们|希望|想要|需要|先|请|你|帮我|给我|务必|直接|立即|重新|继续|暂时|只需|仅需|帮忙|\s)*(改为|转为|改成|切换到|开始|进行)?$/u.exec(request);
  if (!request || !match) return undefined;
  return match[1] ? "switch" : "direct";
}

export function planningInstruction(prompt: string) {
  // 引文和代码是任务材料。留一个占位符，避免删除后将两侧文字拼成新指令。
  return prompt.replace(/\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60|「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"\n]*"|'[^'\n]*'/gu, "…");
}

export function requestedDepth(prompt: string) {
  const instruction = planningInstruction(prompt);
  const modes = /(?:仅|只)(?:需|要|做|进行)?调研|仅做研究|\bresearch[ -]only\b|(?:深度|深入|完整)规划|\bdeep planning\b/giu;
  let depth: "research-only" | "deep" | "full" | undefined;
  for (const match of instruction.matchAll(modes)) {
    const before = instruction.slice(0, match.index);
    // 冒号后的换行、列表项仍可属于上文的示例或验收描述。不能把整段功能说明当成本轮指令。
    const clause = before.split(/[。！？；，,;!?\n]/u).at(-1)?.trim() ?? "";
    // 分号和逗号都能分隔示例项。是否另起要求取决于后一个分句的指令。
    const context = before.trimEnd().split(/[。！？!?]/u).at(-1) ?? "";
    const directed = /(?:请|本次|本轮|这次|现在|帮我|务必)(?:先|暂时|只需|仅需|希望|请|帮忙|帮我|你)*$/u.test(clause);
    // 编号验收中的对照输入并非本轮指令，例如“信息不足或只调研的请求”。
    if (!directed && /^\s*AC-\d+[：:]/u.test(before.split("\n").at(-1) ?? "")
      && /^的(?:请求|输入|用例|场景)/u.test(instruction.slice(match.index + match[0].length))) continue;
    // 逗号也可连接多个示例。仅在示例之后另起明确的本轮要求时切回指令语境。
    const example = /(?:示例|例子|例如|比如|验收|用例|输入|引文|引用|样例|文案|名称|标题|标签|按钮名|显示名|文字|文本)[^\n。！？；，,]*[：:]\s*([^\n]*)$/u.exec(context);
    // “针对登录场景”给出调研对象。单独出现“场景”不能把后面的请求当作示例。
    const topic = /^(?:请|本次|本轮|这次|现在|帮我|务必|先)*(?:针对|对于|关于|围绕|就|面向)[^：:]+$/u.test(clause);
    const separateRequest = (planningDirective(clause) !== undefined || (topic && /^(?:本次|本轮|这次|现在|请)/u.test(clause)))
      && /[，,；;]/u.test(example?.[1] ?? "");
    if (isDescriptiveList(before)
      || (example && !separateRequest)
      || /(?:(?:名(?:称|字)?|文案|标题|标签|文字|文本)\s*(?:为|是|(?:设[置定]?|改|更改|修改|调整|命名)[为成])|名叫|叫[作做]?|命名为)$/u.test(clause)
      || !directed && !topic && /验收|覆盖|示例|例如|比如|用例|引文|引用|场景|当用户|如果用户/u.test(clause)) continue;
    const negation = /(?:不|不要|不需要|无需|取消|不是|禁止|别|不用|不想|没必要|do not|don't)(?:再|进行|做)*$/iu.exec(clause);
    if (negation) {
      // 已限定本轮范围时，故障描述中的否定不等于撤销指令。
      const prefix = clause.slice(0, negation.index).trim();
      const revokes = !prefix || /(?:本次|本轮|这次|现在|请|改为|改成|我|我们|我要|我希望)$/u.test(prefix);
      if (/调研|研究|research/iu.test(match[0]) && (depth !== "research-only" || revokes)) depth = "full";
      continue;
    }
    if (/(?:实现|增加|添加|新增|开发|修改|修复|支持|设计|提供|创建|叫做)(?:一个|这个|一个叫|一个叫做)?$/u.test(clause)) continue;
    const after = instruction.slice(match.index + match[0].length);
    // “比较 A 与深度规划”中的模式是讨论对象。独立的新指令仍可以改变本轮要求。
    const research = /调研|研究|research/iu.test(match[0]);
    const subject = clause.split(/[：:]/u).at(-1)?.trim() ?? "";
    // 补交的对照材料可以提及另一种模式，独立的改口或不明确的限制仍按只调研处理。
    if (research && /(?:维护端|维护者|验收方|测试端|我来)(?:负责)?(?:补充|补交|补做|补|附上|附)(?:真实|实际|一份|一个)?$/u.test(subject)
      && hasDevelopmentAction(before)
      && /^的?对照(?:组|实验|材料|结果)?(?:[、，,。；;！!？?\s]|$)/u.test(after)) continue;
    if (!directed && /(?:比较|对比|介绍|分析|解释|总结|了解|讨论|说明)(?:一下)?(?:[^。！？；，,;!?]*(?:与|和|跟|及))?$/u.test(subject)) continue;
    if (!research) {
      // 指定只调研后，提到另一种模式不改变授权范围。必须有明确的切换动作。
      const directive = planningDirective(subject);
      const explicitRequest = directive === "switch" || (directive === "direct" && /请|帮我|务必/u.test(subject));
      if (depth === "research-only" && !explicitRequest) continue;
      if (/^\s*(?:与|和|跟|及|还是|相比|的|有哪|是什|是否|为何|为什么|能否)/u.test(after)) continue;
      // “请深度规划如何改进”中，“如何改进”是规划内容。
      if (!explicitRequest && /^\s*(?:怎么|如何)/u.test(after)) continue;
    }
    // 同样是“按钮不显示”，规定展示行为和追问故障原因有不同的范围。
    if (!directed) {
      const interaction = /(?:选择|选中|点击|勾选|按下|切换到|输入|键入|填写)$/u.test(clause);
      if (interaction && (/用户|使用者|成员|系统|验收|示例/u.test(context) || /^(?:后|时|选项|按钮|模式|入口)/u.test(after))) continue;
      if (/^(?:时(?:不|应|需|要|可|，)|等检查)/u.test(after)) continue;
      const description = /^的?(?:模式|按钮|选项|功能|场景|入口)(?:应|需|要|将|可|不|在|显示|展示|必须)/u.test(after);
      if (description && !/^[^。！？；，,;!?\n]*(?:原因|问题|故障|为何|为什么)/u.test(after)) continue;
    }
    depth = research ? "research-only" : "deep";
  }
  return depth;
}

function hasDevelopmentAction(prompt: string, deliveryOnly = false) {
  // 肯定与否定共用动作词表。逐项判断，避免“不新增，修复旧功能”被整体排除。
  const actions = /(?:(不需要|不要|无需|不用|禁止|不得|不|别)\s*)?(?:再|进行|自动)*(?:实现|开发|修改|交付|建单|派发|提交|规划|修复|新增|添加)/gu;
  let negatedEnd: number | undefined;
  for (const action of prompt.matchAll(actions)) {
    // “不修复旧功能或新增功能”中的宾语不终止否定，分句和转折则重新判断。
    const between = prompt.slice(negatedEnd ?? 0, action.index);
    const joined = negatedEnd !== undefined && !/[，,。！？；;!?\n]|但是|但请|不过|然而|改为|改成/u.test(between)
      && /(?:或(?:者)?|和|与|及|以及|、)\s*$/u.test(between);
    if (deliveryOnly && (action[0].endsWith("规划") || (action[0].endsWith("开发")
      && /^(?:计划|工具|文档|流程|环境|人员|阶段)/u.test(prompt.slice(action.index + action[0].length))))) continue;
    if (!action[1] && !joined) return true;
    negatedEnd = action.index + action[0].length;
  }
  return false;
}

export function excludesDelivery(instruction: string) {
  return /(?:只|仅)(?:做)?(?:规划|讨论|分析)|(?:不|别|无需)(?:进行)?(?:选单|派发|交付)/u.test(instruction);
}

// 仅供解释选单未开始的原因，不用于派发或授予权限。
export function expectsIssueSelection(flow: Flow) {
  if (flow.status !== "ready" || flow.planning?.route === "research-only") return false;
  if (flow.discoveredIssue) return true;
  const [first, ...body] = flow.prompt.split(/\r?\n/u);
  const instruction = planningInstruction(publicResearchHeader.test(first?.trim() ?? "") ? body.join("\n") : flow.prompt);
  // “推进工单”仅用于展示意图，不能改变正式选单器对指定目标的解释。
  const target = requestedIssueTarget(instruction.trim().replace(/^((?:请)?(?:继续)?\s*)推进/u, "$1执行"));
  return requestedDepth(instruction) !== "research-only"
    && !excludesDelivery(instruction)
    && (!!target || hasDevelopmentAction(instruction, true));
}

export function selectPlanningRound(flow: Flow, researchVersion: number, text: string | undefined,
  canOfferDelivery: () => boolean): PlanningRound {
  const decision = readPlanningDecision(text);
  let route: PlanningRoute = "full";
  let reason = "首次调研缺少一致、可核对的规划判断，采用完整流程。";
  // 首行标注的是研究对象。只从后文判断交付意图，保留原始请求用于取证与审计。
  const [first, ...body] = flow.prompt.split(/\r?\n/u);
  const instruction = !flow.discoveredIssue && publicResearchHeader.test(first?.trim() ?? "")
    ? body.join("\n") : flow.prompt;
  const explicit = requestedDepth(instruction);
  // 否定调研限定只排除提前结束，仍保留已核实的精简开发路径。
  const intent = explicit === "full" && decision?.intent === "implementation" ? decision.intent : explicit ?? decision?.intent;
  if (intent === "research-only" && !flow.discoveredIssue
    && (explicit === "research-only" || !hasDevelopmentAction(instruction))) {
    route = "research-only";
    reason = "本轮只调研，不创建或派发工单。";
  } else if (intent === "deep") {
    reason = "需求明确要求深度规划，保留全部步骤。";
  } else if (decision && intent === "implementation") {
    const { risk, permission, dependency, gap, technology, basis, issue } = decision;
    if (risk === "high" || permission === "sensitive" || gap === "material") {
      reason = `调研识别到高风险、权限事项或重大歧义，采用完整流程。${decision.reason}`;
    } else if ((risk === "low" || risk === "standard") && permission === "unchanged" && dependency === "clear"
      && (gap === "none" || gap === "clarify") && (technology === "settled" || technology === "compare")
      && planningEvidenceMatches(flow, basis, issue)) {
      if (risk === "low" && gap === "none" && technology === "settled") route = "simple";
      if (risk === "standard") {
        const clarify = gap === "clarify";
        const compare = technology === "compare";
        route = clarify && compare ? "standard-clarify-compare"
          : clarify ? "standard-clarify" : compare ? "standard-compare" : "standard";
      }
      if (route !== "full") reason = basis === "issue" ? `已核对冻结工单 #${issue}。${decision.reason}` : decision.reason;
    }
  }
  const formalDelivery = route !== "full" && route !== "research-only" && canOfferDelivery();
  return { route, steps: planningPath(route, formalDelivery), researchVersion, completed: 1,
    reason, ...(formalDelivery ? { formalDelivery: true } : {}) };
}

export function clarificationOrigin(flow: Flow, phase: Phase, targets: readonly PhaseTarget[]): ClarificationOrigin {
  const requirement = targets.find(target => target.kind === "requirements")
    ?? flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements");
  const revision = flow.project?.repository?.revision;
  return { phase: phase.title, request: { id: flow.source.id, version: flow.source.version },
    ...(requirement ? { requirements: { id: requirement.id, version: requirement.version } } : {}),
    ...(revision ? { revision } : {}) };
}

export function nextTargets(flow: Flow, phase: Phase): PhaseTarget[] {
  const versions = new Map<ArtifactKind, ArtifactVersion>([[flow.source.kind, flow.source]]);
  for (const { artifacts } of flow.outputs) {
    for (const artifact of artifacts) versions.set(artifact.kind, artifact);
  }
  return phase.artifacts.map(kind => {
    // 同阶段的开发计划引用本阶段待生成的 PRD。阶段成功后一次性记录两份产物。
    const upstream = definitions[kind].upstream.map(source => {
      const artifact = versions.get(source);
      if (!artifact) throw new Error(`Missing upstream artifact: ${source}`);
      return { id: artifact.id, version: artifact.version };
    });
    const previous = [...(flow.planHistory ?? [])].reverse().find(item => item.kind === kind);
    const replaces = previous && { id: previous.id, version: previous.version };
    const target = { kind, id: previous?.id ?? `${flow.id}/${kind}`, version: (previous?.version ?? 0) + 1, upstream,
      ...(replaces ? { replaces } : {}) };
    versions.set(kind, target);
    return target;
  });
}

export function buildPhaseOutput(flow: Flow, phase: Phase, targets: readonly PhaseTarget[], result: readonly string[],
  confirmed: NonNullable<Flow["clarifications"]>, redact: boolean) {
  const clarificationInputs = confirmed.map(({ cardId, questionId }) => ({ cardId, questionId }));
  // 项目快照会在重规划时替换，产物需要保留生成时核对过的原仓库与提交。
  const repositorySource = flow.project?.github.status === "read"
    ? { repo: flow.project.github.repo, revision: flow.project.repository?.revision }
    : undefined;
  const content = new Map(phase.fields.map((title, index) => [title, redact ? scrubAuditText(result[index] ?? "") : result[index] ?? ""]));
  const artifacts: DocumentArtifact[] = [];
  const codePaths = flow.project?.planningSources?.files.filter(file => file.status === "read").map(file => file.path) ?? [];
  for (const target of targets) {
    const source = isRepositorySource(repositorySource) ? repositorySource : undefined;
    const sections = definitions[target.kind].fields.map(title => ({ title, text: content.get(title) ?? "" }));
    const artifact: DocumentArtifact = { kind: target.kind, id: target.id, version: target.version, upstream: target.upstream,
      ...readDocumentEvidence(sections, source, [], codePaths),
      ...(target.replaces ? { replaces: target.replaces } : {}),
      ...(clarificationInputs.length ? { clarificationInputs } : {}),
      ...(source ? { repositorySource: source } : {}) };
    artifacts.push(checkDocumentAcceptance(artifact, [...flow.outputs.flatMap(output => output.artifacts), ...artifacts], flow));
  }
  return { output: { title: phase.title, artifacts }, clarificationInputs };
}
