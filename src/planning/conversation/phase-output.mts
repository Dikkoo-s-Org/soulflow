import { issueReferences } from "../issue-references.mts";
import { issueRevision } from "../../connections/issue-tracker.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { isRepositorySource } from "./checkpoint.mts";
import { definitions, planningPath, type PlanningRoute } from "./phases.mts";
import type { ArtifactKind, ArtifactVersion, ClarificationOrigin, Flow, Phase, PhaseTarget, PlanningRound } from "./state.mts";
import { isRecord, isPositiveInteger } from "../../audit/checkpoint-validation.mts";

type DocumentArtifact = import("./state.mts").Artifact;
type Evidence = import("./state.mts").PlanningEvidence;
type Conclusion = import("./state.mts").PlanningConclusion;
type Diagnostic = import("./state.mts").EvidenceDiagnostic;
type DocumentData = Pick<DocumentArtifact, "sections" | "evidence" | "conclusions" | "evidenceDiagnostics" | "evidenceStatus" | "acceptanceIds">;
const evidenceId = /^[a-z][a-z\d._-]{0,63}$/i;
const diagnosticCodes = new Set(["missing", "duplicate", "invalid", "stale", "acceptance-mismatch", "acceptance-missing", "acceptance-duplicate", "acceptance-order"]);
const judgments = new Set(["fact", "inference", "recommendation", "unverified"]);
// JSON 字符串内的注释结束符属于数据；不完整标记从起点起整段隐藏。
const evidenceMarker = /<!--\s*souflow-evidence:v1\b((?:"(?:\\[\s\S]|[^"\\])*"|(?!"|-->)[\s\S])*?)(?:-->|$)|<!--\s*souflow-evidence:v1\b[\s\S]*$/g;

export function stripDocumentEvidence(text: string): string {
  return text.replace(evidenceMarker, "").trim();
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
  codePaths?: readonly string[]): DocumentData {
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
    : [...new Set(sections.flatMap(section => section.text.split(/\r?\n/).flatMap(line => acceptanceLine.exec(line)?.[1] ?? [])))];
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
    text: section.text.replace(evidenceMarker, (_marker, json: string | undefined) => {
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
    }).trim(),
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

export function projectArtifact(artifact: DocumentArtifact): DocumentArtifact {
  const repositorySource = isRepositorySource(artifact.repositorySource) ? {
    repo: artifact.repositorySource.repo, revision: artifact.repositorySource.revision,
  } : undefined;
  // 旧记录中的标记不代表曾获准读取，不从标记或当前项目快照补造历史来源。
  const sections = artifact.sections.map(({ title, text }) => ({ title, text: stripDocumentEvidence(text) }));
  const data = documentData(sections, repositorySource, artifact.evidence ?? [], artifact.conclusions ?? [], artifact.evidenceDiagnostics ?? []);
  return { kind: artifact.kind, id: artifact.id, version: artifact.version,
    upstream: artifact.upstream.map(({ id, version }) => ({ id, version })), ...data,
    ...(artifact.replaces ? { replaces: { id: artifact.replaces.id, version: artifact.replaces.version } } : {}),
    ...(artifact.clarificationInputs ? { clarificationInputs: artifact.clarificationInputs.map(({ cardId, questionId }) => ({ cardId, questionId })) } : {}),
    ...(repositorySource ? { repositorySource } : {}) };
}

export function checkDocumentAcceptance(artifact: DocumentArtifact, parents: readonly DocumentArtifact[]): DocumentArtifact {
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

function readPlanningDecision(input: string | undefined): (Record<string, unknown> & { reason: string }) | undefined {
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
function conflictsWithShortcut(text: string) {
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

function requestedDepth(prompt: string) {
  // 按短语判断否定范围。“只调研不要开发”与“不只调研”含义相反，功能名也不代表本次意图。
  const instruction = prompt.replace(/「[^」]*」|“[^”]*”|\x60[^\x60]*\x60/gu, "");
  const modes = /(?:仅|只)(?:需|要|做|进行)?调研|仅做研究|\bresearch[ -]only\b|(?:深度|深入|完整)规划|\bdeep planning\b/giu;
  for (const match of instruction.matchAll(modes)) {
    const before = instruction.slice(0, match.index).trimEnd();
    if (/(?:不|不要|不需要|无需|取消|不是|禁止|别|不用|不想|没必要|do not|don't)$/iu.test(before)
      || /(?:实现|增加|添加|新增|开发|修改|修复|支持|设计|提供)(?:一个|这个|名为|名叫)?$/u.test(before)) continue;
    return /调研|研究|research/iu.test(match[0]) ? "research-only" : "deep";
  }
}

export function selectPlanningRound(flow: Flow, researchVersion: number, text: string | undefined,
  canOfferDelivery: () => boolean): PlanningRound {
  const decision = readPlanningDecision(text);
  let route: PlanningRoute = "full";
  let reason = "首次调研缺少一致、可核对的规划判断，采用完整流程。";
  // 用户明确指定的入口优先于模型建议，避免判断字段缺失后继续交付。
  const explicit = requestedDepth(flow.prompt);
  const intent = explicit ?? decision?.intent;
  const action = flow.prompt.replace(/(?:不需要|不要|无需|不用|禁止|不得|不|别)\s*(?:再|进行|自动)?(?:开发|修改|建单|派发|交付|提交|规划|实现)/gu, "");
  if (intent === "research-only" && !flow.discoveredIssue
    && (explicit === "research-only" || !/实现|开发|修改|交付|建单|派发|提交|规划/u.test(action))) {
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
    artifacts.push(checkDocumentAcceptance(artifact, [...flow.outputs.flatMap(output => output.artifacts), ...artifacts]));
  }
  return { output: { title: phase.title, artifacts }, clarificationInputs };
}
