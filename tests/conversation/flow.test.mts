import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import { createAppServerDecisions } from "../../src/execution/codex/app-server/decisions.mts";
import type { ConversationEvent, PhaseFailureReason } from "../../src/planning/conversation/events.mts";
import type { ArtifactVersion, TaskConclusionReference } from "../../src/planning/conversation/state.mts";
import {
  createConversationFlows, makePhasePrompt, maxArtifactTextLength, phases, readPhaseOutput, type StoredFlow,
} from "../../src/planning/conversation/flow.mts";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";

function captureConversation() {
  const saved = new Map<string, StoredFlow>();
  const events: ConversationEvent[] = [];
  const store: Checkpoint<StoredFlow, ConversationEvent> = {
    load: () => [...saved.values()].map(value => structuredClone(value)),
    save(id, value, event) {
      saved.set(id, structuredClone(value));
      if (event !== undefined) events.push(structuredClone(event));
      return true;
    },
  };
  return { store, saved, events };
}

function phaseJson(fields: readonly string[], text = "有效产物") {
  return JSON.stringify(Object.fromEntries(fields.map(field => [field, text])));
}

function settledAttempt(output: string | undefined, outcome: "completed" | "failed" = "completed") {
  return { finished: Promise.resolve(outcome), close() {}, answerQuestions: () => false, output: () => output };
}

function planningDecision(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({ intent: "implementation", risk: "low", permission: "unchanged", dependency: "clear",
    gap: "none", technology: "settled", basis: "request", issue: null, reason: "改动范围和验收已确认。", ...overrides });
}

function planningFixture(t: TestContext, decision: () => string,
  failCombined = () => false) {
  const calls: string[][] = [];
  const inbox = createCodexInbox(process.cwd(), {
    limit: 1, answerMaxLength: 100,
    startAttempt({ outputSchema, outputMaxBytes }) {
      const fields = (outputSchema as { required: string[] }).required;
      if (fields.length > 2) {
        const valid = phaseJson(fields, "字".repeat(maxArtifactTextLength));
        assert.ok(outputMaxBytes && outputMaxBytes >= Buffer.byteLength(valid));
      }
      calls.push([...fields]);
      const output = Object.fromEntries(fields.map(field => [field, field === "规划判断" ? decision()
        : field === "验收条件" ? "AC-1 · 显示确认后的结果。" : `有效产物 ${field}`]));
      if (failCombined() && fields.includes("PRD")) delete output["开发计划"];
      return settledAttempt(JSON.stringify(output));
    },
  });
  t.after(() => inbox.close());
  return { calls, runPhase: inbox.runPhase };
}

test("任务证据引用校验与传递影响草案", async t => {
  const { inspectTaskEvidence } = await import("../../src/planning/conversation/flow.mts");
  const { evaluateResearchReport, researchReport } = await import("../../src/planning/conversation/research-evaluation.mts");
  const { createHash } = await import("node:crypto");
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const scope = [{ task: "A", dependsOn: [] }, { task: "B", dependsOn: [] }, { task: "C", dependsOn: ["B"] }];
  const variants = ["supported", "refuted", "conflicting", "insufficient", "empty", "missing", "failed", "invalid", "missing-sources"] as const;
  for (const variant of variants) await t.test(`[AC-1] [Issue #513] 真实结论评价 ${variant} 只影响直接及传递依赖任务`, async () => {
    const manager = createConversationFlows(async (_flow, phase) => phase.fields.map(() => "固定报告结论。"), 1);
    const flow = manager.begin("开发已有功能并核对来源。", "owner");
    assert.ok(flow);
    await manager.settled();
    const artifact = flow.outputs.flatMap(output => output.artifacts).find(item => item.kind === "research");
    assert.ok(artifact);
    const revision = "a".repeat(40);
    const texts = { "docs/one.md": "固定来源之一。", "docs/two.md": "固定来源之二。" };
    flow.project = { plan: { status: "unconfigured" }, github: { status: "read", repo: "owner/project" },
      repository: { revision, commits: [] }, planningSources: { omitted: 0, files: Object.entries(texts).map(([path, text]) =>
        ({ path, status: "read" as const, bytes: Buffer.byteLength(text), sha256: sha256(text) })) } };
    artifact.repositorySource = { repo: "owner/project", revision };
    if (variant !== "missing") artifact.researchEvaluation = await evaluateResearchReport(flow, artifact, {
      async readSources() { return variant === "missing-sources" ? { "docs/two.md": texts["docs/two.md"] } : texts; },
      async evaluate(input) {
        const run = { kind: "controlled" as const, model: null, budget: null,
          elapsedMs: null, timeoutMs: null, usage: null, cost: null };
        if (variant === "failed") return { receipt: {}, run, failed: true };
        if (variant === "invalid") return { receipt: {}, run };
        const section = input.report.sections[0];
        assert.ok(section);
        const judgment = variant === "missing-sources" ? "insufficient" : variant;
        const sources = judgment === "conflicting" ? input.sources : input.sources.slice(0, 1);
        const conclusions = [{ id: `${input.report.id}@${input.report.version}:c1`, questionId: input.question.id,
          locator: { section: 0, start: 0, end: section.text.length, quote: section.text },
          nature: "inference", judgment, reason: "受控逐项评价。", followUp: "核对适用范围并补充独立材料。", checks: null,
          evidence: sources.map((source, index) => ({ sourceId: source.id, revision: source.revision, sha256: source.sha256,
            status: source.status, quote: source.text ?? null,
            relation: source.status !== "read" ? "context" : judgment === "refuted" || judgment === "conflicting" && index === 1
              ? "refutes" : "supports" })) }];
        const other = input.sources[1];
        if (variant === "missing-sources" && other && input.report.sections[1]) {
          const quote = input.report.sections[1].text;
          conclusions.push({ id: `${input.report.id}@${input.report.version}:c2`, questionId: input.question.id,
            locator: { section: 1, start: 0, end: quote.length, quote }, nature: "fact", judgment: "supported",
            reason: "第二条资料完整。", followUp: "保留原有来源。", checks: null,
            evidence: [{ sourceId: other.id, revision: other.revision, sha256: other.sha256,
              status: other.status, quote: other.text ?? null, relation: "supports" }] });
        }
        return { run, receipt: { report: { id: input.report.id, version: input.report.version, sha256: input.report.sha256 },
          questionId: input.question.id, questionType: "answer", conclusions } };
      },
    });
    if (variant !== "missing") assert.equal(artifact.researchEvaluation?.state,
      variant === "failed" || variant === "invalid" || variant === "missing-sources" ? variant : "evaluated");
    const report = researchReport(artifact);
    const reference: TaskConclusionReference = { reportId: report.id, reportVersion: report.version,
      reportSha256: report.sha256, conclusionId: artifact.researchEvaluation?.conclusions[0]?.id ?? null };
    const other = artifact.researchEvaluation?.conclusions[1];
    if (variant === "missing-sources") assert.ok(other);
    const bindings = scope.map(task => ({ ...task, conclusions: task.task === "B" ? [reference]
      : task.task === "A" && other ? [{ ...reference, conclusionId: other.id }] : [] }));
    const before = structuredClone(flow);
    const result = inspectTaskEvidence(flow, scope, bindings);
    assert.deepEqual(result.bindings, bindings);
    assert.deepEqual(result.tasks.map(task => [task.task, task.dependsOn, task.status]), [
      ["A", [], "ready"], ["B", [], variant === "supported" ? "ready" : "waiting"],
      ["C", ["B"], variant === "supported" ? "ready" : "waiting"],
    ]);
    const direct = result.tasks.find(task => task.task === "B");
    const transitive = result.tasks.find(task => task.task === "C");
    assert.ok(direct && transitive);
    assert.equal(direct.conclusions[0]?.reportVersion, artifact.version);
    if (variant === "supported") {
      assert.equal(direct.conclusions[0]?.nature, "inference");
      assert.equal(direct.conclusions[0]?.judgment, "supported");
      assert.deepEqual(direct.waits, []);
      assert.deepEqual(transitive.waits, []);
    } else {
      assert.deepEqual(direct.waits[0]?.via, ["B"]);
      assert.deepEqual(transitive.waits[0]?.via, ["C", "B"]);
      assert.equal(transitive.waits[0]?.task, "B");
      assert.deepEqual(transitive.waits[0]?.reference, reference);
      assert.ok(transitive.waits[0]?.reason);
      assert.ok(transitive.waits[0]?.followUp);
    }
    assert.deepEqual(flow, before);
    assert.equal(Object.hasOwn(result, "authorization"), false);
    assert.equal(Object.hasOwn(result, "startPermit"), false);
    // 仅改变真实引用，问题报告保持原样；无引用的任务不受报告总状态影响。
    const detached = inspectTaskEvidence(flow, scope, bindings.map(task => ({ ...task, conclusions: [] })));
    assert.ok(detached.tasks.every(task => task.status === "ready"));
    assert.deepEqual(flow, before);
  });
  await t.test("[AC-1] [Issue #513] 拒绝漏项、未知引用、缺省依赖、循环和报告版本不符", async () => {
    const manager = createConversationFlows(async (_flow, phase) => phase.fields.map(() => "待核对报告。"), 1);
    const flow = manager.begin("核对引用及任务范围。", "owner");
    assert.ok(flow);
    await manager.settled();
    const artifact = flow.outputs.flatMap(output => output.artifacts).find(item => item.kind === "research");
    assert.ok(artifact);
    const report = researchReport(artifact);
    const reference = { reportId: report.id, reportVersion: report.version, reportSha256: report.sha256, conclusionId: null };
    const bindings = scope.map(task => ({ ...task, conclusions: task.task === "B" ? [reference] : [] }));
    const invalid: unknown[] = [
      bindings.slice(0, 2), [...bindings, bindings[0]],
      bindings.map(task => task.task === "A" ? { ...task, task: "unknown" } : task),
      bindings.map(task => task.task === "A" ? { task: task.task, conclusions: [] } : task),
      bindings.map(task => task.task === "C" ? { ...task, dependsOn: [] } : task),
      bindings.map(task => task.task === "B" ? { ...task, conclusions: [{ ...reference, reportId: "unknown" }] } : task),
      bindings.map(task => task.task === "B" ? { ...task, conclusions: [{ ...reference, conclusionId: "unknown" }] } : task),
      bindings.map(task => task.task === "B" ? { ...task, conclusions: [{ ...reference, reportVersion: 2 }] } : task),
      bindings.map(task => task.task === "B" ? { ...task, conclusions: [{ ...reference, reportSha256: "0".repeat(64) }] } : task),
      bindings.map(task => task.task === "B" ? { ...task, conclusions: [reference, reference] } : task),
    ];
    const before = structuredClone(flow);
    for (const input of invalid) assert.throws(() => inspectTaskEvidence(flow, scope, input), /任务证据绑定无效/);
    const cyclic = [{ task: "B", dependsOn: ["C"] }, { task: "C", dependsOn: ["B"] }];
    assert.throws(() => inspectTaskEvidence(flow, cyclic, cyclic.map(task => ({ ...task, conclusions: [] }))), /循环/);
    const unknownDependency = [{ task: "B", dependsOn: ["unknown"] }];
    assert.throws(() => inspectTaskEvidence(flow, unknownDependency,
      unknownDependency.map(task => ({ ...task, conclusions: [] }))), /依赖不可核对/);
    assert.deepEqual(flow, before);
  });
});

