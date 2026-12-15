import { issueReferences } from "../issue-references.mts";
import { issueRevision } from "../../connections/issue-tracker.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { isRepositorySource } from "./checkpoint.mts";
import { definitions, planningPath, publicResearchHeader, type PlanningRoute } from "./phases.mts";
import type { ArtifactKind, ArtifactVersion, ClarificationOrigin, Flow, Phase, PhaseTarget, PlanningRound } from "./state.mts";
import { isRecord, isPositiveInteger } from "../../audit/checkpoint-validation.mts";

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
  // 首行标注的是研究对象。只从后文判断交付意图，保留原始请求用于取证与审计。
  const [first, ...body] = flow.prompt.split(/\r?\n/u);
  const instruction = !flow.discoveredIssue && !flow.replan && publicResearchHeader.test(first?.trim() ?? "")
    ? body.join("\n") : flow.prompt;
  const explicit = requestedDepth(instruction);
  const intent = explicit ?? decision?.intent;
  const action = instruction.replace(/(?:不需要|不要|无需|不用|禁止|不得|不|别)\s*(?:再|进行|自动)?(?:开发|修改|建单|派发|交付|提交|规划|实现)/gu, "");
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
  const output = { title: phase.title, artifacts: targets.map(target => ({
    ...target, ...(clarificationInputs.length ? { clarificationInputs } : {}),
    ...(isRepositorySource(repositorySource) ? { repositorySource } : {}),
    sections: definitions[target.kind].fields.map(title => ({ title, text: content.get(title) ?? "" })),
  })) };
  return { output, clarificationInputs };
}
