import assert from "node:assert/strict";
import test from "node:test";
import { issueRevision } from "../../src/connections/issue-tracker.mts";
import { nextTargets, selectPlanningRound } from "../../src/planning/conversation/phase-output.mts";
import { phaseAt, planningPath, type PlanningRoute, type PlanningStep } from "../../src/planning/conversation/phases.mts";
import { acceptanceCriteria, readVerification } from "../../src/planning/tickets/quality.mts";
import { createConversationFlows, makePhasePrompt, readPhaseOutput, type Flow } from "../../src/planning/conversation/flow.mts";

const deliveryScope = "维护者准备真实夹具，运行后核对桌面和手机预览，合并后由获授权成员独立人工确认。";
const confirmedAnswer = { cardId: "scope", questionId: "preview", question: "手机是否需要预览？", answer: "保留手机预览。" };

async function planExample(request: string, scope: string, acceptance: string, previous?: string) {
  const prompts = { requirements: "", documents: "" };
  const manager = createConversationFlows(async (flow, phase, targets, planText) => {
    const prompt = makePhasePrompt(flow, phase, targets, planText);
    if (phase.title === "需求澄清") {
      prompts.requirements = prompt;
      return readPhaseOutput(phase, JSON.stringify({
        "目标与范围": scope,
        "验收条件": flow.replan ? acceptance : previous ?? acceptance,
      }));
    }
    if (phase.title === "开发文档") prompts.documents = prompt;
    return phase.fields.map(field => `产物 ${field}`);
  }, 1, undefined, async flow => ({
    evidence: {
      repository: { revision: (flow.replan ? "b" : "a").repeat(40), commits: [] },
      plan: { status: "read" }, github: { status: "unconfigured" },
    },
    planText: "按原工单逐项验收。",
  }), undefined, undefined, () => previous ? [confirmedAnswer] : []);
  const flow = manager.begin(request, "owner");
  assert.ok(flow);
  await manager.settled();
  assert.equal(flow.status, "ready");
  if (previous) {
    const original = structuredClone(flow.outputs.flatMap(output => output.artifacts));
    const oldRequirements = original.find(artifact => artifact.kind === "requirements");
    assert.ok(oldRequirements);
    assert.equal(oldRequirements.sections.find(section => section.title === "验收条件")?.text, previous);
    assert.equal(manager.replan(flow, { batchId: "review", findings: "按原工单纠正错误拆行" }, "owner"), 200);
    await manager.settled();
    assert.equal(flow.status, "ready");
    assert.deepEqual(flow.planHistory, original);
    assert.deepEqual(flow.clarifications, [confirmedAnswer]);
    assert.ok(prompts.requirements.includes(JSON.stringify(oldRequirements)));
    assert.ok(prompts.requirements.includes(confirmedAnswer.answer));
    assert.ok(prompts.requirements.includes("按原工单纠正错误拆行"));
  }
  const artifacts = flow.outputs.flatMap(output => output.artifacts);
  const requirements = artifacts.find(artifact => artifact.kind === "requirements");
  const prd = artifacts.find(artifact => artifact.kind === "prd");
  const plan = artifacts.find(artifact => artifact.kind === "development-plan");
  assert.ok(requirements && prd && plan);
  assert.equal(requirements.version, previous ? 2 : 1);
  if (previous) {
    assert.deepEqual(requirements.replaces, { id: requirements.id, version: 1 });
    assert.deepEqual(requirements.clarificationInputs, [{ cardId: confirmedAnswer.cardId, questionId: confirmedAnswer.questionId }]);
  }
  assert.deepEqual(prd.upstream, [{ id: requirements.id, version: requirements.version }]);
  assert.ok(plan.upstream.some(ref => ref.id === prd.id && ref.version === prd.version));
  assert.equal(requirements.sections.find(section => section.title === "目标与范围")?.text, scope);
  const text = requirements.sections.find(section => section.title === "验收条件")?.text;
  assert.ok(text);
  assert.ok(prompts.requirements.includes(JSON.stringify({ ...flow.source, text: request })));
  assert.ok(prompts.documents.includes(JSON.stringify(requirements)));
  return { flow, prompts, text };
}