test("开发说明中的名称与多项示例不改变开发意图", async t => {
  const prompts = [
    "请开发一个按钮，按钮文案为只讨论需求。",
    "只讨论需求按钮不显示，请修复这个按钮。",
    "只讨论需求是按钮文案，请新增这个按钮。",
    "本轮只讨论需求。\n现在开始开发登录功能。",
    "本轮只讨论需求。现在开始开发：登录功能。",
    "本轮只讨论需求。请实现登录功能，验证是否成功。",
    "本轮只讨论需求。现在开始开发尚未付款订单查询。",
    "本轮只讨论需求。请修复订单状态尚未更新的问题。",
    "请开发入口。验收示例：\n- 快速规划\n- 本轮只讨论需求，不要开工。",
    "本轮只讨论需求。示例：\n- 取消\n现在开始开发登录功能。",
    "「只讨论需求，不要开工」是按钮文案，请新增这个按钮。",

    "开发需求评审入口。验收示例：只讨论需求，不要开工。",
    "请开发一个按钮，标签为「先聊一下需求，不急着开工」。",
    "请开发一张新工单。验收覆盖仅调研等检查不重复询问。",
    "请开发一张新工单。验收覆盖仅做资料核对等检查不重复询问。",
    "请开发一个按钮，按钮名是只调研。",
    "请开发一个按钮，按钮名称是只调研。",
    "请开发一个按钮，按钮名称设为只调研。",
    "请开发一个叫作只调研的按钮。",
    "请开发一个按钮，按钮标题：只调研。",
    "请开发一个按钮，按钮文字为只调研。",
    "请开发一个按钮，显示文本改成只调研。",
    "请开发模式切换。只调研按钮不显示在首页。",
    "请开发模式切换。只调研按钮不再显示在首页。",
    "请开发模式切换。验收时，选择只调研后应显示说明。",
    "请开发模式切换。验收时，用户选择只调研，系统应仅生成调研报告。",
    "请开发模式切换。用户点击只调研，界面不应出现派发按钮。",
    "请开发模式切换。验收时，用户输入只调研，系统应显示说明。",
    "请开发模式切换。示例：用户提交需求，系统提示请只调研。",
    "请开发模式切换。场景：只调研，不建单。",
    "请开发模式切换。验收示例：1. 快速规划；2. 只调研。",
    "请开发模式切换。验收示例：快速规划；只调研。",
    "请开发模式切换。示例: 快速规划; 深度规划; 只调研。",
    "请开发模式切换。示例：1) 快速规划; 2) 深度规划; 3) 只调研。",
    "请开发模式切换。验收场景覆盖针对登录的只调研选项。",
    "请新增入口，点击只调研时应显示说明。",
    "请新增按钮，按钮标签: 只调研。",
    "开发模式切换，验收示例：快速规划，只调研。",
    "请实现模式切换。示例: 快速规划, 深度规划, 只调研。",
    "请新增切换入口，将按钮文案改成只调研。",
    "请开发一个按钮，按钮名字是只调研。",
    "请开发一个按钮，文案是只调研。",
    "开发模式切换，验收示例：\n- 快速规划\n- 只调研\n- 深度规划",
    "开发模式切换，验收场景：\n1. 快速规划\n2. 只调研\n3. 深度规划",
  ];
  const scenarios = [
    { name: "完整规划", decision: "", steps: ["research", "requirements", "technology", "documents", "drafts"] },
    { name: "精简规划", decision: planningDecision(), steps: ["research", "integrated-documents"] },
  ];
  for (const prompt of prompts) {
    for (const scenario of scenarios) {
      await t.test(`[AC-1] [Issue #498] ${scenario.name}：${prompt}`, async child => {
        const { calls, runPhase } = planningFixture(child, () => scenario.decision);
        const { store, saved, events } = captureConversation();
        let offers = 0;
        const offer = Object.assign((flow: StoredFlow["flow"]) => {
          offers += 1;
          assert.ok(saved.get(flow.id)?.flow.outputs.some(output =>
            output.artifacts.some(artifact => artifact.kind === "development-plan")));
          return true;
        }, { handlesTickets: () => true });
        const manager = createConversationFlows(runPhase, 1, undefined, undefined, store, offer);
        const flow = manager.begin(prompt, "owner");
        assert.ok(flow);
        await manager.settled();
        assert.equal(flow.status, "ready");
        assert.deepEqual(flow.planning?.steps, scenario.steps);
        assert.equal(calls.length, scenario.steps.length);
        assert.equal(calls.filter(fields => fields.includes("规划判断")).length, 1);
        assert.equal(offers, 1);
        const artifacts = flow.outputs.flatMap(output => output.artifacts);
        const ref = (kind: string) => ({ id: `${flow.id}/${kind}`, version: 1 });
        const expected = [
          { kind: "research", upstream: ["request"] },
          { kind: "requirements", upstream: ["research"] },
          { kind: "technology", upstream: ["requirements"] },
          { kind: "prd", upstream: ["requirements"] },
          { kind: "development-plan", upstream: ["prd", "technology"] },
          ...(scenario.name === "完整规划" ? [{ kind: "ticket-drafts", upstream: ["development-plan"] }] : []),
        ];
        const references = artifacts.map(({ kind, id, version, upstream }) => ({ kind, id, version, upstream }));
        assert.deepEqual(references, expected.map(({ kind, upstream }) => ({
          kind, ...ref(kind), upstream: upstream.map(ref),
        })));
        assert.deepEqual(saved.get(flow.id)?.flow.outputs, flow.outputs);
        assert.deepEqual(events.filter(event => event.kind === "phase.started").map(event => event.subject),
          flow.outputs.map(output => output.title));
        child.diagnostic(JSON.stringify({ prompt, scenario: scenario.name, planning: flow.planning,
          phases: flow.outputs.map(output => output.title), references, calls: calls.length, offers }));
      });
    }
  }
  for (const prompt of [
    "本轮只调研，不开发。示例：\n- 快速规划\n- 深度规划\n本次请深度规划这个需求。",
    "本轮只讨论需求。请改为完整规划，输出 PRD。",
    "本轮只讨论需求。现在请深度规划如何改进设备调度。",

    "请深度规划如何改进设备调度。",
    "本轮只调研，不开发。现在请深度规划如何改进设备调度。",
    "本轮只调研，不开发。现在请切换到深度规划。",
    "本轮只调研，不开发。请将本轮切换到深度规划。",
    "本轮只调研，不开发。请把本轮改为完整规划。",
    "本轮只调研，不开发。接下来请深度规划这个需求。",
    "本轮只调研，不开发。接下来请切换到深度规划。",
    "本轮只调研，不开发。改为完整规划。",
  ]) {
    await t.test(`[AC-1] [Issue #498] 独立深度规划指令生效：${prompt}`, async child => {
      const { calls, runPhase } = planningFixture(child, () => planningDecision());
      const manager = createConversationFlows(runPhase, 1);
      const flow = manager.begin(prompt);
      assert.ok(flow);
      await manager.settled();
      assert.equal(flow.status, "ready");
      assert.equal(flow.planning?.route, "full");
      assert.equal(calls.length, 5);
      assert.ok(flow.outputs.flatMap(output => output.artifacts).some(artifact => artifact.kind === "development-plan"));
    });
  }
});

