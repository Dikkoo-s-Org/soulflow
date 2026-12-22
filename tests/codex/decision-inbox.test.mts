import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { startCodexQuestionAttempt } from "../../src/execution/codex/attempt.mts";
import type { DispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { type Flow, type Phase, phases } from "../../src/planning/conversation/flow.mts";
import { buildPhaseOutput, clarificationOrigin, nextTargets, selectPlanningRound } from "../../src/planning/conversation/phase-output.mts";
import { phaseAt } from "../../src/planning/conversation/phases.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { publicResearchQuery } from "../../src/planning/conversation/phases.mts";
import { checkResearchReferences } from "../../src/planning/conversation/phase-io.mts";
import { createResearchPlanner } from "../../src/workbench/local-codex-runtime.mts";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";
import type { DecisionCard } from "../../src/workbench/decisions/demo.mts";

test("[AC-4] 仅显式公开的首行可用于检索，项目约束、否定和凭据不外发", () => {
  assert.equal(publicResearchQuery("公开调研：Python wait_for\n项目材料另起一行"), "Python wait_for");
  for (const title of ["「深度规划」", "“深度规划”"]) {
    assert.equal(publicResearchQuery(`公开调研：${title}与快速规划的区别\n本轮只调研，不开发。`), "深度规划与快速规划的区别");
  }
  assert.equal(publicResearchQuery("公开调研：未闭合的「深度规划"), undefined);
  assert.equal(publicResearchQuery("公开调研：「内」部资料"), undefined);
  for (const prompt of ["普通调研", "技术选型\n公开调研：项目", "公开调研：API key abc",
    "公开调研：测试\n不要联网", "公开检索：内部资料", "公开调研：file:///root", "公开调研：测试\n仅离线核对",
    "公开调研：测试\n禁止向外部发送任何内容", "公开调研：本地个人知识库里的方案",
    "公开调研：测试\n禁止使用网络", "公开调研：测试\n请勿进行网络搜索",
    "公开调研：测试\n仅限本地，不可联网", "公开调研：测试\n仅限仓内核对，禁止访问互联网"]) {
    assert.equal(publicResearchQuery(prompt), undefined);
  }
});

test("[AC-5] 公开题目的指令词不改变正文的调研或交付意图", async () => {
  const { createConversationFlows } = await import("../../src/planning/conversation/flow.mts");
  const sent: string[] = [];
  const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
    startAttempt(options) {
      if (options.research) sent.push(options.research.query);
      const fields = options.outputSchema?.required;
      assert.ok(Array.isArray(fields));
      return { ...completed(), output: () => JSON.stringify(Object.fromEntries(
        fields.map(field => [field, "示例正文"]))) };
    } });
  let offered = 0;
  const manager = createConversationFlows(inbox.runPhase, 1, undefined, undefined, undefined, () => { offered++; return true; });
  const prompt = "公开调研：深度规划与快速规划的区别\n本轮只调研，不开发。";
  const flow = manager.begin(prompt);
  await manager.settled();
  assert.ok(flow);
  assert.equal(flow.prompt, prompt);
  assert.equal(flow.status, "ready");
  assert.equal(flow.planning?.route, "research-only");
  assert.deepEqual(flow.outputs.map(item => item.title), ["调研"]);
  assert.deepEqual(sent, ["深度规划与快速规划的区别"]);
  assert.equal(offered, 0);
  const development = manager.begin("公开检索：只调研按钮的命名规范\r\n请深度规划并实现此按钮。");
  await manager.settled();
  assert.equal(development?.planning?.route, "full");
  assert.equal(development?.status, "ready");
  assert.equal(offered, 1);
  await inbox.close();
});