const numberedRequest = [
  "查看工单进度。",
  "AC-7：打开工单，显示进度。",
  "切换项目，刷新计数。",
  "读取失败时显示暂不可用。",
  "AC-3：打开证明，显示对应记录。",
  "证明缺失时保留入口并提示待验收。",
  deliveryScope,
].join("\n");
const numberedLines = [
  "AC-7：打开工单，显示进度。切换项目，刷新计数。读取失败时显示暂不可用。",
  "AC-3：打开证明，显示对应记录。证明缺失时保留入口并提示待验收。",
];
const splitHistory = numberedRequest.split("\n").slice(1, -1).join("\n");

for (const previous of [undefined, splitHistory]) {
  const mode = previous ? "重新规划纠正历史拆行并沿用答复" : "首次规划保留原编号和顺序";
  test(`AC-1 ${mode}，每项完整保留操作、异常场景和预期`, async () => {
    const { prompts, text } = await planExample(numberedRequest, deliveryScope, numberedLines.join("\n"), previous);
    assert.match(prompts.requirements, /按原文顺序逐项保留原编号、数量和含义/);
    assert.match(prompts.requirements, /每项只占一个非空行/);
    assert.match(prompts.requirements, /全部操作、异常场景和对应预期结果合并到同一行/);
    assert.match(prompts.requirements, /禁止附加标题、清单、小结或交付说明/);
    assert.deepEqual(text.split("\n"), numberedLines);
    assert.equal(text.split("\n").filter(line => line.trim()).length, 2);
    assert.equal(numberedLines.join(""), splitHistory.replaceAll("\n", ""));
  });

  test(`AC-2 ${mode}时需求与开发文档提示完整传递交付要求`, async () => {
    const { prompts } = await planExample(numberedRequest, deliveryScope, numberedLines.join("\n"), previous);
    for (const prompt of [prompts.requirements, prompts.documents]) {
      assert.match(prompt, /对照原始需求和对应的原工单正文/);
      assert.match(prompt, /按原工单逐项归并/);
      assert.match(prompt, /真实权限、外部访问限制和必须先合入的依赖继续核查/);
      assert.match(prompt, /按实际交付阶段取证，不作为本单开工条件/);
      assert.ok(prompt.includes(deliveryScope));
      if (previous) {
        assert.ok(prompt.includes(confirmedAnswer.answer));
        assert.ok(prompt.includes("按原工单纠正错误拆行"));
      }
    }
    assert.match(prompts.requirements, /整体交付安排完整写入「目标与范围」/);
    assert.match(prompts.documents, /PRD 和开发计划都要完整承接「目标与范围」/);
    assert.match(prompts.documents, /按原编号逐项对应操作、异常场景、预期结果和验证证据/);
    assert.match(prompts.documents, /缺少的证据标为待验收/);
  });
}

test("AC-1 未编号需求按需澄清，按实际范围确定数量并保留来源", async () => {
  const request = "打开列表时显示总数，筛选后更新总数，读取失败时允许重试。";
  const scope = "原始需求中的打开列表、筛选和失败重试分别对应 AC-1、AC-2、AC-3。";
  const lines = ["AC-1：打开列表，显示总数。", "AC-2：筛选后更新总数。", "AC-3：读取失败时允许重试。"];
  const { prompts, text } = await planExample(request, scope, lines.join("\n"));
  assert.match(prompts.requirements, /有必要时使用 request_user_input/);
  assert.match(prompts.requirements, /未编号需求按需澄清，按实际需求确定验收项数量/);
  assert.match(prompts.requirements, /完整覆盖已确认的范围和异常场景/);
  assert.match(prompts.requirements, /确保来源可追溯/);
  assert.deepEqual(text.split("\n"), lines);
  assert.ok(prompts.documents.includes(scope));
});