test("纯调研请求在完成、重开与重试后均无交付副作用", async t => {
  const prompts = [
    // #657：需求讨论是只读工作，不是开发委托。
    "本轮只讨论需求，不要开工。",
    "先聊一下需求，不急着开工。",
    "可以，先聊一下需求，没有急着说开工。",
    "关于登录功能，本轮只讨论需求，不要开工。",
    "先聊一下需求，\n不急着开工。",
    "先聊一下需求，看看有哪些方案，暂时不要开发。",
    "本轮只讨论需求，不要开工。现在开发会有哪些问题？",
    "本轮只讨论需求。现在开发的话，有哪些风险？",
    "本轮只讨论需求。现在开发环境还没准备好。",
    "本轮只讨论需求。现在开发为时过早。",
    "本轮只讨论需求。现在开始开发为时过早。",
    "本轮只讨论需求。现在开始开发订单查询为时过早。",
    "本轮只讨论需求。现在开始完整规划为时过早。",
    "本轮只讨论需求。验收示例：\n- 现在开始开发登录功能。",
    "本轮只讨论需求。现在开始完整规划，需要多久？",
    "请开发入口，但是本轮只讨论需求。",
    "本轮只讨论需求，不要开工。现在开发，需要多久？",
    "请开发入口。验收示例：快速规划；深度规划；本轮只讨论需求，不要开工。",

    "暂时不要开发，先讨论方案。",
    "请开发入口。验收示例：\n- 快速规划\n- 深度规划\n本轮只讨论需求，不要开工。",

    "只调研，不开发",
    "核对当前功能现状。本轮只要调研，不开发。",
    "本轮只调研，不开发。示例：\n- 快速规划\n- 深度规划",
    "本轮只调研，不开发。示例：\n- 快速规划\n- 只调研\n- 深度规划",
    "本轮只调研，不开发。示例：\n1. 快速规划\n\n2. 深度规划",
    "本轮只调研，不开发。验收示例：\n- 快速规划。\n- 深度规划。",
    "本轮只调研，不开发。请比较快速规划与深度规划的区别。",
    "本轮只调研，不开发。示例：快速规划，深度规划。",
    "本轮只调研，不开发。示例: 只调研, 快速规划, 深度规划。",
    "开发按钮的验收示例：快速规划，深度规划，本轮请只调研，不开发。",
    "开发按钮的验收示例：快速规划，深度规划，现在只调研，不开发。",
    "开发按钮的验收示例：快速规划，深度规划，请只调研，不要开发。",
    "输入：项目计划，先只调研，不要开发。",
    "本轮只调研，不开发。深度规划有哪些风险？",
    "本轮只调研，不开发。深度规划如何工作？",
    "本轮只调研，不开发。现在深度规划如何工作？",
    "只调研按钮不工作的原因，不开发。",
    "只调研按钮不显示在首页的原因，不开发。",
    "只调研按钮不再显示在首页的问题，不开发。",
    "本轮针对登录场景只调研，不开发。",
    "本轮只调研，不开发。请查明系统为什么不只调研，还会自动建单。",
    "本轮只调研，不开发。请分析流程为何不只调研，还会派发。",
    "本轮只调研，不开发。请查明系统为何自动切换到深度规划。",
    "本轮只调研，不开发。示例：用户提交需求，系统提示请深度规划。",
    "本轮只调研，不开发。请分析用户为什么改为完整规划。",
    "本轮只调研，不开发。为什么系统会自动开始深度规划？",
    "开发模式切换。验收时，用户选择深度规划。本轮请只调研。",
    "请开发入口。验收示例：1. 快速规划；2. 深度规划；本次只调研，不开发。",
    "请开发入口。验收示例：快速规划；深度规划；本轮只调研，不开发。",
    "请开发入口。验收示例：快速规划；深度规划；本轮针对登录场景只调研，不开发。",
    "针对验收场景只调研，不建单。",
    "只调研功能无法使用的原因，不建单。",
    "本轮只调研，不开发。深度规划可能造成什么问题？",
    "本轮只调研，不开发。完整规划有什么限制？",
    "请只调研深度规划的使用场景，不要开发。",
    "本轮只调研，不开发。深度规划和快速规划有什么不同？",
    "只调研与派单有关的问题，不要开发。",
    "只调研和登录相关的问题，不开发。",
    "本次任务：只调研与选单有关的问题，不开发。",
    "只调研，不开发。请总结深度规划的优势。",
    "本次调研任务：只调研，不要开发。",
    "本次研究说明：只调研，不要建单。",
  ];
  const decisions = [
    { name: "无判断", text: "" },
    { name: "冲突的开发判断", text: planningDecision() },
    { name: "调研判断", text: planningDecision({ intent: "research-only" }) },
  ];
  for (const prompt of prompts) {
    for (const decision of decisions) {
      await t.test(`[AC-2] [Issue #498] ${decision.name}：${prompt}`, async child => {
        const { calls, runPhase } = planningFixture(child, () => decision.text);
        const { store, saved, events } = captureConversation();
        const counters = { capability: 0, formalSelection: 0, proposal: 0, create: 0, claim: 0, dispatch: 0 };
        const deliveryRecords = new Map<string, { flowId: string; stage: string }>();
        // 隔离替身让误入交付入口立即产生可观察记录，避免用无副作用的回调掩盖回归。
        const offer = Object.assign((flow: StoredFlow["flow"]) => {
          for (const stage of ["formalSelection", "proposal", "create", "claim", "dispatch"] as const) {
            counters[stage] += 1;
            deliveryRecords.set(`${flow.id}/${stage}`, { flowId: flow.id, stage });
          }
          return true;
        }, { handlesTickets: () => { counters.capability += 1; return true; } });
        const open = () => createConversationFlows(runPhase, 1, undefined, undefined, store, offer);
        const first = open();
        const flow = first.begin(prompt, "owner");
        assert.ok(flow);
        await first.settled();
        const snapshots: unknown[] = [];
        const verify = (manager: ReturnType<typeof open>, moment: string) => {
          const current = manager.list().find(item => item.id === flow.id);
          assert.ok(current);
          assert.equal(current.status, "ready");
          assert.equal(current.planning?.route, "research-only");
          assert.deepEqual(current.planning?.steps, ["research"]);
          assert.equal(current.planning?.completed, 1);
          assert.deepEqual(current.outputs.map(output => output.title), ["调研"]);
          const references = current.outputs.flatMap(output => output.artifacts)
            .map(({ kind, id, version, upstream }) => ({ kind, id, version, upstream }));
          assert.deepEqual(references, [{ kind: "research", id: `${flow.id}/research`, version: 1,
            upstream: [{ id: flow.source.id, version: 1 }] }]);
          assert.equal(calls.length, 1);
          assert.equal(calls.filter(fields => fields.includes("规划判断")).length, 1);
          assert.deepEqual(counters, { capability: 0, formalSelection: 0, proposal: 0, create: 0, claim: 0, dispatch: 0 });
          assert.equal(deliveryRecords.size, 0);
          assert.equal(saved.size, 1);
          assert.deepEqual(saved.get(flow.id)?.flow, current);
          assert.equal(events.filter(event => event.kind === "phase.started").length, 1);
          assert.equal(events.filter(event => event.kind === "phase.completed").length, 1);
          snapshots.push({ moment, planning: structuredClone(current.planning), references,
            counters: { ...counters }, deliveryRecords: [...deliveryRecords.values()], calls: calls.length });
          return current;
        };
        verify(first, "首次完成");
        const persisted = structuredClone(saved.get(flow.id));
        const reopened = open();
        reopened.reopenReady();
        const restored = verify(reopened, "重开");
        assert.equal(reopened.retryIssueSelection(restored), false);
        verify(reopened, "重试选单");
        assert.deepEqual(saved.get(flow.id), persisted);
        child.diagnostic(JSON.stringify({ prompt, decision: decision.name, snapshots }));
      });
    }
  }
});

test("[AC-3] [Issue #498] 调研落库后恢复沿用原判断，重新规划更新版本及上游引用", async t => {
  let decision = planningDecision();
  let pause = true;
  const { calls, runPhase } = planningFixture(t, () => decision);
  const { store, saved } = captureConversation();
  let offers = 0;
  const offer = Object.assign(() => { offers += 1; return true; }, { handlesTickets: () => true });
  const open = () => createConversationFlows((flow, phase, targets, planText) => {
    if (pause && phase.title !== "调研") return Promise.resolve("interrupted");
    return runPhase(flow, phase, targets, planText);
  }, 1, undefined, async () => ({
    evidence: { plan: { status: "unconfigured" }, github: { status: "unconfigured" } },
  }), store, offer);
  const first = open();
  const flow = first.begin("修改已有状态提示", "owner");
  assert.ok(flow);
  await first.settled();
  assert.equal(flow.status, "interrupted");
  assert.deepEqual(flow.outputs.flatMap(output => output.artifacts).map(artifact => artifact.kind), ["research"]);
  const planning = structuredClone(flow.planning);
  assert.deepEqual(planning?.steps, ["research", "integrated-documents"]);
  assert.equal(planning?.completed, 1);
  assert.equal(offers, 0);
  assert.deepEqual(saved.get(flow.id)?.flow.outputs, flow.outputs);
  decision = planningDecision({ risk: "high" });
  pause = false;
  const reopened = open();
  const restored = reopened.list()[0];
  assert.ok(restored);
  assert.deepEqual(restored.planning, planning);
  assert.equal(reopened.resume(restored, "owner"), 200);
  await reopened.settled();
  assert.equal(restored.status, "ready");
  assert.deepEqual(restored.planning, { ...planning, completed: 2 });
  assert.equal(calls.length, 2);
  assert.equal(calls.filter(fields => fields.includes("规划判断")).length, 1);
  assert.equal(offers, 1);
  const original = structuredClone(restored.outputs.flatMap(output => output.artifacts));
  assert.equal(reopened.replan(restored, { batchId: "review", findings: "补充文案验收步骤" }, "owner"), 200);
  await reopened.settled();
  assert.equal(restored.status, "ready");
  assert.equal(restored.planning?.route, "full");
  assert.equal(restored.planning?.researchVersion, 2);
  assert.deepEqual(restored.planningHistory, [{ ...planning, completed: 2 }]);
  assert.deepEqual(restored.planHistory, original);
  const artifacts = restored.outputs.flatMap(output => output.artifacts);
  const expected = [
    { kind: "research", parents: ["request"] },
    { kind: "requirements", parents: ["research"] },
    { kind: "technology", parents: ["requirements"] },
    { kind: "prd", parents: ["requirements"] },
    { kind: "development-plan", parents: ["prd", "technology"] },
    { kind: "ticket-drafts", parents: ["development-plan"] },
  ];
  assert.deepEqual(artifacts.map(artifact => artifact.kind), expected.map(item => item.kind));
  for (const [index, artifact] of artifacts.entries()) {
    const previous = original.find(item => item.kind === artifact.kind);
    assert.equal(artifact.id, `${flow.id}/${artifact.kind}`);
    assert.equal(artifact.version, previous ? 2 : 1);
    assert.deepEqual(artifact.replaces, previous ? { id: previous.id, version: 1 } : undefined);
    assert.deepEqual(artifact.upstream, expected[index]?.parents.map(kind => ({
      id: `${flow.id}/${kind}`, version: kind === "request" ? 1 : 2,
    })));
  }
  assert.equal(calls.length, 7);
  assert.equal(calls.filter(fields => fields.includes("规划判断")).length, 2);
  assert.equal(offers, 2);
  assert.deepEqual(saved.get(flow.id)?.flow, restored);
  t.diagnostic(JSON.stringify({ flowId: flow.id, resumedPlanning: { ...planning, completed: 2 },
    planning: restored.planning, original, artifacts, calls: calls.length, offers }));
});

