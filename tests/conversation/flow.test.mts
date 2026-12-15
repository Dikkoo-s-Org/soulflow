import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import { createAppServerDecisions } from "../../src/execution/codex/app-server/decisions.mts";
import type { ConversationEvent, PhaseFailureReason } from "../../src/planning/conversation/events.mts";
import type { ArtifactVersion } from "../../src/planning/conversation/state.mts";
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

test("自适应规划使用首次调研结果", async t => {
  const full = ["research", "requirements", "technology", "documents", "drafts"];
  const cases = [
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
    await t.test(`[AC-${sample.ac}] [Issue #473] ${sample.name}`, async child => {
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
      if (sample.steps.length === 1) {
        assert.deepEqual(artifacts.map(artifact => artifact.kind), ["research"]);
        assert.equal(probes, 0);
        createConversationFlows(runPhase, 1, undefined, undefined, store, offer).reopenReady();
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