test("[AC-5] 重新规划沿用公开题目之外的开发要求且不重复检索", async t => {
  const { createConversationFlows } = await import("../../src/planning/conversation/flow.mts");
  const sent: string[] = [];
  const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
    startAttempt({ research, outputSchema }) {
      if (research) sent.push(research.query);
      const fields = outputSchema?.required;
      assert.ok(Array.isArray(fields));
      const decision = JSON.stringify({ intent: "implementation", risk: "low", permission: "unchanged",
        dependency: "clear", gap: "none", technology: "settled", basis: "request", issue: null, reason: "文案已确认。" });
      return { ...completed(), output: () => JSON.stringify(Object.fromEntries(
        fields.map(field => [field, field === "规划判断" ? decision : "有效产物"]))) };
    } });
  t.after(() => inbox.close());
  const manager = createConversationFlows(inbox.runPhase, 1, undefined, async () => ({
    evidence: { plan: { status: "unconfigured" }, github: { status: "unconfigured" } },
  }));
  const flow = manager.begin("公开检索：只调研按钮的命名规范\n请开发此按钮。");
  assert.ok(flow);
  await manager.settled();
  assert.equal(flow.planning?.route, "simple");
  assert.equal(manager.replan(flow, { batchId: "review", findings: "补充文案验收步骤" }), 200);
  await manager.settled();
  assert.equal(flow.status, "ready");
  assert.equal(flow.planning?.route, "simple");
  assert.ok(flow.outputs.some(output => output.artifacts.some(artifact => artifact.kind === "development-plan")));
  assert.deepEqual(sent, ["只调研按钮的命名规范"]);
});

test("[AC-1] 证据编号和原文状态必须符合实际回执", () => {
  const receipt = "E1 · 仅搜索结果 · 摘要\nE2 · 原文片段匹配 · 资料";
  const original = "E1 尚未核实。E2 原文片段匹配。\n状态：原文片段匹配。";
  assert.equal(checkResearchReferences(original, receipt), original);
  const result = checkResearchReferences("E1 已读并证实。E92 已读并证实。" + original, receipt);
  assert.doesNotMatch(result, /E92|已读并证实/u);
  assert.ok(result.endsWith(original));
  assert.match(result, /待核实/u);
  assert.doesNotMatch(checkResearchReferences("[E1] 已核对原文。", receipt), /已核对/u);
});

const planningInput = {
  workspace: process.cwd(), prompt: "本地材料", onEvent() {}, admissionGroup: "flow",
  research: { query: "公开问题", receipt(_value: string) {} },
};
const completed = () => ({
  finished: Promise.resolve("completed" as const), close() {}, output: () => "", answerQuestions: () => false,
});

const unresolvedChoice = {
  id: "visibility", title: "结果范围", prompt: "两种结果不能同时成立，应采用哪一种？",
  status: "blocking", priority: "unresolved", decision: "none", impact: "behavior",
  options: [{ label: "全部显示", description: "保留完整结果" }, { label: "仅显示本人", description: "限制结果范围" }],
};

function conflictFlow(): Flow {
  return { id: "flow-489", title: "核对交付范围", prompt: "沿用原要求完成本次开发。", requestedBy: "alice",
    source: { id: "flow-489/request", version: 3, kind: "request", upstream: [] }, status: "running", outputs: [] };
}

function conflictStage(flow: Flow, mode: "requirements" | "technology" | "merged" | "research") {
  if (mode === "merged") flow.planning = selectPlanningRound(flow, 1, JSON.stringify({
    intent: "implementation", risk: "low", permission: "unchanged", dependency: "clear", gap: "none",
    technology: "settled", basis: "request", issue: null, reason: "已核对原委托。",
  }), () => false);
  for (let ordinal = 0; ; ordinal++) {
    const phase: Phase | undefined = phaseAt(ordinal, flow.planning);
    assert.ok(phase);
    const targets = nextTargets(flow, phase);
    const selected = mode === "merged" ? phase.artifacts.includes("requirements") && phase.artifacts.includes("technology")
      : phase.artifacts.includes(mode);
    if (selected) return { phase, targets };
    const { output } = buildPhaseOutput(flow, phase, targets, phase.fields.map(field => `已核对 ${field}`), [], false);
    flow.outputs = [...flow.outputs, output];
  }
}

test("[AC-4] [Issue #633] 只在调研和实际产出开发计划时读经验，交接期间换仓失效", async t => {
  const repo = "fixture/knowledge";
  for (const mode of ["requirements", "technology", "merged", "research"] as const) {
    const flow = conflictFlow();
    flow.project = { plan: { status: "unconfigured" }, github: { status: "read", repo } };
    const { phase, targets } = conflictStage(flow, mode);
    const seen: string[] = [];
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
      experience: (name, goal) => async (_, send) => {
        assert.equal(name, repo);
        assert.equal(goal, flow.prompt);
        send("本轮");
        if (flow.project) flow.project.github.repo = "fixture/other";
        send("过期");
      },
      startAttempt({ excerpt }) {
        const finished = (async () => {
          await excerpt?.(new AbortController().signal, text => seen.push(text));
          return "failed" as const;
        })();
        return { ...completed(), finished };
      },
    });
    t.after(() => inbox.close());
    await inbox.runPhase(flow, phase, targets);
    assert.deepEqual(seen, mode === "research" || mode === "merged" ? ["本轮"] : [], mode);
  }
});