const verificationSamples = [
  { criterion: "AC-1", procedure: "打开列表并切换筛选条件", expected: "总数随筛选结果更新，保留计数截图作为证明" },
  { criterion: "AC-2", procedure: "打开缺少证明的工单并点击入口", expected: "显示待验收提示，保留交互录像作为证明" },
];

function assertVerificationOwnership(flow: Flow, records: typeof verificationSamples) {
  const criteria = acceptanceCriteria(flow);
  const ids = criteria.map(item => item.id);
  assert.deepEqual(ids, ["AC-1", "AC-2"]);
  const validation = readVerification(records, ids, "#390", ids);
  assert.equal(validation.length, 2);
  for (const sample of verificationSamples) {
    const item = criteria.find(candidate => candidate.id === sample.criterion);
    assert.ok(item);
    assert.ok(Object.values(item).some(value => typeof value === "string"
      && value.includes(sample.procedure) && value.includes(sample.expected)));
    assert.deepEqual(validation.filter(record => record.criterion === sample.criterion), [sample]);
  }
}

test("AC-2 生产读取保留两项验收及各自验证记录，错误拆行和交换证明能被识别", async () => {
  const lines = [
    "AC-1：打开列表并切换筛选条件，总数随筛选结果更新，保留计数截图作为证明。",
    "AC-2：打开缺少证明的工单并点击入口，显示待验收提示，保留交互录像作为证明。",
  ];
  const request = lines.join("\n");
  const split = request.replace("，总数", "，\n总数");
  const first = await planExample(request, deliveryScope, request);
  const revised = await planExample(request, deliveryScope, request, split);
  for (const { flow } of [first, revised]) assertVerificationOwnership(flow, structuredClone(verificationSamples));
  const broken = await planExample(request, deliveryScope, split);
  assert.throws(() => assertVerificationOwnership(broken.flow, structuredClone(verificationSamples)), assert.AssertionError);
  const swapped = verificationSamples.map(record => ({ ...record, expected: record.criterion === "AC-1"
    ? record.expected.replace("计数截图", "交互录像") : record.expected.replace("交互录像", "计数截图") }));
  assert.throws(() => assertVerificationOwnership(first.flow, swapped), assert.AssertionError);
});

const discussionPhases = [
  { route: "full", step: "requirements", formalDelivery: false, artifacts: ["requirements"] },
  { route: "full", step: "technology", formalDelivery: false, artifacts: ["technology"] },
  { route: "standard-compare", step: "requirements-technology", formalDelivery: false, artifacts: ["requirements", "technology"] },
  { route: "standard-clarify", step: "technology-documents", formalDelivery: false, artifacts: ["technology", "prd", "development-plan"] },
  { route: "simple", step: "integrated-documents", formalDelivery: true, artifacts: ["requirements", "technology", "prd", "development-plan"] },
  { route: "simple", step: "integrated-drafts", formalDelivery: false, artifacts: ["requirements", "technology", "prd", "development-plan", "ticket-drafts"] },
] as const;

function promptForStep(flow: Flow, route: PlanningRoute, step: PlanningStep, formalDelivery = false) {
  const steps = planningPath(route, formalDelivery);
  const ordinal = steps.indexOf(step);
  assert.ok(ordinal >= 0, `${route}/${step}`);
  const phase = phaseAt(ordinal, { steps });
  assert.ok(phase);
  // 这些受检阶段之前的步骤与样本完整路径的前序步骤一致。
  const inputs = { ...flow, outputs: flow.outputs.slice(0, ordinal) };
  const targets = nextTargets(inputs, phase);
  return { phase, inputs, targets, prompt: makePhasePrompt(inputs, phase, targets) };
}

const discussionHeading = "重大选择讨论规则。";

