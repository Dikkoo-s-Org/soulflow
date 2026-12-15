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
    "判断还有哪些产品决定会实质影响范围或验收；有必要时使用 request_user_input 收集答案。形成包含使用者、场景、范围和编号验收条件的结构化需求。",
    "原工单或原始需求已有明确验收编号时，按原文顺序逐项保留原编号、数量和含义，不重排、不重新编号、不合并不同验收项。每项只占一个非空行，将该编号下的全部操作、异常场景和对应预期结果合并到同一行，不把步骤或预期另起一行。",
    "未编号需求按需澄清，按实际需求确定验收项数量，完整覆盖已确认的范围和异常场景。逐项编号并在目标与范围中说明与原始需求及有效答复的对应关系，确保来源可追溯。",
    "「验收条件」只输出逐项编号的验收内容，每项一行，禁止附加标题、清单、小结或交付说明。将原文要求的整体交付安排完整写入「目标与范围」，包括适用的真实夹具运行、桌面和手机预览、复核、合并及人工确认安排，注明所需证据、准备人和取得时点。",
  ].join(" ") },
  { title: "技术选型", artifacts: ["technology"], instruction: "比较满足需求的技术方案与约束。影响交付的重大选择使用 request_user_input 确认；保留必要的假设。" },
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

function withFields(step: PhaseDefinition) {
  return { ...step, fields: step.artifacts.flatMap<string>(kind => definitions[kind].fields) };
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
  full: ["research", "requirements", "technology", "documents", "drafts"],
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
  return route === "full" || route === "research-only" || formalDelivery ? path : [...path, "drafts"];
}

export function phaseAt(ordinal: number, planning?: { steps: readonly PlanningStep[] }) {
  if (!planning) return phases[ordinal];
  const id = planning.steps[ordinal];
  if (id === undefined) return;
  return id in phaseOrdinals ? phases[phaseOrdinals[id as keyof typeof phaseOrdinals]]
    : groupedPhases[id as keyof typeof groupedPhases];
}

export const maxArtifactTextLength = 6000;