test("[AC-3] [Issue #498] 纯调研重开后不允许开发重规划，新请求独立判断", async t => {
  let decision = planningDecision();
  const { calls, runPhase } = planningFixture(t, () => decision);
  const { store, saved } = captureConversation();
  const delivered: string[] = [];
  const offer = Object.assign((flow: StoredFlow["flow"]) => {
    delivered.push(flow.id);
    return true;
  }, { handlesTickets: () => true });
  const open = () => createConversationFlows(runPhase, 1, undefined, async () => ({
    evidence: { plan: { status: "unconfigured" }, github: { status: "unconfigured" } },
  }), store, offer);
  const first = open();
  const research = first.begin("本轮只调研，不开发。示例：\n- 快速规划\n- 深度规划", "owner");
  assert.ok(research);
  await first.settled();
  assert.equal(research.planning?.route, "research-only");
  const persisted = structuredClone(saved.get(research.id));
  decision = planningDecision({ risk: "high" });
  const reopened = open();
  const restored = reopened.list()[0];
  assert.ok(restored);
  reopened.reopenReady();
  assert.equal(reopened.retryIssueSelection(restored), false);
  for (const actor of ["owner", "other"]) {
    assert.equal(reopened.replan(restored, { batchId: "review", findings: "要求补充开发计划" }, actor), 409);
  }
  assert.deepEqual(saved.get(research.id), persisted);
  assert.equal(calls.length, 1);
  assert.deepEqual(delivered, []);
  const next = reopened.begin("请开发一张新工单。验收覆盖仅调研等检查不重复询问。", "owner");
  assert.ok(next);
  await reopened.settled();
  assert.notEqual(next.id, research.id);
  assert.equal(next.status, "ready");
  assert.equal(next.planning?.route, "full");
  assert.equal(next.planning?.researchVersion, 1);
  assert.equal(calls.length, 6);
  assert.equal(calls.filter(fields => fields.includes("规划判断")).length, 2);
  assert.deepEqual(delivered, [next.id]);
  const artifacts = next.outputs.flatMap(output => output.artifacts);
  assert.deepEqual(artifacts.map(artifact => artifact.kind),
    ["research", "requirements", "technology", "prd", "development-plan", "ticket-drafts"]);
  assert.ok(artifacts.every(artifact => artifact.id.startsWith(`${next.id}/`) && artifact.version === 1
    && artifact.upstream.every(parent => parent.id.startsWith(`${next.id}/`) && parent.version === 1)));
  assert.deepEqual(saved.get(research.id), persisted);
  assert.deepEqual(saved.get(next.id)?.flow, next);
  t.diagnostic(JSON.stringify({ restored: saved.get(research.id)?.flow, next: saved.get(next.id)?.flow,
    calls: calls.length, delivered }));
});

test("自适应规划使用首次调研结果", async t => {
  const full = ["research", "requirements", "technology", "documents", "drafts"];
  const development = [
    "请开发一张新工单。验收覆盖仅调研等检查不重复询问。",
    "请开发一张新工单。验收覆盖仅做资料核对等检查不重复询问。",
    "请新增一个名为只调研的按钮。",
    "修复输入框。示例：仅调研，不开发。",
    "开发模式切换，验收条件如下：\n- 只调研时不建单。",
    "实现提示：『仅调研』、\"只调研\"、‘只调研’。",
    "修改解析器。\n```text\n只调研\n```",
    "不只调研，还要开发计划。",
    "本轮只调研。现在不要只调研，还要开发计划。",
    "不要只调研，还要输出可执行方案。",
    "新增功能，验收场景：\n只调研，不建单。",
    "开发切换入口。验收示例：\n请只调研，不开发。",
    "开发一个配置页面。\n只调研按钮应展示在右上角。",
    "请开发一项功能，名称为只调研。",
    "新增一个按钮，按钮文案如下：\n只调研",
  ];
  const cases = [
    ...["请调研故障原因，不修复。", "调研可行性，不新增功能。", "调研失败原因，不要添加按钮。",
      "请调研故障原因，不要修复或新增功能。", "请调研故障原因，不要修复旧功能或新增功能。",
      "请调研故障原因，不要修改配置或进行修复。", "请调研故障原因，不要修改配置或自动提交。",
      "调研可行性，不开发、建单或派发。"].map(prompt => ({
      issue: 498, name: prompt, prompt, decision: planningDecision({ intent: "research-only" }), ac: 2,
      formal: true, steps: ["research"],
    })),
    ...["请实际开发。维护端补真实只调研对照、截图和耗时。",
      "请实际开发。维护端补真实「只调研」对照、截图和耗时。"].flatMap(prompt =>
      ["", planningDecision({ intent: "research-only" })].map(decision => ({
        issue: 529, name: `${prompt}（${decision ? "错误判断" : "无判断"}）`, prompt, decision, ac: 1, formal: false, steps: full,
      }))),
    ...["本次只调研，不开发。", "请实际开发。维护端补只调研对照。改为本轮只调研，不开发。",
      "请开发入口。只调研对照实验。", "请开发按钮。现在请只调研对照组。",
      "请开发。请先补只调研对照，不开发。", "维护端补真实只调研对照。"].map(prompt =>
      ({ issue: 529, name: prompt, prompt, decision: planningDecision(), ac: 2, formal: false, steps: ["research"] })),
    { issue: 498, name: "否定一个动作不抵消后续开发请求", prompt: "不要新增功能，修复已有按钮。",
      decision: planningDecision({ intent: "research-only" }), ac: 1, formal: false, steps: full },
    { issue: 498, name: "并列否定不跨分句", prompt: "不要修复旧功能，但请修改提示或新增按钮。",
      decision: planningDecision({ intent: "research-only" }), ac: 1, formal: false, steps: full },
    ...development.flatMap(prompt => ["", planningDecision({ intent: "research-only" })].map(decision => ({
      issue: 498, name: `${prompt}（${decision ? "错误判断" : "无判断"}）`, prompt, decision, ac: 1, formal: false, steps: full,
    }))),
    ...["只调研，不开发", "核对当前功能现状。本轮只要调研，不开发。", "分析开发流程，本轮只要调研。",
      "本次任务：只调研，不开发。", "请先只调研时区问题，不要建单。", "请只调研模式切换失败的原因，不开发。", "请帮忙只调研，不开发。",
      "请只调研按钮不工作的原因。", "对于验收方案，本轮只调研，不开发。",
      "这个验收方案本轮只调研，不开发。", "这个场景本次只调研，不开发。", "本次只调研，不要进行深度规划。",
      "这个功能先不要开发，请帮我只调研。", "核对现状，只调研，不要生成工单。", "这个问题只调研，不开发。"]
      .flatMap(prompt => ["", planningDecision(), planningDecision({ intent: "research-only" })].map(decision => ({
        issue: 498, name: `${prompt}（${decision.includes("research-only") ? "正常判断" : decision ? "冲突判断" : "无判断"}）`,
        prompt, decision, ac: 2, formal: true, steps: ["research"],
      }))),
    { name: "简单需求有正式承接时两次调用生成五份文档", ac: 1, decision: planningDecision(), formal: true,
      steps: ["research", "integrated-documents"] },
    { name: "没有正式承接时保留建议草稿", ac: 1, decision: planningDecision(), formal: false,
      steps: ["research", "integrated-drafts"] },
    { name: "常规需求先澄清再合并生成选型和开发文档", ac: 1,
      decision: planningDecision({ risk: "standard", gap: "clarify" }), formal: true,
      steps: ["research", "requirements", "technology-documents"] },
    { name: "常规需求把需求说明与技术比较合为一步", ac: 1,
      decision: planningDecision({ risk: "standard", technology: "compare" }), formal: true,
      steps: ["research", "requirements-technology", "documents"] },
    { name: "明确只调研时完成后和重开时都不触发交付", ac: 1,
      decision: planningDecision({ intent: "research-only" }), formal: true, steps: ["research"] },
    { name: "相同输入的高风险判断保留五段", ac: 2, decision: planningDecision({ risk: "high" }), formal: true, steps: full },
    { name: "权限变化保留五段", ac: 1, decision: planningDecision({ permission: "sensitive" }), formal: true, steps: full },
    { name: "重大歧义保留五段", ac: 1, decision: planningDecision({ gap: "material" }), formal: true, steps: full },
    { name: "明确要求深度规划保留五段", ac: 1, decision: planningDecision({ intent: "deep" }), formal: true, steps: full },
    { name: "模型没有给出有效判断时回退五段", ac: 2, decision: "", formal: true, steps: full },
    { name: "句尾提出只调研优先于低风险判断", ac: 1, prompt: "核对现状。只调研，不开发。",
      decision: planningDecision(), formal: true, steps: ["research"] },
    { name: "否定开发不影响调研", ac: 1, prompt: "请只调研不要开发。",
      decision: planningDecision({ intent: "research-only" }), formal: true, steps: ["research"] },
    { name: "不建单不影响调研", ac: 1, prompt: "只调研 无需建单。", decision: "", formal: true, steps: ["research"] },
    { name: "按钮是调研对象", ac: 1, prompt: "请只调研按钮点击没有反馈的原因，不开发。",
      decision: planningDecision({ intent: "research-only" }), formal: true, steps: ["research"] },
    { name: "功能是调研对象", ac: 1, prompt: "这次只调研功能现状，不要建单。",
      decision: planningDecision({ intent: "research-only" }), formal: true, steps: ["research"] },
    { name: "功能名不决定本次规划", ac: 1, prompt: "请实现只调研模式，增加只调研按钮。",
      decision: planningDecision(), formal: true, steps: ["research", "integrated-documents"] },
    { name: "否定只调研时生成后续文档", ac: 1, prompt: "这次不只调研，还需要形成开发计划。",
      decision: planningDecision(), formal: true, steps: ["research", "integrated-documents"] },
    { name: "缺少判断时仍按明确的只调研要求处理", ac: 1, prompt: "本次请只调研，不开发。", decision: "", formal: true,
      steps: ["research"] },
    { name: "主动要求深度不受标点影响", ac: 2, prompt: "请深度规划这个按钮文案改动。", decision: planningDecision(),
      formal: true, steps: full },
    { name: "错误的只调研判断不能覆盖明确的开发要求", ac: 2, prompt: "请实现按钮文案修改并生成开发计划。",
      decision: planningDecision({ intent: "research-only" }), formal: true, steps: full },
    { name: "冻结工单证据缺失时回退五段", ac: 2, decision: planningDecision({ basis: "issue", issue: 473 }), formal: true, steps: full },
    { name: "低风险判断与需比较的技术决定冲突时回退五段", ac: 2,
      decision: planningDecision({ technology: "compare" }), formal: true, steps: full },
  ];
  for (const sample of cases) {
    await t.test(`[AC-${sample.ac}] [Issue #${"issue" in sample ? sample.issue : 473}] ${sample.name}`, async child => {
      const { calls, runPhase } = planningFixture(child, () => sample.decision);
      const { store, saved, events } = captureConversation();
      let offers = 0;
      let probes = 0;
      const offer = (flow: StoredFlow["flow"]) => {
        offers += 1;
        assert.ok(saved.get(flow.id)?.flow.outputs.some(output => output.artifacts.some(artifact => artifact.kind === "development-plan")));
        return true;
      };
      const manager = createConversationFlows(runPhase, 1, undefined, undefined, store,
        Object.assign(offer, { handlesTickets: () => { probes += 1; return sample.formal; } }));
      const flow = manager.begin(sample.prompt ?? "核对当前需求和验收范围", "owner");
      assert.ok(flow);
      await manager.settled();
      assert.equal(flow.status, "ready");
      assert.equal(calls.length, sample.steps.length);
      assert.equal(calls.filter(fields => fields.includes("规划判断")).length, 1);
      assert.deepEqual(flow.planning?.steps, sample.steps);
      assert.equal(flow.planning?.completed, sample.steps.length);
      assert.equal(flow.planning?.researchVersion, 1);
      assert.ok(flow.planning?.reason);
      assert.deepEqual(saved.get(flow.id)?.flow.planning, flow.planning);
      const firstResult = events.find(event => event.kind === "phase.completed");
      assert.ok(firstResult && "planning" in firstResult.details);
      const artifacts = flow.outputs.flatMap(output => output.artifacts);
      if ("issue" in sample) {
        const only = sample.ac === 2;
        assert.equal(flow.planning?.route, only ? "research-only" : "full");
        assert.deepEqual(artifacts.map(item => item.kind), only ? ["research"]
          : ["research", "requirements", "technology", "prd", "development-plan", "ticket-drafts"]);
      }
      if (sample.steps.length === 1) {
        assert.deepEqual(artifacts.map(artifact => artifact.kind), ["research"]);
        assert.equal(probes, 0);
        const reopened = createConversationFlows(runPhase, 1, undefined, undefined, store, offer);
        reopened.reopenReady();
        const restored = reopened.list()[0];
        assert.ok(restored);
        assert.equal(reopened.retryIssueSelection(restored), false);
        assert.deepEqual(restored.planning, flow.planning);
        assert.equal(calls.length, 1);
        assert.equal(offers, 0);
        return;
      }
      assert.equal(offers, 1);
      const req = artifacts.find(artifact => artifact.kind === "requirements");
      const tech = artifacts.find(artifact => artifact.kind === "technology");
      const prd = artifacts.find(artifact => artifact.kind === "prd");
      const plan = artifacts.find(artifact => artifact.kind === "development-plan");
      assert.ok(req && tech && prd && plan);
      assert.equal(req.sections[1]?.text, "AC-1 · 显示确认后的结果。");
      assert.deepEqual(tech.upstream, [{ id: req.id, version: req.version }]);
      assert.deepEqual(prd.upstream, [{ id: req.id, version: req.version }]);
      assert.deepEqual(plan.upstream, [{ id: prd.id, version: prd.version }, { id: tech.id, version: tech.version }]);
      assert.equal(artifacts.some(artifact => artifact.kind === "ticket-drafts"), sample.steps.some(step => step.endsWith("drafts")));
    });
  }
});

