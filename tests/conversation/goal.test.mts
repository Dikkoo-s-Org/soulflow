import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../src/audit/store.mts";
import { createConversationFlows, currentDevelopmentPlan, currentGitHubBasis } from "../../src/planning/conversation/flow.mts";
import type { StoredFlow } from "../../src/planning/conversation/state.mts";
import { acceptanceCriteria } from "../../src/planning/tickets/quality/acceptance.mts";
import { planningDigest } from "../../src/planning/tickets/quality/packet.mts";
import { prepareGoal } from "../../src/planning/conversation/goal.mts";
import { planningPath } from "../../src/planning/conversation/phases.mts";
import { admissionDigest, storedFlowField } from "../../src/planning/conversation/checkpoint.mts";
import { createGitHubSelector } from "../../src/planning/github-selection.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { storedProposalField } from "../../src/workbench/conversation/proposal.mts";
import { qualityReviewOutput } from "../fixtures/planning-quality.mts";
import { publicationTracker } from "./fixtures/publication-tracker.mts";

const checks = [
  { source: "请修改订单列表，空列表显示暂无订单。", procedure: "打开空列表", expected: "显示暂无订单" },
  { source: "有订单时仍显示订单号。", procedure: "打开非空列表", expected: "显示订单号" },
];
const prompt = checks.map(row => row.source).join("");
const decision = { intent: "implementation", risk: "low", permission: "unchanged", dependency: "clear",
  technology: "settled", gap: "none", basis: "request", issue: null, reason: "原话已给出两个场景", checks };
const revision = "a".repeat(40);

async function prepare(t: TestContext, change: Record<string, unknown> = {}, request = prompt, formal = true) {
  const audit = openActivityStore();
  const store = audit.checkpoint<StoredFlow>("flows");
  t.after(() => audit.close());
  const calls: string[] = [];
  let offered = 0;
  let evaluations = 0;
  const offer = Object.assign(() => { offered++; return true; }, { directTarget: () => ({}), handlesTickets: () => formal });
  const workflow: ReturnType<typeof createConversationFlows> = createConversationFlows(async (flow, phase) => {
    const attempt = workflow.claimAdmission(flow.id);
    assert.ok(attempt && workflow.confirmAdmissionStart(flow.id, attempt));
    calls.push(phase.title);
    const values = phase.fields.map(field => field === "目标与范围" ? request : field === "验收条件"
      ? "AC-1 打开空列表，显示暂无订单\nAC-2 打开非空列表，显示订单号" : `已有资料 ${field}`);
    return phase.title === "调研" ? [...values, JSON.stringify({ ...decision, ...change })] : values;
  }, 1, audit.record, async () => ({ planText: "项目计划", evidence: {
    repository: { revision, commits: [] }, plan: { status: "read" }, github: { status: "read", repo: "a/b" },
  } }), store, offer, undefined, {
    readSources: async () => { evaluations++; return {}; },
    evaluate: async () => { throw Error("独立评价不可用"); },
  });
  workflow.openQueue(() => true);
  t.after(() => workflow.closeQueue());
  assert.equal(workflow.admit(request, "member", randomUUID()).status, 202);
  await setImmediate();
  await workflow.settled();
  const [flow] = workflow.list();
  assert.ok(flow);
  assert.equal(flow.status, "ready");
  return { flow, calls, offered, store, workflow, evaluations };
}

