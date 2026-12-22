export const definitions = {
  research: { fields: ["场景与已有依据", "待核实事项"], upstream: ["request"] },
  requirements: { fields: ["目标与范围", "验收条件"], upstream: ["research"] },
  technology: { fields: ["推荐方案", "依据与取舍"], upstream: ["requirements"] },
  prd: { fields: ["PRD"], upstream: ["requirements"] },
  "development-plan": { fields: ["开发计划"], upstream: ["prd", "technology"] },
  "ticket-drafts": { fields: ["建议工单", "依赖与验证"], upstream: ["development-plan"] },
} as const;

const steps = [
  { title: "调研", artifacts: ["research"], instruction: "归纳可核实的现状、用户场景和相关方案。说明证据来源，缺少依据的事项明确列为待核实。" },
  { title: "需求澄清", artifacts: ["requirements"], instruction: [
    "按本阶段的重大选择讨论规则处理尚未决定的差异。形成包含使用者、场景、范围和编号验收条件的结构化需求。",
    "原工单或原始需求已有明确验收编号时，按原文顺序逐项保留原编号、数量和含义，不重排、不重新编号、不合并不同验收项。每项只占一个非空行，将该编号下的全部操作、异常场景和对应预期结果合并到同一行，不把步骤或预期另起一行。",
    "未编号需求按需澄清，按实际需求确定验收项数量，完整覆盖已确认的范围和异常场景。逐项编号并在目标与范围中说明与原始需求及有效答复的对应关系，确保来源可追溯。",
    "「验收条件」只输出逐项编号的验收内容，每项一行，禁止附加标题、清单、小结或交付说明。将原文要求的整体交付安排完整写入「目标与范围」，包括适用的真实夹具运行、桌面和手机预览、复核、合并及人工确认安排，注明所需证据、准备人和取得时点。",
  ].join(" ") },
  { title: "技术选型", artifacts: ["technology"], instruction: "比较满足需求的技术方案与约束。保留必要的假设。" },
  { title: "开发文档", artifacts: ["prd", "development-plan"], instruction: [
    "分别生成可审阅的 PRD 和开发计划。开发计划基于本阶段生成的 PRD 和已记录的技术选型，引用需求验收条件并说明实现顺序和验证方法。",
    "PRD 和开发计划都要完整承接「目标与范围」中的整体交付安排、证据要求、准备人和取得时点。按原编号逐项对应操作、异常场景、预期结果和验证证据，不遗漏、不交换归属，不把整体交付安排另编为验收项。缺少的证据标为待验收。",
    "区分开工条件和交付证据。开工条件要说明缺了什么就无法在授权范围内安全实现，例如未定的权限边界、必须用的外部接口或缺失的上游契约。由本工单建立的测试环境和实现后才有的请求、审计或交付回执，写成验收步骤和预期结果。需要其他人提供的真实联调资源，应写清何时需要及由谁准备，不能记作已验证。",
  ].join(" ") },
  { title: "拆单", artifacts: ["ticket-drafts"], instruction: "根据开发计划起草独立可验证的工单，列出对应验收条件、依赖和验证方式。保持为待审阅的草稿。" },
] as const;

type PhaseDefinition = {
  title: (typeof steps)[number]["title"];
  artifacts: readonly (keyof typeof definitions)[];
  instruction: string;
};

const decisionDiscussion = [
  "重大选择讨论规则。对照原始需求和有效答复，区分负责人明确决定、代码现状、历史提案和助手推荐。",
  "以原始委托和最新有效答复为准。沿用同一问题上较新的明确决定，无需重复提问。区分自主选择与用户确认，只有负责人给出的明确决定才构成确认。已有实现、历史提案、助手推荐、沉默和超时均不能作为确认依据，也不产生授权。",
  "在既定授权内，依据长期目标、现有优先级和可核实的证据，自主选择并验证产品及工程细节。事实不清先查证，本阶段无法验证的效果写明验证办法并标为待核实。",
  "多个合格方案无需提问。效果相近时优先选择简单、易维护、易回退的方案。现有优先级能解决的目标冲突直接处理。",
  "授权内的自主选择影响其他工作或交付预期时，说明依据、影响和验证办法，无需等待答复。", 
  "只有现有优先级无法解决实质冲突，或必须改变范围、授权、验收或交付终点时，才用 request_user_input 询问尚未决定的差异。说明候选方案、建议、理由、各方案的代价及对权限、迁移和维护的影响。", 
  "未获明确答复时将该选择保留为待决事项，不替负责人作出确认或扩大授权。常规实现直接处理，单纯收集资料无需负责人拍板。", 
].join(" ");