test("[AC-3] [Issue #498] 重启沿用已保存轮次，重新规划重新判断但保留原请求", async t => {
  let decision = "";
  const { runPhase, calls } = planningFixture(t, () => decision);
  const { store } = captureConversation();
  const open = () => createConversationFlows(runPhase, 1, undefined, async () => ({
    evidence: { plan: { status: "unconfigured" }, github: { status: "unconfigured" } },
  }), store);
  const initial = open();
  const request = initial.begin("开发工单，验收包含仅调研。", "owner");
  assert.ok(request);
  await initial.settled();
  assert.equal(request.planning?.route, "full");
  decision = planningDecision({ intent: "research-only" });
  const restarted = open();
  const restored = restarted.list()[0];
  assert.ok(restored);
  assert.deepEqual(restored.planning, request.planning);
  assert.equal(calls.length, 5);
  assert.equal(restarted.replan(restored, { batchId: "review", findings: "补充示例" }, "owner"), 200);
  await restarted.settled();
  assert.equal(restored.status, "ready");
  assert.equal(restored.planning?.route, "full");
  assert.equal(restored.planning?.researchVersion, 2);
  assert.deepEqual(restored.planningHistory, [request.planning]);
  assert.equal(calls.length, 10);
});

test("[AC-2] [Issue #473] 合并阶段缺少字段时只保留调研及已选路径", async t => {
  const { runPhase, calls } = planningFixture(t, () => planningDecision(), () => true);
  const { store, saved, events } = captureConversation();
  const manager = createConversationFlows(runPhase, 1, undefined, undefined, store);
  const flow = manager.begin("修改已有状态提示");
  assert.ok(flow);
  await manager.settled();
  assert.equal(flow.status, "failed");
  assert.equal(calls.length, 2);
  assert.equal(saved.get(flow.id)?.flow.planning?.completed, 1);
  assert.deepEqual(flow.outputs.flatMap(output => output.artifacts.map(artifact => artifact.kind)), ["research"]);
  assert.equal(events.filter(event => event.kind === "phase.completed").length, 1);
});

test("[AC-2] [Issue #473] 首次调研落库后按原路径恢复，重新规划才更新判断", async t => {
  let decision = planningDecision();
  let interrupt = true;
  const { runPhase, calls } = planningFixture(t, () => decision);
  const { store } = captureConversation();
  const createManager = () => createConversationFlows((flow, phase, targets) => {
    if (interrupt && phase.title === "开发文档") return Promise.resolve("interrupted");
    return runPhase(flow, phase, targets);
  }, 1, undefined, async () => ({ evidence: { plan: { status: "unconfigured" }, github: { status: "unconfigured" } } }),
  store, Object.assign(() => true, { handlesTickets: () => true }));
  const first = createManager();
  const flow = first.begin("修改已有状态提示", "owner");
  assert.ok(flow);
  await first.settled();
  assert.equal(flow.status, "interrupted");
  const prior = structuredClone(flow.planning);
  assert.deepEqual(prior?.steps, ["research", "integrated-documents"]);
  assert.equal(prior?.completed, 1);

  decision = planningDecision({ risk: "high" });
  interrupt = false;
  const reopened = createManager();
  const restored = reopened.list()[0];
  assert.ok(restored);
  assert.equal(reopened.resume(restored, "owner"), 200);
  await reopened.settled();
  assert.equal(calls.length, 2);
  assert.equal(restored.status, "ready");
  assert.deepEqual(restored.planning, { ...prior, completed: 2 });
  assert.equal(reopened.replan(restored, { batchId: "blocked", findings: "重新核对权限影响" }, "owner"), 200);
  await reopened.settled();
  assert.equal(calls.length, 7);
  assert.equal(restored.status, "ready");
  assert.equal(restored.planning?.route, "full");
  assert.equal(restored.planning?.researchVersion, 2);
  assert.deepEqual(restored.planningHistory, [{ ...prior, completed: 2 }]);
  assert.ok(restored.planHistory?.some(artifact => artifact.kind === "development-plan" && artifact.version === 1));
});