test("[#648 AC-1 AC-3] 正式开发只补目标和必要取舍，主动索要文档、调研及独立规划仍可用", async t => {
  const risk = { risk: "high", permission: "sensitive", checks: undefined };
  for (const [change, expected] of [[risk, ["research", "requirements", "technology"]],
    [{ checks: undefined }, ["research", "requirements"]]] as const) {
    const { flow, store, calls, evaluations } = await prepare(t, change);
    assert.equal(calls.length, 2);
    assert.equal(evaluations, 0);
    assert.deepEqual(flow.outputs.flatMap(o => o.artifacts.map(a => a.kind)), expected);
    assert.equal(currentDevelopmentPlan(flow), undefined);
    assert.equal(currentGitHubBasis(flow, "项目计划")?.kind, "requirements");
    assert.equal(currentGitHubBasis(flow, "其他计划"), undefined);
    assert.ok(planningDigest(flow));
    const [saved] = store.load(storedFlowField);
    assert.ok(saved);
    const row = { area: "flows", id: flow.id, version: 1 };
    for (const mutate of [
      (s: StoredFlow) => { s.planText = "变化"; },
      (s: StoredFlow) => { assert.ok(s.admission); s.admission.requestId = randomUUID(); },
      (s: StoredFlow) => { s.flow.discoveredIssue = { repo: "a/b", number: 42 }; },
      (s: StoredFlow) => { const section = s.flow.outputs[1]?.artifacts[0]?.sections[0]; assert.ok(section); section.text = "变化"; },
      (s: StoredFlow) => { assert.ok(s.flow.project); s.flow.project.github.repo = "a/c"; },
    ]) {
      const copy: StoredFlow = structuredClone(saved);
      mutate(copy);
      assert.ok(storedFlowField(copy, row));
      if (copy.flow.discoveredIssue) {
        assert.equal(currentGitHubBasis(copy.flow), undefined);
        assert.equal(planningDigest(copy.flow), undefined);
      }
    }
  }
  const deep = await prepare(t, risk, "请深入规划。"+prompt);
  assert.ok(currentDevelopmentPlan(deep.flow));
  assert.equal(deep.calls.includes("拆单"), false);
  assert.equal(deep.evaluations, 1);
  const research = await prepare(t, risk, "只调研。");
  assert.equal(research.evaluations, 1);
  assert.equal(research.offered, 0);
  assert.ok((await prepare(t, risk, prompt, false)).calls.includes("拆单"));
});

test("[Issue #625] [AC-1] 自足委托在首次调研形成验收，保留正式建单复核边界", async t => {
  const { flow, calls, offered } = await prepare(t);
  assert.deepEqual(calls, ["调研"]);
  assert.equal(offered, 1);
  assert.equal(flow.planning?.route, "goal");
  assert.equal(currentDevelopmentPlan(flow), undefined);
  assert.deepEqual(flow.outputs.flatMap(output => output.artifacts.map(item => item.kind)), ["research"]);
  assert.deepEqual(acceptanceCriteria(flow), checks.map(({ procedure, expected }, index) => ({
    id: `AC-${index + 1}`, text: `AC-${index + 1}：${procedure} → ${expected}`,
  })));
  assert.ok(planningDigest(flow));
});

test("[Issue #657] 旧版目标检查点仍可恢复，但只讨论请求不能重新选单", async t => {
  const { flow } = await prepare(t);
  assert.ok(flow.planning);
  const [first, second] = checks;
  assert.ok(first && second);
  const legacyChecks = [first, { ...second, source: second.source + "本轮只聊需求。" }];
  const legacyPrompt = legacyChecks.map(row => row.source).join("");
  const { goal: _previousGoal, mode: _mode, ...previous } = flow;
  const legacy = { ...previous, prompt: legacyPrompt,
    planning: { ...flow.planning, route: "simple" as const, steps: planningPath("simple", true) } };
  const prepared = prepareGoal(legacy, JSON.stringify({ ...decision, checks: legacyChecks }), "项目计划");
  assert.ok(prepared);
  const saved: StoredFlow = { flow: { ...legacy, ...prepared }, planText: "项目计划",
    admission: { memberId: "member", requestId: randomUUID(), promptSha256: admissionDigest(legacyPrompt) } };
  const audit = openActivityStore();
  t.after(() => audit.close());
  const store = audit.checkpoint<StoredFlow>("flows");
  assert.equal(storedFlowField(saved, { area: "flows", id: flow.id, version: 1 }), undefined);
  assert.ok(store.save(flow.id, saved, { kind: "flow.finished", flowId: flow.id, details: { status: "ready" } }));
  let offers = 0;
  const restored = createConversationFlows(async () => { throw Error("不重新执行"); }, 1, undefined, undefined, store,
    () => { offers++; return true; });
  const [restoredFlow] = restored.list();
  assert.ok(restoredFlow);
  assert.deepEqual(restoredFlow, saved.flow);
  restored.reopenReady();
  assert.equal(restored.retryIssueSelection(restoredFlow), false);
  assert.equal(offers, 0);
  assert.deepEqual(store.load(storedFlowField), [saved]);
});