for (const mode of ["requirements", "technology", "merged"] as const) {
  for (const scenario of ["含蓄未决", "明确冲突", "仅正文自述已询问"] as const) {
    test(`[AC-1] [Issue #489] ${mode} ${scenario}在真实阶段入口保存补卡并暂缓旧稿`, async t => {
      const flow = conflictFlow();
      flow.prompt = scenario === "含蓄未决" ? "请按两份现有约定完成展示。" : "两份约定的展示结果相互冲突，请完成开发。";
      const { phase, targets } = conflictStage(flow, mode);
      const before = structuredClone(flow.outputs);
      const events: string[] = [];
      const saved: DecisionCard[] = [];
      const parking: boolean[] = [];
      const prompts: string[] = [];
      const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
        onParkingChange(id, parked) { assert.equal(id, flow.id); parking.push(parked); },
        store: { load: () => [], save(_id, card, event) {
          assert.ok(event);
          saved.push(structuredClone(card)); events.push(event.kind); return true;
        } },
        startAttempt(options) {
          prompts.push(options.prompt);
          const fields = options.outputSchema?.required;
          assert.ok(Array.isArray(fields));
          assert.ok(fields.includes("阻塞问题"));
          assert.match(options.prompt, /优先级/u);
          assert.match(options.prompt, /原生结构化提问/u);
          assert.ok(options.prompt.includes(JSON.stringify(flow.source.id)));
          assert.ok(options.prompt.includes('"version":3'));
          const text = prompts.length === 1 ? scenario === "仅正文自述已询问" ? "我已经询问用户并获得确认。"
            : scenario === "明确冲突" ? "" : "未交付的旧稿" : "按答复重新准备";
          return { ...completed(), output: () => JSON.stringify(Object.fromEntries(fields.map(field =>
            [field, field === "阻塞问题" ? JSON.stringify([unresolvedChoice]) : text]))) };
        },
      });
      t.after(() => inbox.close());
      let delivered = false;
      const result = inbox.runPhase(flow, phase, targets).then(value => { delivered = true; return value; });
      await new Promise<void>(resolve => setImmediate(resolve));
      const snapshot = inbox.snapshot();
      assert.equal(delivered, false);
      assert.deepEqual(flow.outputs, before);
      assert.equal(flow.status, "running");
      assert.equal(snapshot.active, 0);
      assert.equal(inbox.canBegin(), true);
      assert.deepEqual(parking, [true]);
      assert.equal(snapshot.requests.length, 1);
      const card = snapshot.requests[0];
      assert.ok(card);
      assert.equal(card.status, "pending");
      assert.equal(card.flowId, flow.id);
      assert.equal(card.session, phase.title);
      assert.deepEqual(card.clarificationOrigin, clarificationOrigin(flow, phase, targets));
      assert.equal(card.clarificationOrigin?.request.version, 3);
      assert.equal(card.questions[0]?.id, unresolvedChoice.id);
      assert.equal(card.questions[0]?.prompt, unresolvedChoice.prompt);
      assert.deepEqual(card.questions[0]?.options, unresolvedChoice.options);
      assert.deepEqual(saved, [card]);
      assert.deepEqual(events, ["decision.opened"]);
      assert.equal(inbox.submit(card.id, { visibility: "仅显示本人" }, "alice"), 200);
      const values = await result;
      assert.deepEqual(values, phase.fields.map(() => "按答复重新准备"));
      assert.equal(prompts.length, 2);
      assert.ok(prompts[1]?.includes(card.id));
      assert.ok(prompts[1]?.includes("仅显示本人"));
      assert.deepEqual(parking, [true, false]);
      assert.deepEqual(events, ["decision.opened", "decision.answered"]);
      assert.equal(saved[1]?.status, "closed");
      assert.equal(inbox.snapshot().requests.length, 1);
    });
  }
}