function assertDiscussionRules(prompt: string) {
  const [instruction] = prompt.split("\n\n", 1);
  assert.ok(instruction);
  const sections = instruction.split(discussionHeading);
  assert.equal(sections.length, 2, "首段阶段指令应恰好附加一次讨论规则");
  const rules = sections[1];
  assert.ok(rules);
  assert.match(rules, /对照原始需求和有效答复/);
  assert.match(rules, /区分负责人明确决定、代码现状、历史提案和助手推荐/);
  assert.match(rules, /会实质影响范围、验收、交付或长期架构的选择尚未确定时，在写定方案前主动使用 request_user_input 征求负责人意见/);
  assert.match(rules, /候选方案、推荐依据、各方案的代价，以及对权限、迁移和维护的相关影响/);
  assert.match(rules, /已有实现、历史提案、助手推荐、沉默和超时均不能作为确认依据/);
  assert.match(rules, /未获明确答复时将该选择保留为待决事项/);
  return rules;
}

const draftAcceptance = "AC-1：打开入口，显示对应内容。";

test("[AC-1] [Issue #487] 六个阶段各附加一次讨论规则并传递需求、历史工单与有效答复", async () => {
  const request = "让各团队能检索内部知识。";
  const { flow } = await planExample(request, "各团队能检索内部知识。", draftAcceptance);
  assert.ok(flow.project);
  const proposal = {
    number: 42, title: "试点存储提案", body: "建议采用单仓存储。",
    url: "https://github.com/example/planning/issues/42", truncated: false,
  };
  const project = {
    ...flow.project,
    github: { status: "read" as const, repo: "example/planning" },
    issueCandidates: [{ ...proposal, revision: issueRevision(proposal) }],
  };
  const conversation = { ...flow, project, clarifications: [confirmedAnswer] };
  const checkContext = (prompt: string) => {
    const context = prompt.split("\n\n").slice(1);
    assert.ok(context.includes(`原始需求：${JSON.stringify({ ...flow.source, text: request })}`));
    assert.ok(context.includes(`已答澄清：${JSON.stringify([confirmedAnswer])}`));
    assert.ok(context.includes(`本次读取的项目资料：${JSON.stringify(project)}`));
  };
  for (const { route, step, formalDelivery } of discussionPhases) {
    const { prompt } = promptForStep(conversation, route, step, formalDelivery);
    assertDiscussionRules(prompt);
    checkContext(prompt);
  }

  const { phase, inputs, targets } = promptForStep(conversation, "full", "technology");
  const previousPrompt = makePhasePrompt(inputs, {
    ...phase,
    instruction: "比较满足需求的技术方案与约束。影响交付的重大选择使用 request_user_input 确认；保留必要的假设。",
  }, targets);
  checkContext(previousPrompt);
  assert.throws(() => assertDiscussionRules(previousPrompt), assert.AssertionError);
  // 只保留交付影响或删掉未决前提时，提问动作虽在，触发条件已变。
  for (const change of ["会实质影响交付的选择尚未确定时", "会实质影响范围、验收、交付或长期架构时"]) {
    const instruction = phase.instruction.replace("会实质影响范围、验收、交付或长期架构的选择尚未确定时", change);
    const changed = makePhasePrompt(inputs, { ...phase, instruction }, targets);
    checkContext(changed);
    assert.throws(() => assertDiscussionRules(changed), assert.AssertionError);
  }
});

const architectureAnswer = {
  cardId: "architecture", questionId: "storage", question: "长期采用哪种存储架构？", answer: "沿用单仓存储。",
};
const updatedArchitectureAnswer = { ...architectureAnswer, cardId: "architecture-update", answer: "改用独立存储服务。" };

