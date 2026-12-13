import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { acceptanceCriteria, readVerification } from "../../src/planning/tickets/quality.mts";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import { createAppServerDecisions } from "../../src/execution/codex/app-server/decisions.mts";
import type { ConversationEvent, PhaseFailureReason } from "../../src/planning/conversation/events.mts";
import { createConversationFlows, makePhasePrompt, maxArtifactTextLength, phases, readPhaseOutput, type Flow, type StoredFlow } from "../../src/planning/conversation/flow.mts";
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
  for (const artifact of resumed.outputs.flatMap(output => output.artifacts)) {
    assert.equal(artifact.version, 2);
    assert.deepEqual(artifact.replaces, { id: artifact.id, version: 1 });
    assert.ok(artifact.upstream.every(ref => ref.version === (ref.id === resumed.source.id ? 1 : 2)));
    const linked = artifact.kind === "research" ? [clarification] : [clarification, corrected];
    assert.deepEqual(artifact.clarificationInputs, linked.map(({ cardId, questionId }) => ({ cardId, questionId })));
  }
  assert.deepEqual(planned, [{ version: 1, base: oldBase }, { version: 2, base: newBase }]);
});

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