test("[AC-1] [Issue #489] 同编号不同问题仍须询问，损坏的阻塞问题不能放行旧稿", async t => {
  const flow = conflictFlow();
  const { phase, targets } = conflictStage(flow, "requirements");
  flow.clarifications = [{ cardId: "prior", questionId: unresolvedChoice.id, question: "首页如何排序？",
    answer: "按时间", origin: clarificationOrigin(flow, phase, targets) }];
  let field = "[";
  const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
    startAttempt() {
      const body = Object.fromEntries(phase.fields.map(key => [key, "未交付的旧稿"]));
      return { ...completed(), output: () => JSON.stringify({ ...body, 阻塞问题: field }) };
    },
  });
  t.after(() => inbox.close());
  for (const bad of ["[", JSON.stringify([{ ...unresolvedChoice, impact: ["scope"] }]),
    JSON.stringify([{ ...unresolvedChoice, priority: null }]),
    JSON.stringify([{ ...unresolvedChoice, decision: undefined }]),
    JSON.stringify([{ ...unresolvedChoice, title: "密码登录要求" }]),
    JSON.stringify([unresolvedChoice, unresolvedChoice])]) {
    field = bad;
    assert.equal(await inbox.runPhase(flow, phase, targets), "invalid-structure");
  }
  assert.equal(inbox.snapshot().requests.length, 0);
  field = JSON.stringify([unresolvedChoice]);
  const pending = inbox.runPhase(flow, phase, targets);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(inbox.snapshot().requests[0]?.status, "pending");
  await inbox.close();
  assert.equal(await pending, "interrupted");
});

for (const change of [{ id: "deletion" }, { title: "删除权限" }, { options: [
  { label: "仅主管可删", description: "集中审核" }, { label: "本人可删", description: "各自负责" },
] }]) {
  test(`[AC-2] [Issue #489] 相同题干的 ${Object.keys(change)[0]} 变化时原答复不适用`, async t => {
    const flow = conflictFlow();
    const { phase, targets } = conflictStage(flow, "requirements");
    const body = Object.fromEntries(phase.fields.map(key => [key, "未交付的旧稿"]));
    let question = unresolvedChoice;
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
      startAttempt() {
        const output = JSON.stringify({ ...body, 阻塞问题: JSON.stringify([question]) });
        return { ...completed(), output: () => output };
      },
    });
    t.after(() => inbox.close());
    const result = inbox.runPhase(flow, phase, targets);
    await new Promise<void>(resolve => setImmediate(resolve));
    const card = inbox.snapshot().requests[0];
    assert.ok(card);
    question = { ...unresolvedChoice, ...change };
    assert.equal(inbox.submit(card.id, { visibility: "全部显示" }, "alice"), 200);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(inbox.snapshot().requests.map(card => card.status), ["closed", "pending"]);
    await inbox.close();
    assert.equal(await result, "interrupted");
  });
}

for (const scenario of ["已答", "优先级已裁决", "普通实现", "纯调研", "正文关键词"] as const) {
  test(`[AC-1] [Issue #489] ${scenario}不产生多余补卡`, async t => {
    const flow = conflictFlow();
    const { phase, targets } = conflictStage(flow, scenario === "纯调研" ? "research" : "requirements");
    if (scenario === "已答") flow.clarifications = [{ cardId: "confirmed", questionId: unresolvedChoice.id,
      question: unresolvedChoice.prompt, answer: "全部显示", origin: clarificationOrigin(flow, phase, targets) }];
    const rows = scenario === "普通实现" || scenario === "正文关键词" ? []
      : [{ ...unresolvedChoice, priority: scenario === "优先级已裁决" ? "resolved" : "unresolved" }];
    let starts = 0;
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
      startAttempt(options) {
        starts++;
        const fields = options.outputSchema?.required;
        assert.ok(Array.isArray(fields));
        assert.equal(fields.includes("阻塞问题"), scenario !== "纯调研");
        if (scenario === "纯调研") assert.doesNotMatch(options.prompt, /「阻塞问题」/u);
        if (scenario === "已答") assert.ok(options.prompt.includes("confirmed"));
        const result = Object.fromEntries(fields.map(field => [field, scenario === "正文关键词"
          ? "权限、冲突、阻塞问题和待确认只是示例文案。" : "普通阶段正文"]));
        result["阻塞问题"] = JSON.stringify(rows);
        return { ...completed(), output: () => JSON.stringify(result) };
      },
    });
    t.after(() => inbox.close());
    const result = await inbox.runPhase(flow, phase, targets);
    assert.ok(Array.isArray(result));
    assert.equal(starts, 1);
    assert.deepEqual(inbox.snapshot().requests, []);
    assert.equal(inbox.snapshot().active, 0);
  });
}