for (const { name, request, answers } of [
  { name: "沿用原始需求中的明确架构", request: "增加消息归档，长期采用独立存储服务。", answers: [] },
  { name: "沿用已有的明确答复", request: "允许运营人员查阅归档消息。", answers: [architectureAnswer] },
  { name: "沿用同一问题上更新的明确答复", request: "允许团队查找归档的活动记录。", answers: [architectureAnswer, updatedArchitectureAnswer] },
]) {
  test(`[AC-2] [Issue #487] ${name}且无需重复提问`, async () => {
    const { flow } = await planExample(request, request, draftAcceptance);
    const { prompt } = promptForStep({ ...flow, clarifications: answers }, "simple", "integrated-documents", true);
    assert.match(assertDiscussionRules(prompt), /沿用同一问题上较新的明确决定，无需重复提问/);
    const context = prompt.split("\n\n").slice(1);
    assert.ok(context.includes(`原始需求：${JSON.stringify({ ...flow.source, text: request })}`));
    if (answers.length) assert.ok(context.includes(`已答澄清：${JSON.stringify(answers)}`));
  });
}

const artifactContracts = {
  requirements: { fields: ["目标与范围", "验收条件"], upstream: ["research"] },
  technology: { fields: ["推荐方案", "依据与取舍"], upstream: ["requirements"] },
  prd: { fields: ["PRD"], upstream: ["requirements"] },
  "development-plan": { fields: ["开发计划"], upstream: ["prd", "technology"] },
  "ticket-drafts": { fields: ["建议工单", "依赖与验证"], upstream: ["development-plan"] },
} as const;

test("[AC-2] [Issue #487] 常规实现直接处理且各阶段保留字段、产物顺序及上游引用", async () => {
  const request = "给列表增加空状态提示，沿用现有实现。";
  const { flow } = await planExample(request, request, draftAcceptance);
  const originalArtifacts = flow.outputs.flatMap(output => output.artifacts);
  for (const { route, step, formalDelivery, artifacts } of discussionPhases) {
    const { phase, targets, prompt } = promptForStep(flow, route, step, formalDelivery);
    assert.match(assertDiscussionRules(prompt), /常规实现直接处理/);
    assert.match(prompt, /给列表增加空状态提示，沿用现有实现。/);
    assert.deepEqual(phase.artifacts, artifacts, step);
    assert.deepEqual(phase.fields, artifacts.flatMap<string>(kind => artifactContracts[kind].fields), step);
    assert.deepEqual(targets.map(({ kind, upstream }) => ({ kind, upstream })), artifacts.map(kind => ({
      kind,
      upstream: artifactContracts[kind].upstream.map(source => {
        const artifact = originalArtifacts.find(item => item.kind === source);
        assert.ok(artifact, source);
        return { id: artifact.id, version: artifact.version };
      }),
    })), step);
  }
});

test("[AC-2] [Issue #487] 纯资料收集只生成调研目标且无负责人拍板要求", async () => {
  const { flow } = await planExample("增加消息归档。", "支持消息归档。", draftAcceptance);
  const research = { ...flow, prompt: "只调研消息归档的现状。", outputs: [] };
  const planning = selectPlanningRound(research, 1, undefined, () => true);
  assert.equal(planning.route, "research-only");
  assert.deepEqual(planning.steps, ["research"]);
  const { phase, targets, prompt } = promptForStep(research, planning.route, "research");
  assert.deepEqual(phase.fields, ["场景与已有依据", "待核实事项"]);
  assert.deepEqual(targets.map(({ kind, upstream }) => ({ kind, upstream })), [
    { kind: "research", upstream: [{ id: research.source.id, version: research.source.version }] },
  ]);
  const [instruction] = prompt.split("\n\n", 1);
  assert.ok(instruction);
  assert.ok(!instruction.includes(discussionHeading));
  assert.doesNotMatch(instruction, /request_user_input|征求负责人意见/);
  const routine = promptForStep(flow, "full", "requirements");
  assert.match(assertDiscussionRules(routine.prompt), /单纯收集资料无需负责人拍板/);
});
