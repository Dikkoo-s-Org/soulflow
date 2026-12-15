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

function requestedDepth(prompt: string) {
  // 引文和代码是任务材料。留一个占位符，避免删除后将两侧文字拼成新指令。
  const instruction = prompt.replace(/\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]*\x60|「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"\n]*"|'[^'\n]*'/gu, "…");
  const modes = /(?:仅|只)(?:需|要|做|进行)?调研|仅做研究|\bresearch[ -]only\b|(?:深度|深入|完整)规划|\bdeep planning\b/giu;
  let depth: "research-only" | "deep" | "full" | undefined;
  for (const match of instruction.matchAll(modes)) {
    const before = instruction.slice(0, match.index);
    // 冒号后的换行、列表项仍可属于上文的示例或验收描述。不能把整段功能说明当成本轮指令。
    const clause = before.split(/[。！？；，,;!?\n]/u).at(-1)?.trim() ?? "";
    // 分号和逗号都能分隔示例项。是否另起要求取决于后一个分句的指令。
    const context = before.trimEnd().split(/[。！？!?]/u).at(-1) ?? "";
    const directed = /(?:请|本次|本轮|这次|现在|帮我|务必)(?:先|暂时|只需|仅需|希望|请|帮忙|帮我|你)*$/u.test(clause);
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

function hasDevelopmentAction(prompt: string) {
  // 肯定与否定共用动作词表。逐项判断，避免“不新增，修复旧功能”被整体排除。
  const actions = /(?:(不需要|不要|无需|不用|禁止|不得|不|别)\s*)?(?:再|进行|自动)*(?:实现|开发|修改|交付|建单|派发|提交|规划|修复|新增|添加)/gu;
  let negatedEnd: number | undefined;
  for (const action of prompt.matchAll(actions)) {
    // “不修复旧功能或新增功能”中的宾语不终止否定，分句和转折则重新判断。
    const between = prompt.slice(negatedEnd ?? 0, action.index);
    const joined = negatedEnd !== undefined && !/[，,。！？；;!?\n]|但是|但请|不过|然而|改为|改成/u.test(between)
      && /(?:或(?:者)?|和|与|及|以及|、)\s*$/u.test(between);
    if (!action[1] && !joined) return true;
    negatedEnd = action.index + action[0].length;
  }
  return false;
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
  const output = { title: phase.title, artifacts: targets.map(target => ({
    ...target, ...(clarificationInputs.length ? { clarificationInputs } : {}),
    ...(isRepositorySource(repositorySource) ? { repositorySource } : {}),
    sections: definitions[target.kind].fields.map(title => ({ title, text: content.get(title) ?? "" })),
  })) };
  return { output, clarificationInputs };
}