for (const route of ["full", "simple"] as const) {
  test(`[AC-2] [Issue #533] 只在包含开发计划的步骤接入规划许可 (${route})`, async t => {
    const { createConversationFlows } = await import("../../src/planning/conversation/flow.mts");
    const sent: string[] = [];
    const phaseUses: string[] = [];
    let finishedPlan: string | undefined;
    let finishedReceipt: string | undefined;
    const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100,
      planningContext(flow, scope) {
        assert.equal(scope.flowId, flow.id);
        assert.ok(scope.artifactId && scope.artifactVersion > 0);
        phaseUses.push(scope.phase);
        return {
          async load(_base, _signal, send) { assert.equal(send("fixture planning packet"), true); },
          async finish(plan, receipt) { finishedPlan = plan; finishedReceipt = receipt; },
        };
      },
      startAttempt(options) {
        const fields = options.outputSchema?.required;
        assert.ok(Array.isArray(fields));
        const result = Object.fromEntries(fields.map(field => [field, field === "开发计划" ? "\n\n有效产物 开发计划\n<!-- souflow-evidence:v1\n{}\n-->"
          : field === "规划判断" ? JSON.stringify({
          intent: "implementation", risk: "low", permission: "unchanged", dependency: "clear", gap: "none",
          technology: "settled", basis: "request", issue: null, reason: "文案已确认。",
        }) : `有效产物 ${field}`]));
        const finished = Promise.resolve().then(async () => {
          if (options.lateUntrustedContext) {
            assert.equal(options.lateContextPurpose, "planning");
            await options.lateUntrustedContext(undefined, t.signal, packet => {
              sent.push(packet);
              result.planningSourceUse = "[]";
              return true;
            });
          }
          return "completed" as const;
        });
        return { ...completed(), finished, output: () => JSON.stringify(result) };
      },
    });
    t.after(() => inbox.close());
    const manager = createConversationFlows(inbox.runPhase, 1, undefined, async () => ({
      evidence: { plan: { status: "unconfigured" }, github: { status: "unconfigured" } },
    }));
    const flow = manager.begin(route === "full" ? "请深度规划并开发按钮。" : "请开发此按钮。");
    assert.ok(flow);
    await manager.settled();
    assert.equal(flow.status, "ready");
    assert.equal(flow.planning?.route, route);
    assert.deepEqual(phaseUses, ["开发文档"]);
    assert.deepEqual(sent, ["fixture planning packet"]);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(finishedPlan, "有效产物 开发计划");
    assert.equal(finishedReceipt, "[]");
    finishedPlan = undefined;
    assert.equal(manager.replan(flow, { batchId: "review", findings: "重新核对交付条件" }), 200);
    await manager.settled();
    assert.equal(flow.status, "ready");
    assert.deepEqual(sent, ["fixture planning packet", "fixture planning packet"]);
    await inbox.close();
    assert.equal(finishedPlan, "有效产物 开发计划");
  });
}

test("[AC-1/4] 复核原文只访问命中且允许的地址，重启复用回执，未核实的推断不得当作原文", async t => {
  const url = "https://github.com/nodejs/node/blob/main/README.md";
  const other = "https://example.org/other";
  const excerpt = "one exact excerpt from the original document";
  const sources = [{ url, excerpt, finding: "可核对" }, { url: other, excerpt, finding: "不应采信" },
    { url: "https://docs.python.org/unobserved", excerpt, finding: "未命中" }];
  const fetches: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    fetches.push(input.href);
    assert.equal(init.redirect, "error");
    return new Response(excerpt);
  });
  let calls = 0;
  const lookup: Parameters<typeof createResearchPlanner>[3] = query => {
    calls++;
    assert.equal(query, planningInput.research.query);
    return { ...completed(), hits: new Map([url, other].map(value => [value, { url: value, title: "example for password: missing", snippet: "摘要" }])),
      output: () => JSON.stringify({ sources }) };
  };
  let row: { id: string; digest: string; report?: string } | undefined;
  const receipts: string[] = [];
  for (let run = 0; run < 2; run++) {
    const start = createResearchPlanner(options => {
      assert.equal(options.disableWebSearch, true);
      assert.equal(options.research, undefined);
      assert.ok(options.prompt.includes("本地材料"));
      assert.ok(options.untrustedContext?.includes("可核对"));
      assert.doesNotMatch(options.untrustedContext ?? "", /不应采信|未命中/u);
      return completed();
    }, { load: () => row ? [row] : [], save(_, value) { row = value; return true; } }, undefined, lookup);
    assert.equal(await start({ ...planningInput, research: { query: planningInput.research.query,
      receipt: value => receipts.push(value) } }).finished, "completed");
  }
  assert.deepEqual(fetches, ["https://raw.githubusercontent.com/nodejs/node/main/README.md"]);
  assert.equal(calls, 1);
  assert.equal(receipts[0], receipts[1]);
  assert.match(receipts[0] ?? "", /原文片段匹配.*SHA-256/u);
  assert.match(receipts[0] ?? "", /原文未核实/u);
});