test("[Issue #625] [AC-1] 语义和来源相同的委托不要求固定开头", async t => {
  for (const first of ["我希望订单列表在没有订单时显示暂无订单，", "把订单列表改一下，空列表显示暂无订单，"]) {
    const second = "有订单时仍显示订单号。";
    const { calls, flow } = await prepare(t, {
      checks: [{ ...checks[0], source: first }, { ...checks[1], source: second }],
    }, first + second);
    assert.deepEqual(calls, ["调研"]);
    assert.equal(flow.planning?.route, "goal");
  }
});

test("[Issue #625] [AC-2] 原文、操作、预期或精简条件不足时沿用原路径", async t => {
  for (const change of [
    { checks: undefined }, { checks: checks.slice(0, 1) }, { checks: [...checks].reverse() },
    { checks: [{ ...checks[0], source: prompt, paths: ["extra"] }] },
    { checks: [{ source: prompt, procedure: "查看", expected: "" }] },
    { checks: [{ source: prompt, procedure: "查看", expected: "越界\nAC-3" }] },
    { risk: "high" }, { permission: "sensitive" }, { dependency: "unknown" },
    { risk: "standard", gap: "clarify" }, { risk: "standard", technology: "compare" },
  ]) {
    const { flow, calls } = await prepare(t, change);
    assert.ok(calls.length > 1, JSON.stringify(change));
    assert.equal(flow.goal, undefined);
  }
  for (const prefix of ["只调研。", "只做规划。", "请深入规划。", "保留现有权限。", "示例：", "> ", "AC-5：", "本轮不要开发。"]) {
    const request = prefix + prompt;
    const { flow, offered } = await prepare(t, { checks: [{ ...checks[0], source: request }] }, request);
    assert.equal(flow.goal, undefined, prefix);
    if (prefix === "只调研。") assert.equal(offered, 0);
  }
  assert.equal((await prepare(t, {}, prompt, false)).flow.goal, undefined);
});

test("[Issue #625] [AC-3] 同一受理记录重启不重复调研，变更任一依据拒绝回读", async t => {
  const { flow, store, workflow } = await prepare(t);
  const [saved] = store.load(storedFlowField);
  assert.ok(saved?.admission && saved.flow.goal);
  const restored = createConversationFlows(async () => assert.fail(), 1, undefined, undefined, store);
  assert.deepEqual(restored.admit(prompt, "member", saved.admission.requestId), {
    status: 202, receipt: { flowId: flow.id, status: "ready" },
  });
  assert.equal(restored.list().length, 1);
  const row = { area: "flows", id: flow.id, version: 1 };
  for (const change of [
    (item: StoredFlow) => { item.planText += "修改"; },
    (item: StoredFlow) => { item.flow.prompt += "修改"; },
    (item: StoredFlow) => { assert.ok(item.flow.project?.repository); item.flow.project.repository.revision = "b".repeat(40); },
    ...[{ source: "伪造" }, { expected: "伪造" }, { criterion: "AC-3" }].map(fields => (item: StoredFlow) => {
      const first = item.flow.goal?.validation[0];
      assert.ok(first);
      Object.assign(first, fields);
    }),
    (item: StoredFlow) => { delete item.flow.goal; },
    (item: StoredFlow) => { delete item.flow.planning; },
  ]) {
    const changed = structuredClone(saved);
    change(changed);
    assert.ok(storedFlowField(changed, row));
  }
  assert.equal(workflow.replan(flow, { batchId: "original", findings: "需要核对其他场景" }, "member"), 200);
  await setImmediate();
  await workflow.settled();
  assert.equal(flow.goal, undefined);
  assert.equal(currentGitHubBasis(flow)?.kind, "requirements");
  assert.equal(currentDevelopmentPlan(flow), undefined);
  const previous = flow.planHistory?.find(item => item.kind === "requirements");
  const current = flow.outputs.flatMap(output => output.artifacts).find(item => item.kind === "requirements");
  assert.deepEqual(previous?.acceptanceIds, ["AC-1", "AC-2"]);
  assert.equal(current?.version, 2);
  assert.deepEqual(current?.replaces, { id: previous?.id, version: 1 });
  assert.equal(store.load(storedFlowField).length, 1);
});