test("AC-1 区分执行故障和产物校验失败，仅在阶段成功后保存产物并继续规划", async t => {
  const targetOrdinal = 1;
  const target = phases[targetOrdinal];
  assert.ok(target);
  const candidateText = "候选正文不可进入审计";
  const overflow = { bytes: Buffer.byteLength(candidateText.repeat(maxArtifactTextLength)) };
  const valid = { text: phaseJson([...target.fields].reverse(), "x".repeat(maxArtifactTextLength)) };
  const cases: {
    name: string;
    candidates: ({ text: string } | { bytes: number })[];
    failure?: "startup" | "execution";
    reason?: PhaseFailureReason;
  }[] = [
    { name: "启动异常", candidates: [], failure: "startup", reason: "execution-failed" },
    { name: "执行失败时丢弃已收到的有效候选消息", candidates: [{ text: phaseJson(target.fields, candidateText) }],
      failure: "execution", reason: "execution-failed" },
    { name: "正常完成但没有产物", candidates: [], reason: "missing-output" },
    { name: "非法 JSON", candidates: [{ text: candidateText }], reason: "invalid-json" },
    { name: "缺字段", candidates: [{ text: phaseJson(target.fields.slice(1), candidateText) }], reason: "missing-field" },
    { name: "错误结构", candidates: [{ text: JSON.stringify([candidateText]) }], reason: "invalid-structure" },
    { name: "字段类型错误", candidates: [{ text: phaseJson(target.fields).replaceAll('"有效产物"', "1") }], reason: "invalid-structure" },
    { name: "空白字段", candidates: [{ text: phaseJson(target.fields, " \t") }], reason: "invalid-structure" },
    { name: "字段超过长度上限", candidates: [{ text: phaseJson(target.fields, candidateText.padEnd(maxArtifactTextLength + 1, "x")) }],
      reason: "output-too-long" },
    { name: "执行层丢弃超长消息", candidates: [overflow], reason: "output-too-long" },
    { name: "正常消息后收到超长消息", candidates: [valid, overflow], reason: "output-too-long" },
    { name: "超长消息后收到恰好达到字段长度上限的正常消息", candidates: [overflow, valid] },
  ];

  for (const sample of cases) {
    await t.test(sample.name, async () => {
      const { store, saved, events } = captureConversation();
      let started = 0;
      const inbox = createCodexInbox(process.cwd(), {
        limit: 1, answerMaxLength: 100,
        startAttempt({ onOutputOverflow }) {
          const ordinal = started++;
          const phase = phases[ordinal];
          assert.ok(phase);
          const failure = ordinal === targetOrdinal ? sample.failure : undefined;
          if (failure === "startup") throw new Error(candidateText);
          const candidates = ordinal === targetOrdinal ? sample.candidates : [{ text: phaseJson(phase.fields) }];
          let output: string | undefined;
          for (const candidate of candidates) {
            output = "text" in candidate ? candidate.text : undefined;
            onOutputOverflow?.("bytes" in candidate ? candidate.bytes : undefined);
          }
          return settledAttempt(output, failure === "execution" ? "failed" : "completed");
        },
      });
      const manager = createConversationFlows(inbox.runPhase, 1, undefined, undefined, store);
      const flow = manager.begin("规划回归");
      assert.ok(flow);
      await manager.settled();
      await inbox.close();

      const expectedStatus = sample.reason ? "failed" : "ready";
      const completedPhases = sample.reason ? targetOrdinal : phases.length;
      assert.equal(started, sample.reason ? targetOrdinal + 1 : phases.length);
      assert.equal(flow.status, expectedStatus);
      assert.equal(flow.outputs.length, completedPhases);
      const persisted = saved.get(flow.id);
      assert.ok(persisted);
      assert.equal(persisted.flow.status, expectedStatus);
      assert.deepEqual(persisted.flow.outputs, flow.outputs);
      assert.equal(events.filter(event => event.kind === "phase.completed").length, completedPhases);
      const finished = events.filter(event => event.kind === "flow.finished");
      assert.equal(finished.length, 1);
      assert.equal(finished[0]?.flowId, flow.id);
      assert.deepEqual(finished[0]?.details, {
        status: expectedStatus,
        phase: sample.reason ? target.title : phases.at(-1)?.title,
        ...(sample.reason ? { reason: sample.reason } : {}),
      });
      assert.equal(JSON.stringify(events).includes(candidateText), false);
      assert.equal(JSON.stringify(persisted).includes(candidateText), false);
      if (!sample.reason) {
        const sections = flow.outputs[targetOrdinal]?.artifacts[0]?.sections;
        assert.deepEqual(sections?.map(section => section.title), target.fields);
        assert.deepEqual(sections?.map(section => section.text.length), target.fields.map(() => maxArtifactTextLength));
      }
    });
  }
});

test("AC-1 待答时暂停推进，取消后保留中断状态并可恢复", async () => {
  const { store, events } = captureConversation();
  const parking: boolean[] = [];
  const inbox = createCodexInbox(process.cwd(), {
    limit: 1, answerMaxLength: 100,
    onParkingChange: (_flowId, parked) => { parking.push(parked); },
    startAttempt({ workspace, onEvent, onOutputOverflow }) {
      let cancel!: () => void;
      const finished = new Promise<"needs-reconciliation">(resolve => {
        cancel = () => resolve("needs-reconciliation");
      });
      const decisions = createAppServerDecisions({
        workspace, mode: "questions", answerMaxLength: 100, send: () => true, publish: onEvent,
        connectionLost: () => assert.fail("规划提问夹具应保持连接"),
      });
      queueMicrotask(() => {
        onOutputOverflow?.(Buffer.byteLength("超长消息".repeat(maxArtifactTextLength)));
        const threadId = "planning-thread";
        const turnId = "planning-turn";
        decisions.handleRequest("pause-card", "item/tool/requestUserInput", {
          threadId, turnId, itemId: "scope-input",
          questions: [{
            id: "scope", header: "范围", question: "是否继续规划？", isOther: false, isSecret: false,
            options: [{ label: "继续", description: "进入下一阶段" }, { label: "暂停", description: "待补齐资料后再继续" }],
          }],
        }, threadId, turnId);
      });
      return {
        finished, close: cancel, output: () => undefined, answerQuestions: () => false,
        slot: { yield: () => true, resume: () => false, cancelResume() {} },
      };
    },
  });
  const manager = createConversationFlows(inbox.runPhase, 1, undefined, undefined, store);
  const flow = manager.begin("暂停后恢复规划");
  assert.ok(flow);
  await setImmediate();
  assert.deepEqual(parking, [true]);
  assert.equal(inbox.snapshot().requests[0]?.status, "pending");
  assert.equal(inbox.snapshot().requests[0]?.questions[0]?.id, "scope");
  assert.equal(flow.status, "running");
  assert.deepEqual(flow.outputs, []);
  assert.equal(events.filter(event => event.kind === "phase.started").length, 1);

  await inbox.close();
  await manager.settled();
  assert.deepEqual(parking, [true, false]);
  assert.equal(inbox.snapshot().requests[0]?.status, "expired");
  assert.equal(flow.status, "interrupted");
  assert.deepEqual(flow.outputs, []);
  const interrupted = events.find(event => event.kind === "flow.finished");
  assert.deepEqual(interrupted?.details, { status: "interrupted", phase: phases[0]?.title });

  let restarted = 0;
  const reopenedInbox = createCodexInbox(process.cwd(), {
    limit: 1, answerMaxLength: 100,
    startAttempt() {
      const phase = phases[restarted++];
      assert.ok(phase);
      return settledAttempt(phaseJson(phase.fields));
    },
  });
  const reopened = createConversationFlows(reopenedInbox.runPhase, 1, undefined, undefined, store);
  const resumed = reopened.list()[0];
  assert.ok(resumed);
  assert.equal(resumed.id, flow.id);
  assert.equal(reopened.resume(resumed), 200);
  await reopened.settled();
  await reopenedInbox.close();
  assert.equal(resumed.status, "ready");
  assert.equal(restarted, phases.length);
  assert.equal(resumed.outputs.length, phases.length);
});

test("runs phases in order and hands later phases the collected outputs", async () => {
  const manager = createConversationFlows(async (flow, phase) => {
    const index = phases.indexOf(phase);
    assert.deepEqual(flow.outputs.map(output => output.title), phases.slice(0, index).map(step => step.title));
    return phase.fields.map(field => `产物 ${field}`);
  }, 1);
  const flow = manager.begin("开发一个游戏");
  assert.ok(flow);
  assert.equal(manager.begin("第二条需求"), undefined);
  await setImmediate();
  assert.equal(flow.status, "ready");
  assert.equal(flow.outputs[3]?.artifacts[0]?.sections[0]?.text, "产物 PRD");
  assert.ok(manager.begin("第二条需求"));
});

test("records each artifact and its exact upstream versions for independently started flows", async () => {
  const prompts = new Map<string, string>();
  const manager = createConversationFlows(async (flow, phase, targets) => {
    if (phase.title === "开发文档") prompts.set(flow.id, makePhasePrompt(flow, phase, targets));
    return phase.fields.map(field => `产物 ${field}`);
  }, 2);
  const first = manager.begin("导出工单");
  const second = manager.begin("导出工单");
  assert.ok(first && second);
  await setImmediate();
  for (const flow of [first, second]) {
    assert.equal(flow.status, "ready");
    assert.deepEqual(flow.source, { id: `${flow.id}/request`, version: 1, kind: "request", upstream: [] });
    const artifacts = flow.outputs.flatMap(output => output.artifacts);
    const ref = (kind: string) => ({ id: `${flow.id}/${kind}`, version: 1 });
    assert.deepEqual(artifacts.map(({ kind, id, version, upstream }) => ({ kind, id, version, upstream })), [
      { kind: "research", ...ref("research"), upstream: [ref("request")] },
      { kind: "requirements", ...ref("requirements"), upstream: [ref("research")] },
      { kind: "technology", ...ref("technology"), upstream: [ref("requirements")] },
      { kind: "prd", ...ref("prd"), upstream: [ref("requirements")] },
      { kind: "development-plan", ...ref("development-plan"), upstream: [ref("prd"), ref("technology")] },
      { kind: "ticket-drafts", ...ref("ticket-drafts"), upstream: [ref("development-plan")] },
    ]);
    assert.deepEqual(flow.outputs[3]?.artifacts.map(artifact => artifact.sections.map(section => section.title)), [["PRD"], ["开发计划"]]);
    const prompt = prompts.get(flow.id) ?? "";
    assert.ok(prompt.includes(JSON.stringify({ ...flow.source, text: flow.prompt })));
    assert.ok(prompt.includes(JSON.stringify({ kind: "development-plan", ...ref("development-plan"), upstream: [ref("prd"), ref("technology")] })));
    assert.match(prompt, /区分开工条件和交付证据/);
    assert.match(prompt, /由本工单建立的测试环境和实现后才有的请求、审计或交付回执，写成验收步骤/);
  }
  assert.notEqual(first.source.id, second.source.id);
});

test("does not record either document or draft tickets if a document phase fails", async () => {
  const manager = createConversationFlows(async (_flow, phase) => {
    assert.notEqual(phase.title, "拆单");
    return phase.title === "开发文档" ? ["仅返回 PRD", " "] : phase.fields.map(field => `产物 ${field}`);
  }, 1);
  const flow = manager.begin("为工单增加导出");
  assert.ok(flow);
  await setImmediate();
  assert.equal(flow.status, "failed");
  assert.deepEqual(flow.outputs.flatMap(output => output.artifacts).map(artifact => artifact.kind), ["research", "requirements", "technology"]);
});

