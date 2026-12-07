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
  { title: "需求澄清", artifacts: ["requirements"], instruction: "判断还有哪些产品决定会实质影响范围或验收；有必要时使用 request_user_input 收集答案。形成包含使用者、场景、范围和编号验收条件的结构化需求。" },
  { title: "技术选型", artifacts: ["technology"], instruction: "比较满足需求的技术方案与约束。影响交付的重大选择使用 request_user_input 确认；保留必要的假设。" },
  { title: "开发文档", artifacts: ["prd", "development-plan"], instruction: [
    "分别生成可审阅的 PRD 和开发计划。开发计划基于本阶段生成的 PRD 和已记录的技术选型，引用需求验收条件并说明实现顺序和验证方法。",
    "区分开工条件和交付证据。开工条件要说明缺了什么就无法在授权范围内安全实现，例如未定的权限边界、必须用的外部接口或缺失的上游契约。由本工单建立的测试环境和实现后才有的请求、审计或交付回执，写成验收步骤和预期结果。需要其他人提供的真实联调资源，应写清何时需要及由谁准备，不能记作已验证。",
  ].join(" ") },
  { title: "拆单", artifacts: ["ticket-drafts"], instruction: "根据开发计划起草独立可验证的工单，列出对应验收条件、依赖和验证方式。保持为待审阅的草稿。" },
] as const;

export const phases = steps.map(step => ({
  ...step, fields: step.artifacts.flatMap<string>(kind => definitions[kind].fields),
}));

export const maxArtifactTextLength = 6000;