for (const risk of ["standard", "high"]) test(`[Issue #625] [Issue #648] [AC-1] [AC-2] [AC-3] ${risk} 选单、源码与整批复核后仅待授权，重启不重复起草或转用旧卡`, async t => {
  const { flow } = await prepare(t, { risk });
  const validation = flow.goal?.validation ?? checks.map((row, i) => ({ ...row, criterion: `AC-${i+1}` }));
  assert.ok(validation?.[0]);
  const audit = openActivityStore();
  t.after(() => audit.close());
  const store = audit.checkpoint<IssueProposal>("proposals");
  const { tracker, writes } = publicationTracker(revision, revision, () => {});
  const calls: string[] = [];
  const path = "src/main.mts";
  const select = createGitHubSelector(".", { timeoutMs: 2000, newIssues: true },
    async () => [{ path, size: 30 }], async request => {
      calls.push("选单");
      assert.deepEqual(JSON.parse(request.untrustedContext).criteria, acceptanceCriteria(flow));
      return JSON.stringify({ intent: "new", issues: [] });
    });
  const forbidden = t.mock.fn(async () => assert.fail("授权前不能发布或开工"));
  const open = () => createConversationDelivery({ permits: actor => actor === "member", suggest: async () => [], progressClaim: () => undefined,
    claimApproved: forbidden }, store, select, async packet => {
    calls.push("整批");
    assert.deepEqual(packet.planning.documents.map(doc => doc.kind), risk === "standard"
      ? ["research", "requirements"] : ["research", "requirements", "technology"]);
    const output = qualityReviewOutput(packet);
    output.evidence.evidence = [{ ref: "requirements", quote: prompt }];
    return JSON.stringify(output);
  }, async () => ({ [path]: "冻结的订单列表入口" }), {
    connection: () => tracker, publish: forbidden,
    sourceReview: { concurrency: 1, async reviewer(packet) {
      calls.push("源码");
      assert.equal(packet.plan?.sections[0]?.text, prompt);
      return JSON.stringify({ status: "pass", summary: "核对空列表", evidence: [{ ref: `repo:${path}`, quote: "冻结的订单列表入口" }] });
    } },
    draft: async () => {
      calls.push("起草");
      return { batchAcceptance: [], tickets: [{ id: "T1", title: "修改订单列表", instructions: prompt, paths: [path],
        dependsOn: [], criteria: ["AC-1", "AC-2"], validation: validation.map(({ source, ...row }) => row),
        delivery: { outcome: "空列表显示暂无订单", priorityReason: "独立交付", prerequisites: [] } }] };
    },
  });
  const service = open();
  assert.equal(service.begin(flow, "另一份计划"), false);
  assert.ok(service.begin(flow, "项目计划"));
  await setImmediate();
  await service.close();
  const [proposal] = store.load(storedProposalField);
  assert.equal(proposal?.status, "pending", proposal?.error);
  assert.deepEqual(calls, ["选单", "起草", "源码", "整批"]);
  const restored = open();
  assert.equal(restored.begin(flow, "项目计划"), false);
  assert.equal(restored.cards([flow], "member").length, 1);
  const original = structuredClone(flow);
  if (flow.goal) validation[0].expected = "换掉验收";
  else flow.prompt = "换掉委托";
  assert.deepEqual(restored.cards([flow], "member"), []);
  assert.equal(await restored.answer(proposal.id, "member", {}, [flow]), 409);
  await restored.close();
  assert.equal(forbidden.mock.callCount(), 0);
  assert.deepEqual(writes, []);
  Object.assign(flow, original);
  // 模拟已授权、已发布批次的重启。只恢复版本，不能据此宣称整体验收已通过。
  assert.ok(store.save(proposal.id, { ...proposal, status: "submitted", approvedAt: Date.now(), published: [42] }));
  const submitted = open();
  const progress = submitted.statuses([flow], "member")[0];
  assert.equal(progress?.requirementsVersion, 1);
  assert.deepEqual(progress.criteria, ["AC-1", "AC-2"]);
  assert.equal(progress.goalReceipt, undefined);
  await submitted.close();
});