test("stops on invalid output and discards work completed after reset", async () => {
  const failed = createConversationFlows(async () => ["只返回一个字段"], 1);
  const incomplete = failed.begin("无效产物");
  assert.ok(incomplete);
  let complete!: (value: string[]) => void;
  const manager = createConversationFlows(() => new Promise(resolve => { complete = resolve; }), 1);
  const old = manager.begin("已重置需求");
  assert.ok(old);
  manager.reset();
  complete(["产物一", "产物二"]);
  await setImmediate();
  assert.equal(incomplete.status, "failed");
  assert.deepEqual(incomplete.outputs, []);
  assert.deepEqual(manager.list(), []);
  assert.deepEqual(old.outputs, []);
});

test("AC-1 各规划阶段的最终 JSON 提示说明字段限制和精简建议", async t => {
  const prompts: string[] = [];
  const manager = createConversationFlows(async (flow, phase, targets, planText) => {
    prompts.push(makePhasePrompt(flow, phase, targets, planText));
    return phase.fields.map(field => `产物 ${field}`);
  }, 1);
  const flow = manager.begin("核对规划产物的字段长度限制");
  assert.ok(flow);
  await manager.settled();
  assert.equal(flow.status, "ready");
  assert.equal(prompts.length, phases.length);

  for (const [index, phase] of phases.entries()) {
    await t.test(`[AC-1] [Issue #442] ${phase.title} 的最终格式提示保留指定键并说明逐字段上限`, () => {
      const format = prompts[index]?.split("\n\n").at(-1);
      assert.ok(format);
      assert.ok(format.startsWith(`最终只返回 JSON 对象，键为 ${JSON.stringify(phase.fields)}，每个值都是非空字符串。`));
      assert.ok(format.includes(`每个字段独立按 JavaScript 字符串长度（UTF-16 代码单元）计量，不得超过 ${maxArtifactTextLength} 个代码单元。`));
      assert.match(format, /建议删除重复内容，保留验收编号、操作和预期结果。/);
    });
  }
});

test("AC-2 含非 BMP 字符的规划字段按 UTF-16 代码单元校验长度边界", async t => {
  const nonBmp = "😀";
  assert.equal(nonBmp.length, 2);
  const atLimit = nonBmp + "a".repeat(maxArtifactTextLength - 2);
  assert.equal(atLimit.length, maxArtifactTextLength);

  for (const phase of phases) {
    for (const target of phase.fields) {
      await t.test(`[AC-2] [Issue #442] ${phase.title} 的「${target}」达到上限时完整通过，超出一个代码单元时拒绝`, () => {
        const fields = Object.fromEntries([...phase.fields].reverse().map(field => [field, `有效产物 ${field}`]));
        fields[target] = atLimit;
        assert.deepEqual(readPhaseOutput(phase, JSON.stringify(fields)), phase.fields.map(field => fields[field]));

        fields[target] = atLimit + "a";
        assert.equal(fields[target].length, maxArtifactTextLength + 1);
        assert.equal(readPhaseOutput(phase, JSON.stringify(fields)), undefined);
      });
    }
  }
});

test("AC-1 旧解析接口继续按字段顺序返回有效文本，对无效产物返回 undefined", () => {
  const [research] = phases;
  assert.ok(research);
  assert.deepEqual(readPhaseOutput(research, '```json\n{"待核实事项":"来源","场景与已有依据":"场景"}\n```'), ["场景", "来源"]);
  for (const output of [
    undefined,
    " \t",
    "no json",
    "[]",
    '{"场景与已有依据":"场景"}',
    '{"场景与已有依据":"场景","待核实事项":1}',
    '{"场景与已有依据":"场景","待核实事项":" "}',
    phaseJson(research.fields, "x".repeat(maxArtifactTextLength + 1)),
  ]) {
    assert.equal(readPhaseOutput(research, output), undefined);
  }
});

test("在原会话沿用答复重新规划，锁定新基线并保留旧版产物", async () => {
  const saved = new Map<string, StoredFlow>();
  const oldBase = "a".repeat(40);
  const newBase = "b".repeat(40);
  const clarification = { cardId: "card", questionId: "login", question: "执行账号", answer: "沿用设备自己的登录。" };
  const corrected = { ...clarification, cardId: "updated-card", answer: "试用改用专用账号。" };
  const planned: { version: number; base: string | undefined }[] = [];
  const answers = [clarification];
  let revision = oldBase;
  let rejectWrite = false;
  let interruption = false;
  const manager = () => createConversationFlows(async (flow, phase, targets, planText) => {
    if (flow.replan) {
      const prompt = makePhasePrompt(flow, phase, targets, planText);
      assert.ok(prompt.includes(clarification.answer));
      assert.ok(prompt.includes("补齐登录前置"));
      assert.match(prompt, /真实权限、外部访问限制和必须先合入的依赖继续核查/);
      assert.ok(prompt.includes(`项目计划 ${newBase}`));
      assert.ok(prompt.includes("保留旧版验收编号"));
      if (interruption && phase.title === "需求澄清") return "interrupted";
      if (phase.title === "需求澄清") answers.push(corrected);
      if (phase.title === "技术选型") assert.ok(prompt.includes(corrected.answer));
    }
    return phase.fields.map(field => field === "验收条件" && !flow.replan ? "保留旧版验收编号"
      : `${field} ${flow.project?.repository?.revision}`);
  }, 1, undefined, async () => ({
    evidence: { repository: { revision, commits: [] }, plan: { status: "read" }, github: { status: "unconfigured" } },
    planText: `项目计划 ${revision}`,
  }), { load: () => [...saved.values()].map(value => structuredClone(value)),
    save(id, value) {
      if (rejectWrite) return false;
      saved.set(id, structuredClone(value));
      return true;
    },
  }, flow => {
    const plan = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "development-plan");
    assert.ok(plan);
    planned.push({ version: plan.version, base: flow.project?.repository?.revision });
    return true;
  }, () => structuredClone(answers));

  const first = manager();
  const flow = first.begin("支持新人自行连接设备。", "owner");
  assert.ok(flow);
  await first.settled();
  const originals = structuredClone(flow.outputs.flatMap(output => output.artifacts));
  assert.equal(originals.length, 6);
  assert.deepEqual(flow.clarifications, [clarification]);
  revision = newBase;
  const feedback = { batchId: "blocked-batch", findings: "补齐登录前置" };
  assert.equal(first.replan(flow, feedback, "other"), 409);
  rejectWrite = true;
  assert.equal(first.replan(flow, feedback, "owner"), 503);
  assert.equal(flow.project?.repository?.revision, oldBase);
  assert.deepEqual(flow.outputs.flatMap(output => output.artifacts), originals);
  rejectWrite = false;
  interruption = true;
  assert.equal(first.replan(flow, feedback, "owner"), 200);
  assert.equal(first.replan(flow, feedback, "owner"), 409);
  await first.settled();
  assert.equal(flow.status, "interrupted");
  assert.equal(flow.project?.repository?.revision, newBase);

  const restarted = manager();
  const resumed = restarted.list()[0];
  assert.ok(resumed);
  interruption = false;
  assert.equal(restarted.resume(resumed), 200);
  await restarted.settled();
  assert.equal(resumed.id, flow.id);
  assert.deepEqual(resumed.planHistory, originals);
  assert.deepEqual(resumed.clarifications, [clarification, corrected]);
  const regenerated = resumed.outputs.flatMap(output => output.artifacts);
  assert.deepEqual(regenerated.map(artifact => artifact.id), originals.map(artifact => artifact.id));
  for (const artifact of regenerated) {
    assert.equal(artifact.version, 2);
    assert.deepEqual(artifact.replaces, { id: artifact.id, version: 1 });
    const previous = originals.find(item => item.id === artifact.id);
    assert.ok(previous);
    const expected = previous.upstream.map(({ id }): ArtifactVersion => ({ id, version: id === resumed.source.id ? 1 : 2 }));
    assert.deepEqual(artifact.upstream, expected);
    const linked = artifact.kind === "research" ? [clarification] : [clarification, corrected];
    assert.deepEqual(artifact.clarificationInputs, linked.map(({ cardId, questionId }) => ({ cardId, questionId })));
  }
  assert.deepEqual(planned, [{ version: 1, base: oldBase }, { version: 2, base: newBase }]);
});