test("[AC-1] HTML 元数据、脚本与注释中的片段未出现在正文时不算已核实", async t => {
  const url = "https://docs.python.org/example";
  const excerpt = "only in the description but not the body";
  t.mock.method(globalThis, "fetch", async () => new Response(
    `<html><head><meta content="${excerpt}"></head><body><script>${excerpt}</script><!--${excerpt}--></body></html>`,
    { headers: { "content-type": "text/html" } }));
  const start = createResearchPlanner(completed, { load: () => [], save: () => true }, undefined, () => ({
    ...completed(), hits: new Map([[url, { url, title: "摘要", snippet: excerpt }]]),
    output: () => JSON.stringify({ sources: [{ url, excerpt }] }),
  }));
  let receipt = "";
  await start({ ...planningInput, research: { query: "问题", receipt(value) { receipt = value; } } }).finished;
  assert.match(receipt, /原文未核实/u);
});

test("[AC-4/5] 无需联网、意图无法保存、中断待核对和离线均不会重复检索", async () => {
  let calls = 0;
  const receipts: string[] = [];
  const research = { query: "问题", receipt: (value: string) => receipts.push(value) };
  for (const mode of ["无需联网", "写入失败", "未完成", "离线"]) {
    const start = createResearchPlanner(completed, {
      load: () => mode === "未完成" ? [{ id: "flow", digest: "other" }] : [],
      save: () => mode !== "写入失败",
    }, undefined, () => {
      calls++;
      return { ...completed(), hits: new Map(), finished: Promise.resolve("failed" as const) };
    });
    const task = start(mode === "无需联网" ? { workspace: process.cwd(), prompt: "本地", onEvent() {} }
      : { ...planningInput, research });
    assert.equal(await task.finished, "completed");
  }
  assert.equal(calls, 1);
  assert.equal(receipts.length, 3);
  assert.ok(receipts.slice(0, 2).every(text => text.includes("不重复外发")));
  assert.match(receipts[2] ?? "", /未取得可核验/u);
});

test("[AC-4] 取消会关闭搜索且不会继续启动规划", async () => {
  let opened = false;
  const start = createResearchPlanner(() => { opened = true; return completed(); },
    { load: () => [], save: () => true }, undefined, () => {
      let stop!: () => void;
      const finished = new Promise<"interrupted">(resolve => { stop = () => resolve("interrupted"); });
      return { ...completed(), finished, hits: new Map(), close: stop };
    });
  const task = start(planningInput);
  task.close();
  assert.equal(await task.finished, "interrupted");
  assert.equal(opened, false);
});

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