function withFields(step: PhaseDefinition) {
  const needsDiscussion = step.artifacts.includes("requirements") || step.artifacts.includes("technology");
  return {
    ...step,
    instruction: needsDiscussion ? `${step.instruction} ${decisionDiscussion}` : step.instruction,
    fields: step.artifacts.flatMap<string>(kind => definitions[kind].fields),
  };
}

export const phases = steps.map(withFields);

function combinedPhase(title: PhaseDefinition["title"], ...ordinals: (1 | 2 | 3 | 4)[]) {
  const inputs = ordinals.map(ordinal => steps[ordinal]);
  return withFields({
    title,
    artifacts: inputs.flatMap<keyof typeof definitions>(step => step.artifacts),
    instruction: [
      "按下列顺序在同一次会话生成产物。后生成的产物应引用本次先生成的产物。",
      ...inputs.map(step => step.instruction),
    ].join(" "),
  });
}

const groupedPhases = {
  "requirements-technology": combinedPhase("技术选型", 1, 2),
  "technology-documents": combinedPhase("开发文档", 2, 3),
  "integrated-drafts": combinedPhase("开发文档", 1, 2, 3, 4),
  "integrated-documents": combinedPhase("开发文档", 1, 2, 3),
};
const phaseOrdinals = { research: 0, requirements: 1, technology: 2, documents: 3, drafts: 4 } as const;
export type PlanningStep = keyof typeof phaseOrdinals | keyof typeof groupedPhases;

const planningPaths = {
  goal: ["research"],
  delivery: ["research", "requirements"],
  "delivery-design": ["research", "requirements-technology"],
  full: ["research", "requirements", "technology", "documents"],
  simple: ["research", "integrated-documents"],
  standard: ["research", "integrated-documents"],
  "standard-clarify": ["research", "requirements", "technology-documents"],
  "standard-compare": ["research", "requirements-technology", "documents"],
  "standard-clarify-compare": ["research", "requirements", "technology", "documents"],
  "research-only": ["research"],
} as const satisfies Record<string, readonly PlanningStep[]>;
export type PlanningRoute = keyof typeof planningPaths;

export function isPlanningRoute(value: unknown): value is PlanningRoute {
  return typeof value === "string" && Object.hasOwn(planningPaths, value);
}

export function planningPath(route: PlanningRoute, formalDelivery: boolean): readonly PlanningStep[] {
  if (!formalDelivery && route === "simple") return ["research", "integrated-drafts"];
  const path = planningPaths[route];
  return route === "research-only" || formalDelivery ? path : [...path, "drafts"];
}

export function phaseAt(ordinal: number, planning?: { steps: readonly PlanningStep[] }) {
  if (!planning) return phases[ordinal];
  const id = planning.steps[ordinal];
  if (id === undefined) return;
  return id in phaseOrdinals ? phases[phaseOrdinals[id as keyof typeof phaseOrdinals]]
    : groupedPhases[id as keyof typeof groupedPhases];
}

export const maxArtifactTextLength = 6000;

export const publicResearchHeader = /^(?:请)?(?:联网公开调研|公开调研|公开检索)[：:][ \t]*(.+)$/u;

// 只有请求首行显式标为公开的问题可以离开工作台，正文、项目快照、工单及澄清不参加取词。
export function publicResearchQuery(prompt: string) {
  const first = prompt.split(/\r?\n/u, 1)[0]?.trim();
  // 题目中的引号仅用于区分示例和指令。取词后仍须通过全部外发检查。
  const query = publicResearchHeader.exec(first ?? "")?.[1]
    ?.replace(/「([^「」“”]+)」|“([^「」“”]+)”/gu, "$1$2").trim();
  // 任一段对网络行为有限制，优先保留本地调研。否定和动作之间可能有其他修饰词。
  if (/(?:禁|勿|不|拒绝|别|无需|无须|避免|停止)[^。！？\n]*(?:网|外部|外传|外发|发送|对外|公开|检索|搜索|访问|分享|在线|上传|传输)|(?:只|仅)(?:允许|限|用|在)?(?:本地|仓内|内部|本仓|项目内)/u.test(prompt)) return;
  if (query && /个人|本地|知识库|私人|私密|公司|客户|内网|保密|机密|账号|手机号|邮箱|我的|我们|confidential|intranet|personal/iu.test(query)) return;
  if (!query || query.length > 180 || /离线|offline|(?:do not|don't|no|never) [^.!?\n]*(?:search|browse|web|network|send|online|internet)/iu.test(prompt)) return;
  if (!/^[\p{L}\p{N} .，、,。?？()（）+_\-]+$/u.test(query)
    || /凭据|口令|私钥|密码|密钥|令牌|验证码|私有|内部|本仓|本项目|工单|本机|用户名|token|password|secret|private|internal|credential|authorization|api[ -]?key|localhost|\d+\.\d+\.\d+\.\d+|[a-z\d]{28}|\d{10}/iu.test(query)) return;
  return query;
}