test("规划文档的来源定义、结论和验收关联", async t => {
  const { readDocumentEvidence, checkDocumentAcceptance, projectArtifact } = await import("../../src/planning/conversation/phase-output.mts");
  const repository = { repo: "owner/repo", revision: "a".repeat(40) };
  await t.test("[AC-1] [Issue #501] 元数据不能代替阶段非空正文", () => {
    const phase = phases[0];
    assert.ok(phase);
    const marker = '<!-- souflow-evidence:v1 {"evidence":[],"conclusions":[]} -->';
    assert.equal(readPhaseOutput(phase, JSON.stringify(Object.fromEntries(phase.fields.map(field => [field, marker])))), undefined);
  });
  const sources = [
    { id: "Code", visibility: "public", source: { kind: "code", ...repository, path: "src/entry.mts", line: 10, endLine: 20 } },
    { id: "Web", visibility: "public", source: { kind: "web", url: "https://example.com/original", accessedAt: "2026-12-15" } },
    { id: "Paper", visibility: "public", source: { kind: "paper", identifier: "doi:10.1234/example", url: "https://example.com/paper" } },
    { id: "Run", visibility: "public", source: { kind: "experiment", revision: repository.revision, record: "artifacts/run-1.txt", command: "node --test tests/example.test.mts", result: "fixture result" } },
  ];
  const statement = (judgment: string, id = judgment) => ({ id, visibility: "public", sectionIndex: 0,
    text: `结论 ${id}`, judgment, evidenceIds: ["Code", "Web", "Paper", "Run", "Web"] });
  const data = (evidence: unknown[], conclusions: unknown[], body = "AC-1：完整验收") => readDocumentEvidence([
    { title: "技术选型", text: `${body}\n<!-- souflow-evidence:v1\n${JSON.stringify({ evidence, conclusions })}\n-->` },
  ], repository, [], ["src/entry.mts"]);
  await t.test("[AC-2] [Issue #501] 一项结论关联多种来源，四类判断保留，正常重复引用不误报", () => {
    const output = data(sources, ["fact", "inference", "recommendation", "unverified"].map(kind => ({ ...statement(kind), evidenceIds: ["Web", "Paper", "Web"] })));
    assert.equal(output.evidence?.length, 4);
    assert.deepEqual(output.conclusions?.map(item => item.judgment), ["fact", "inference", "recommendation", "unverified"]);
    assert.deepEqual(output.conclusions?.[0]?.evidenceIds, ["Web", "Paper"]);
    assert.deepEqual(output.evidenceDiagnostics, []);
    assert.deepEqual(output.acceptanceIds, ["AC-1"]);
    assert.doesNotMatch(output.sections[0]?.text ?? "", /souflow-evidence/);
    assert.deepEqual(output.evidence?.map(item => item.source), sources.map(item => item.source));
  });
  await t.test("[AC-2] [Issue #501] 模型自述实测记录没有可信回执时保持待核实", () => {
    const output = data(sources, [{ ...statement("fact"), evidenceIds: ["Run"] }]);
    assert.equal(output.evidence?.find(item => item.id === "Run")?.source.kind, "experiment");
    assert.equal(output.conclusions?.[0]?.judgment, "unverified");
    assert.equal(output.evidenceStatus, "unverified");
  });
  await t.test("[AC-2] [Issue #501] 未核对的源码行和未来网页查阅日期不能声明事实或已核实", () => {
    const output = data([{ ...sources[0], source: { ...sources[0]?.source, line: 100000000, endLine: 100000001 } }],
      [{ ...statement("fact"), evidenceIds: ["Code"] }]);
    assert.equal(output.conclusions?.[0]?.judgment, "unverified");
    assert.equal(output.evidenceStatus, "unverified");
    const projected = projectArtifact({ kind: "research", id: "flow/research", version: 1, upstream: [], repositorySource: repository, ...output });
    assert.equal(projected.evidenceStatus, "unverified");
    const future = data([{ ...sources[1], source: { ...sources[1]?.source, accessedAt: "2999-03-03" } }],
      [{ ...statement("fact"), evidenceIds: ["Web"] }]);
    assert.equal(future.conclusions?.[0]?.judgment, "unverified");
    assert.deepEqual(future.evidence, []);
    assert.ok(future.evidenceDiagnostics?.some(item => item.code === "invalid" && item.id === "Web"));
  });
  await t.test("[AC-2] [Issue #501] 需求验收缺号、重号、跳号单独提示，按实际非空行与下游对应", () => {
    for (const [text, code, id] of [
      ["未编号的第一条", "acceptance-missing", "AC-1"],
      ["AC-1：正常\nAC-1：异常", "acceptance-duplicate", "AC-1"],
      ["AC-1：正常\nAC-3：异常", "acceptance-order", "AC-3"],
      ["", "acceptance-missing", "AC-1"],
    ]) {
      assert.ok(typeof text === "string");
      const requirement = { kind: "requirements" as const, id: "flow/requirements", version: 1, upstream: [],
        ...readDocumentEvidence([{ title: "目标与范围", text: "引用 AC-1 并复验 AC-1。" }, { title: "验收条件", text }]) };
      assert.ok(requirement.evidenceDiagnostics?.some(item => item.code === code && item.id === id && item.sectionIndex === 1));
      const lines = text.split(/\r?\n/).filter(Boolean);
      assert.deepEqual(requirement.acceptanceIds, lines.map((_line, index) => `AC-${index + 1}`));
      const prd = { kind: "prd" as const, id: "flow/prd", version: 1, upstream: [{ id: requirement.id, version: 1 }],
        ...readDocumentEvidence([{ title: "PRD", text: "AC-1：正常\nAC-3：异常\n实现时参考 AC-1 和 AC-1。" }]) };
      if (lines.length === 2) assert.ok(checkDocumentAcceptance(prd, [requirement]).evidenceDiagnostics?.some(item => item.code === "acceptance-mismatch" && item.id === "AC-2"));
      const again = projectArtifact(requirement);
      assert.ok(again.evidenceDiagnostics?.some(item => item.code === code && item.id === id));
    }
    const references = readDocumentEvidence([{ title: "PRD", text: "AC-1：正常\nAC-2：异常\n重试引用 AC-1 与 AC-1。" }]);
    assert.deepEqual(references.acceptanceIds, ["AC-1", "AC-2"]);
    assert.deepEqual(references.evidenceDiagnostics, []);
  });
  await t.test("[AC-3] [Issue #501] 字符串内结束符不截断受限标记，受限编号和诊断不泄漏", () => {
    const output = data([{ id: "SecretSource", visibility: "restricted", source: { kind: "web", url: "https://example.com/-->PRIVATE_SOURCE", accessedAt: "2026-12-15" } }],
      [{ ...statement("fact"), evidenceIds: ["SecretSource"] }, { ...statement("fact", "SecretConclusion"), visibility: "restricted", text: "-->PRIVATE_CONCLUSION" }], "公开正文");
    assert.equal(output.sections[0]?.text, "公开正文");
    assert.equal(output.conclusions?.[0]?.judgment, "unverified");
    assert.deepEqual(output.conclusions?.[0]?.evidenceIds, []);
    assert.doesNotMatch(JSON.stringify(output), /SecretSource|SecretConclusion|PRIVATE_/);
    const malformed = readDocumentEvidence([{ title: "PRD", text: '公开正文<!-- souflow-evidence:v1 {"secret":"-->PRIVATE_TAIL' }]);
    assert.equal(malformed.sections[0]?.text, "公开正文");
  });
  await t.test("[AC-3] [Issue #501] 修订仅继承完整原句，旧引用不会错绑同名新来源", () => {
    const old = data(sources.slice(0, 3), [{ ...statement("fact", "Keep"), text: "使用方案 A", evidenceIds: ["Web"] }]).conclusions ?? [];
    const changed = readDocumentEvidence([{ title: "PRD", text: "不要使用方案 A" }], repository, old);
    assert.deepEqual(changed.conclusions, []);
    const revised = readDocumentEvidence([{ title: "PRD", text: '使用方案 A\n<!-- souflow-evidence:v1 {"evidence":[{"id":"Web","visibility":"public","source":{"kind":"web","url":"https://example.com/new","accessedAt":"2026-12-15"}}]} -->' }], repository, old);
    assert.equal(revised.conclusions?.[0]?.judgment, "unverified");
    assert.deepEqual(revised.conclusions?.[0]?.evidenceIds, []);
    assert.equal(projectArtifact({ kind: "prd", id: "flow/prd", version: 2, upstream: [], ...revised }).conclusions?.[0]?.judgment, "unverified");
  });
  const cases = [
    { name: "缺失引用", evidence: sources, conclusions: [{ ...statement("fact"), evidenceIds: ["Absent"] }], code: "missing", id: "Absent" },
    { name: "重复来源定义", evidence: [...sources, sources[0]], conclusions: [statement("fact")], code: "duplicate", id: "Code" },
    { name: "失效源码版本", evidence: [{ ...sources[0], source: { ...sources[0]?.source, revision: "b".repeat(40) } }], conclusions: [statement("fact")], code: "stale", id: "Code" },
    { name: "未读源码位置", evidence: [{ ...sources[0], source: { ...sources[0]?.source, path: "src/unread.mts" } }], conclusions: [statement("fact")], code: "invalid", id: "Code" },
  ];
  for (const sample of cases) await t.test(`[AC-2] [Issue #501] ${sample.name} 定位到当前版本和段落并使结论待核实`, () => {
    const output = data(sample.evidence, sample.conclusions);
    assert.equal(output.conclusions?.[0]?.judgment, "unverified");
    assert.ok(output.evidenceDiagnostics?.some(item => item.code === sample.code && item.id === sample.id && item.sectionIndex === 0));
    assert.ok(!output.evidence?.some(item => item.id === sample.id));
    const artifact = { kind: "technology" as const, id: "flow/technology", version: 7, upstream: [], repositorySource: repository, ...output };
    const projected = projectArtifact(artifact);
    assert.equal(projected.id, "flow/technology");
    assert.equal(projected.version, 7);
    assert.ok(projected.evidenceDiagnostics?.some(item => item.code === sample.code && item.id === sample.id));
  });
  await t.test("[AC-2] [Issue #501] 需求、PRD 与开发计划逐版本比较验收编号，遗漏和新增均可定位", () => {
    const requirement = { kind: "requirements" as const, id: "flow/requirements", version: 1, upstream: [],
      ...readDocumentEvidence([{ title: "验收条件", text: "AC-1：正常\nAC-2：异常" }]) };
    const prd = { kind: "prd" as const, id: "flow/prd", version: 2, upstream: [{ id: requirement.id, version: 1 }],
      ...readDocumentEvidence([{ title: "PRD", text: "AC-1：正常\nAC-2：异常" }]) };
    assert.deepEqual(checkDocumentAcceptance(prd, [requirement]).evidenceDiagnostics, []);
    const plan = { kind: "development-plan" as const, id: "flow/development-plan", version: 3,
      upstream: [{ id: prd.id, version: 2 }], ...readDocumentEvidence([{ title: "开发计划", text: "AC-1：正常\nAC-3：额外条件" }]) };
    const checked = checkDocumentAcceptance(plan, [requirement, prd]);
    assert.equal(checked.evidenceStatus, "unverified");
    assert.deepEqual(checked.evidenceDiagnostics?.filter(item => item.code === "acceptance-mismatch").map(item => item.id), ["AC-2", "AC-3"]);
    const changedPrd = checkDocumentAcceptance({ ...prd, ...readDocumentEvidence([{ title: "PRD", text: "AC-1：正常" }]) }, [requirement]);
    assert.ok(changedPrd.evidenceDiagnostics?.some(item => item.code === "acceptance-mismatch" && item.id === "AC-2"));
  });
});