function close(server: Server) {
  return new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test("[AC-4] [Issue #499] native question sessions suppress inherited search tools while routing HTTP replies", {
  skip: process.env.SOULFLOW_TEST_NATIVE_CODEX !== "1" && "需设置 SOULFLOW_TEST_NATIVE_CODEX=1",
  timeout: 30_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-native-question-"));
  const marker = join(root, "mcp-started");
  const results = new Map<string, string>();
  const stageRequests = new Set<string>();
  let nextResponse = 0;
  let disabledRequests = 0;
  type Tool = { type?: string; name?: string; tools?: Tool[] };
  const flatten = (tools: Tool[]): Tool[] => tools.flatMap(tool => [tool, ...flatten(tool.tools ?? [])]);
  const observedToolLists: Tool[][] = [];
  const model = "gpt-6.1-sol";
  const provider = createServer(async (request, response) => {
    if (request.url === "/disabled-mcp") disabledRequests++;
    const session = /^\/(a|b)\/v1\/responses$/.exec(request.url ?? "")?.[1];
    if (!session || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        input?: { type: string; output?: unknown; tools?: { type?: string; name?: string }[] }[];
        tools?: { type?: string; name?: string }[];
      };
      // 新版 App Server 把部分工具随 input 的 additional_tools 项发送。
      observedToolLists.push(flatten([...(body.tools ?? []),
        ...(body.input ?? []).flatMap(part => part.type === "additional_tools" ? part.tools ?? [] : [])]));
      const output = body.input?.find(item => item.type === "function_call_output");
      const input = JSON.stringify(body.input ?? []);
      const phase = phases.find(entry => input.includes(`阶段「${entry.title}」`));
      const id = String(++nextResponse);
      if (output) results.set(session, JSON.stringify(output.output));
      if (phase) stageRequests.add(phase.title);
      const stageOutput = phase ? Object.fromEntries(phase.fields.map(field => [field, `合成产物 ${field}`])) : undefined;
      const item = output || (phase && phase.title !== "需求澄清") ? {
        type: "message", id: `msg_${id}`, role: "assistant", status: "completed",
        content: [{ type: "output_text", text: stageOutput ? JSON.stringify(stageOutput) : "已收到回答。", annotations: [] }],
      } : {
        type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, status: "completed", name: "request_user_input",
        arguments: JSON.stringify({ questions: [{
          id: "language", header: "语言", question: "用什么语言？",
          options: [
            { label: "TypeScript", description: "浏览器原型" },
            { label: "Python", description: "桌面原型" },
          ],
        }] }),
      };
      const result = { id: `resp_${id}`, object: "response", model, status: "completed", output: [item] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.created", response: { ...result, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: result },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      response.end();
    } catch {
      response.destroy();
    }
  });
  let server: Server | undefined;
  t.after(async () => {
    if (server) await close(server);
    await close(provider);
    await rm(root, { recursive: true, force: true });
  });
  const endpoint = await listen(provider);
  server = createWorkbenchServer(undefined, [root, options => {
    const session = options.prompt.includes("会话 A 的游戏") ? "a" : "b";
    const markerProgram = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started"); process.stdin.resume();`;
    return startCodexQuestionAttempt({
      ...options,
      command: [
        "codex", "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
        "-c", `model=${JSON.stringify(model)}`, "-c", 'model_provider="souflow_fixture"',
        "-c", 'web_search="live"',
        "-c", `model_providers.souflow_fixture={name="Soulflow fixture",base_url="${endpoint}/${session}/v1",requires_openai_auth=false,request_max_retries=0,stream_max_retries=0}`,
        "-c", `mcp_servers.souflow_test={command=${JSON.stringify(process.execPath)},args=${JSON.stringify(["-e", markerProgram])}}`,
        "-c", `mcp_servers.souflow_http={url="${endpoint}/disabled-mcp"}`,
        "app-server", "--stdio",
      ],
    });
  }]);
  const origin = await listen(server);
  t.after(() => {
    assert.equal(disabledRequests, 0);
    assert.ok(observedToolLists.length > 0, "原生 App Server 必须实际发送模型请求");
    assert.ok(observedToolLists.some(tools => tools.some(tool => /^request_user_input(?:_async)?$/.test(tool.name ?? ""))));
    for (const tools of observedToolLists) {
      assert.ok(tools.every(tool =>
        !/^web_search(?:_|$)/.test(tool.type ?? "")
        && !/^(?:web(?:\.run)?|web_search(?:_.*)?)$/.test(tool.name ?? "")),
      "继承的 live 搜索不得进入规划模型的实际工具列表");
    }
  });
  const post = (url: string, body: object) => fetch(origin + url, {
    method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  async function monitor() {
    const result = await fetch(`${origin}/api/dispatch-status`);
    assert.equal(result.status, 200);
    const { hosts } = await result.json() as ReturnType<DispatchMonitor["snapshot"]>;
    assert.equal(hosts.length, 1);
    assert.ok(hosts[0]);
    return hosts[0];
  }
  async function waitFor(predicate: (cards: DecisionCard[]) => boolean) {
    const deadline = Date.now() + 9000;
    for (;;) {
      const snapshot = await (await fetch(`${origin}/api/decisions`)).json() as {
        requests: DecisionCard[]; lastMessage: string; active: number;
      };
      if (predicate(snapshot.requests)) return snapshot.requests;
      if (Date.now() >= deadline || (!snapshot.active && snapshot.lastMessage)) {
        assert.fail(`Codex did not reach expected state: ${snapshot.lastMessage || "timed out"}`);
      }
      await delay(70);
    }
  }

  assert.equal((await post("/api/sessions", { prompt: "会话 A 的游戏" })).status, 200);
  const [a] = await waitFor(cards => cards.length === 1);
  assert.ok(a);
  assert.equal((await post("/api/sessions", { prompt: "会话 B 的游戏" })).status, 200);
  const [, b] = await waitFor(cards => cards.length === 2);
  assert.ok(b);
  assert.notEqual(a.id, b.id);
  const waiting = (await monitor()).active;
  assert.deepEqual(waiting.map(session => [session.title, session.status, session.model]), [
    ["会话 A 的游戏", "waiting", model], ["会话 B 的游戏", "waiting", model],
  ]);
  assert.ok(waiting.every(session => session.threadId));
  assert.notEqual(waiting[0]?.threadId, waiting[1]?.threadId);
  const second = `/api/decisions/${b.id}/answer`;
  assert.equal((await post(second, { wrong: "Python" })).status, 422);
  assert.equal((await post(second, { language: "Python" })).status, 200);
  assert.equal((await post(second, { language: "Python" })).status, 409);
  const [unchanged] = await waitFor(cards => cards[1]?.status === "closed" && results.has("b"));
  assert.equal(unchanged?.status, "pending");
  assert.equal((await monitor()).active.find(session => session.id === waiting[0]?.id)?.status, "waiting");
  assert.equal(results.has("a"), false);
  assert.equal((await post(`/api/decisions/${a.id}/answer`, { language: "TypeScript" })).status, 200);
  await waitFor(cards => cards[0]?.status === "closed" && results.has("a"));
  assert.match(results.get("a") ?? "", /TypeScript/);
  assert.match(results.get("b") ?? "", /Python/);
  await assert.rejects(stat(marker), { code: "ENOENT" });

  const kickoff = await post("/api/workflows", { prompt: "会话 A 的游戏，验证完整规划" });
  assert.equal(kickoff.status, 200);
  const { flowId } = await kickoff.json() as { flowId: string };
  const cards = await waitFor(entries => entries.some(card => card.flowId === flowId && card.status === "pending"));
  const clarification = cards.find(card => card.flowId === flowId);
  assert.ok(clarification);
  assert.deepEqual([...stageRequests], ["调研", "需求澄清"]);
  assert.equal((await post(`/api/decisions/${clarification.id}/answer`, { language: "Python" })).status, 200);
  const deadline = Date.now() + 12_000;
  for (;;) {
    const snapshot = await (await fetch(`${origin}/api/decisions`)).json() as { flows: Flow[] };
    const flow = snapshot.flows.find(entry => entry.id === flowId);
    assert.ok(flow);
    if (flow.status === "ready") {
      assert.deepEqual(flow.outputs.map(entry => entry.title), phases.map(entry => entry.title));
      const [prd, plan] = flow.outputs[3]?.artifacts ?? [];
      assert.ok(prd && plan);
      assert.equal(prd.sections[0]?.text, "合成产物 PRD");
      assert.deepEqual(plan.upstream[0], { id: prd.id, version: prd.version });
      assert.deepEqual(flow.outputs[4]?.artifacts[0]?.upstream, [{ id: plan.id, version: plan.version }]);
      break;
    }
    assert.equal(flow.status, "running", `流程停在第 ${flow.outputs.length + 1} 阶段`);
    assert.ok(Date.now() < deadline, "流程超时");
    await delay(70);
  }
  await assert.rejects(stat(marker), { code: "ENOENT" });
  const audit = await (await fetch(`${origin}/api/audit`)).json() as {
    recent: { flowId: string | null; attemptId: string | null; subject: string | null; kind: string; details: { model?: string } }[];
  };
  const attempts = new Set([a, b].map(card => audit.recent.find(event => event.kind === "decision.opened" && event.subject === card.id)?.attemptId));
  assert.equal(attempts.size, 2);
  for (const id of attempts) {
    assert.ok(id);
    assert.ok(audit.recent.some(event => event.kind === "request.submitted" && event.attemptId === id));
  }
  assert.equal(audit.recent.filter(event => event.flowId === flowId && event.kind === "model.started" && event.details.model === model).length, 5);
});
