import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../src/audit/store.mts";
import type { StoredFlow } from "../../src/planning/conversation/state.mts";
import { prepareDirectPlan } from "../../src/planning/conversation/phase-io.mts";
import { admissionDigest, storedFlowField } from "../../src/planning/conversation/checkpoint.mts";
import { sha256Hex } from "../../src/integrity/sha256.mts";
import { planningDigest } from "../../src/planning/tickets/quality/packet.mts";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { frozenNavigationFixture } from "./fixtures/navigation.mts";
import { promisify } from "node:util";
import type { PlanningReference } from "../../src/connections/issue-tracker.mts";
import { freezePlanningSources, frozenPlanningInput } from "../../src/workbench/frozen-planning-sources.mts";
import { createConversationFlows, makePhasePrompt, phases } from "../../src/planning/conversation/flow.mts";
import { readRelatedIssues, snapshotIssueCandidates } from "../../src/planning/project-context.mts";
import { createWorkbenchProjectContext } from "../../src/workbench/project-sources.mts";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";

const directRequest = ["请开发订单查询", "开发目标：查询指定订单并返回订单状态", "允许修改：src/orders.mts",
  "验收条件：", "AC-1：查询存在的订单 → 返回订单状态", "AC-2：查询不存在的订单 → 返回未找到"].join("\n");

for (const [description, prompt, expected] of [
  ["完整原始请求直接保留正文及逐项验收", directRequest, "direct"],
  ["业务状态不等于范围缺失", directRequest.replace("指定订单", "待确认订单"), "direct"],
  ["缺少操作预期继续原规划", directRequest.replace(" → 返回订单状态", ""), "full"],
  ["明确深入规划保留完整阶段", `请深入规划。\n${directRequest}`, "full"],
  ["只调研不进入开发准备", `本轮只调研。\n${directRequest}`, "research-only"],
  ["明确收回开发范围不得绕过调研", directRequest.replace("开发目标：", "本轮只讨论需求。\n开发目标："), "research-only"],
  ["同句转折限制不能直达", directRequest.replace("请开发订单查询", "请开发订单查询，但本轮只讨论需求。"), "research-only"],
  ["转折连接词不能打破限制", directRequest.replace("请开发订单查询", "请开发订单查询，但是本轮只讨论需求。"), "research-only"],
  ["描述开始开发过早不撤回限制", directRequest.replace("开发目标：", "本轮只讨论需求。现在开始开发为时过早。\n开发目标："), "research-only"],
  ["描述具体开发对象过早不撤回限制", directRequest.replace("开发目标：", "本轮只讨论需求。现在开始开发订单查询为时过早。\n开发目标："), "research-only"],
  ["描述完整规划过早不撤回限制", directRequest.replace("开发目标：", "本轮只讨论需求。现在开始完整规划为时过早。\n开发目标："), "research-only"],
  ["尚未付款是业务对象，不是暂缓开发", directRequest.replace("开发目标：", "本轮只讨论需求。现在开始开发尚未付款订单查询。\n开发目标："), "direct"],
  ["列表里的独立限制不能直达", directRequest.replace("开发目标：", "- 本轮只讨论需求。\n开发目标："), "research-only"],
  ["描述开发尚早不撤回限制", directRequest.replace("开发目标：", "本轮只讨论需求。现在开发为时过早。\n开发目标："), "research-only"],
  ["讨论加暂缓不能直接交付", directRequest.replace("开发目标：", "先讨论方案，暂时不要开发。\n开发目标："), "research-only"],
  ["引用中的开发指令不触发原文复用", directRequest.split("\n").map(line => `> ${line}`).join("\n"), "full"],
  ["示例中的开发指令不触发原文复用", `示例：\n${directRequest}`, "full"],
  ["否定开发指令不触发原文复用", directRequest.replace("请开发", "不要开发"), "full"],
  ["同句否定", directRequest.replace("订单查询", "订单查询，但不要实际开发"), "full"],
  ...["开发示例：", "开发样例：", "开发举例：", "请开发订单查询，本轮不开发", "请开发订单查询，但先别开发",
    "请开发订单查询，本轮不要修改代码", "请开发订单查询，本轮不做开发", "开发订单查询是否可行？"].map(first =>
    [first, directRequest.replace("请开发订单查询", first), "full"] as const),
  ["保留引号内的按钮名称", directRequest.replace("订单查询", "订单查询，按钮名称为「先调研」"), "direct"],
  ["范围排除不是撤回", directRequest.replace("验收条件：", "不做什么：不要开发支付功能\n验收条件："), "direct"],
  ["验收输入不是撤回", directRequest.replace("查询存在的订单", "提交‘不要实际开发’的输入"), "direct"],
  ["同句示例", directRequest.replace("订单查询", "订单查询，这只是测试示例"), "full"],
  ["请求示例不等于用户委托", directRequest.replace("请开发订单查询", "开发请求示例，仅供参考"), "full"],
  ["后续明确取消开发", directRequest.replace("订单查询", "订单查询\n本轮不要开发"), "full"],
  ["要求先调研", directRequest.replace("订单查询", "订单查询，但需要先调研"), "full"],
  ["变更授权边界", directRequest.replace("查询指定订单并返回订单状态", "修改订单查看权限"), "full"],
  ["引号中的只调研不改变本轮开发意图", directRequest.replace("订单查询", "订单查询，按钮名称为「只调研」"), "direct"],
  ["验收反例不改变开发意图", directRequest.replace("查询存在的订单", "对照信息不足、深入规划或只调研的请求"), "direct"],
  ["范围和目标可以交换次序", directRequest.replace(/(开发目标：.+)\n(允许修改：.+)/u, "$2\n$1"), "direct"],
  ["重复验收编号退回原规划", directRequest.replace("AC-2", "AC-1"), "full"],
] as const) {
  test(`[AC-1] [Issue #562] ${description}`, async t => {
    const audit = openActivityStore();
    t.after(() => audit.close());
    const counts = { phases: 0, research: 0, evaluation: 0, preparation: 0 };
    const offer = Object.assign(() => { counts.preparation++; return true; }, { directTarget: () => ({}) });
    const workflow: ReturnType<typeof createConversationFlows> = createConversationFlows(async (flow, phase) => {
      counts.phases++;
      const attempt = workflow.claimAdmission(flow.id);
      assert.ok(attempt && workflow.confirmAdmissionStart(flow.id, attempt));
      const values = phase.fields.map(field => `已有资料 ${field}`);
      if (phase.title === "调研") {
        counts.research++;
        return [...values, JSON.stringify({ intent: "implementation", risk: "unknown", reason: "缺少范围资料" })];
      }
      return values;
    }, 1, audit.record, async () => ({ planText: "项目计划", evidence: {
      repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read", repo: "a/b" },
    } }), audit.checkpoint<StoredFlow>("flows"), offer, undefined, {
      async readSources() { counts.evaluation++; return {}; },
      async evaluate() { return { receipt: {}, failed: true, run: { kind: "controlled", model: null, budget: null,
        elapsedMs: null, timeoutMs: null, usage: null, cost: null } }; },
    });
    workflow.openQueue(() => true);
    t.after(() => workflow.closeQueue());
    const admitted = workflow.admit(prompt, "member", randomUUID());
    assert.equal(admitted.status, 202);
    await setImmediate();
    await workflow.settled();
    const [flow] = workflow.list();
    assert.ok(flow);
    assert.equal(flow.status, "ready");
    if (expected === "direct") {
      assert.deepEqual(counts, { phases: 0, research: 0, evaluation: 0, preparation: 1 });
      assert.equal(flow.planning, undefined);
      assert.equal(flow.direct?.revision, "a".repeat(40));
      assert.equal(flow.direct?.repo, "a/b");
      assert.deepEqual(flow.direct?.material?.validation.map(row => row.criterion), ["AC-1", "AC-2"]);
      const documents = flow.outputs.flatMap(output => output.artifacts);
      assert.deepEqual(documents.map(item => item.kind), ["requirements", "development-plan"]);
      assert.equal(documents[1]?.sections[0]?.text, prompt);
      assert.ok(planningDigest(flow));
      assert.equal(audit.readFlowHistory(flow.id).filter(row => row.kind === "phase.started").length, 0);
    } else {
      assert.equal(flow.direct, undefined);
      assert.equal(flow.planning?.route, expected);
      assert.equal(counts.research, 1);
      assert.equal(counts.phases, expected === "research-only" ? 1 : phases.length);
      assert.equal(counts.preparation, expected === "research-only" ? 0 : 1);
      if (expected === "research-only") assert.deepEqual(flow.outputs.flatMap(output => output.artifacts.map(item => item.kind)), ["research"]);
    }
    t.diagnostic(JSON.stringify(counts));
  });
}

test("[Issue #657] 旧版直达检查点保留完整历史，重开不得重新提出交付", t => {
  const audit = openActivityStore();
  t.after(() => audit.close());
  const store = audit.checkpoint<StoredFlow>("flows");
  const id = randomUUID();
  const prompt = directRequest.replace("开发目标：", "本轮只讨论需求。\n开发目标：");
  const planText = "项目计划";
  // 用原版仍使用的纯派生函数生成历史格式，不经过新版入口。
  const legacy: StoredFlow["flow"] = { id, source: { id: `${id}/request`, kind: "request", version: 1, upstream: [] },
    requestedBy: "member", prompt, title: "请开发订单查询", status: "ready", outputs: [],
    project: { plan: { status: "read" }, github: { status: "read", repo: "a/b" },
      repository: { revision: "a".repeat(40), commits: [] } } };
  const prepared = prepareDirectPlan(legacy, sha256Hex(planText));
  assert.ok(prepared);
  const saved: StoredFlow = { flow: { ...legacy, ...prepared }, planText,
    admission: { memberId: "member", requestId: randomUUID(), promptSha256: admissionDigest(prompt) } };
  assert.equal(storedFlowField(saved, { area: "flows", id, version: 1 }), undefined);
  assert.ok(store.save(id, saved, { kind: "flow.finished", flowId: id, details: { status: "ready" } }));
  let offers = 0;
  const restored = createConversationFlows(async () => { throw Error("不重新执行"); }, 1, undefined, undefined, store,
    () => { offers++; return true; });
  const [flow] = restored.list();
  assert.ok(flow);
  assert.deepEqual(flow, saved.flow);
  restored.reopenReady();
  assert.equal(restored.retryIssueSelection(flow), false);
  assert.equal(offers, 0);
  assert.deepEqual(store.load(storedFlowField), [saved]);
});

test("[AC-1] [Issue #562] 非正式入口即使材料完整也沿用原阶段", async () => {
  let calls = 0;
  const workflow = createConversationFlows(async (_flow, phase) => {
    calls++;
    return phase.fields.map(field => `原流程 ${field}`);
  }, 1, undefined, async () => ({ planText: "计划", evidence: { plan: { status: "read" },
    github: { status: "read", repo: "a/b" }, repository: { revision: "a".repeat(40), commits: [] } } }),
  undefined, Object.assign(() => true, { directTarget: () => ({}) }));
  const flow = workflow.begin(directRequest, "member");
  assert.ok(flow);
  await workflow.settled();
  assert.equal(flow.direct, undefined);
  assert.equal(calls, phases.length);
});

test("先读明确前置和已关闭的关联工单，保持候选边界与来源版本", async () => {
  const issue = (number: number, body: string, state = "OPEN", assignees: string[] = []) => ({
    number, title: `工单 ${number}`, state, assignees, body, pulls: [], url: `https://github.com/a/b/issues/${number}`,
  });
  const candidates = [issue(67, "依赖 #64\n- 依赖：#66\n相关 #72\n见 PR #77 与 [#88](https://github.com/elsewhere/other/issues/88)")];
  const committedPlan = "已有试用 https://github.com/a/b/issues/72。还需核对 #90。";
  const observed: number[] = [];
  let closedBody = "关闭前交付说明";
  const tracker = { repo: "a/b", async read(number: number) {
    observed.push(number);
    if (number === 90) throw Error("未能读取");
    return issue(number, number === 64 ? closedBody : `来源 ${number}`, number === 64 || number === 66 ? "CLOSED" : "OPEN", number === 72 ? ["member"] : []);
  } };
  const related = await readRelatedIssues(tracker, candidates, committedPlan);
  assert.deepEqual(observed, [64, 66, 72, 90]);
  assert.deepEqual(related.issues.map(row => [row.number, row.status]), [[64, "read"], [66, "read"], [72, "read"], [90, "unavailable"]]);
  observed.length = 0;
  await readRelatedIssues({ ...tracker, remoteRepo: "organization/renamed" }, [],
    "依赖：https://github.com/a/b/issues/64、https://github.com/organization/renamed/issues/66、https://github.com/other/repo/issues/68");
  assert.deepEqual(observed, [64, 66]);
  observed.length = 0;
  await readRelatedIssues(tracker, [issue(67, "> 依赖 #43\n> 关联 Issue #42\n> 原交付 PR #44\n\n前置工单：#64")]);
  assert.deepEqual(observed, [64, 43, 42]);
  const [closed, , assigned] = related.issues;
  assert.ok(closed?.status === "read" && assigned?.status === "read");
  assert.equal(closed.state, "CLOSED");
  assert.equal(assigned.assigned, true);
  assert.match(closed.source.revision ?? "", /^[a-f0-9]{64}$/);
  assert.deepEqual(snapshotIssueCandidates(candidates).map(row => row.number), [67]);
  assert.equal(related.omissions, undefined);
  closedBody = "修订后的交付说明";
  const [updated] = (await readRelatedIssues(tracker, [], "依赖 #64")).issues;
  assert.ok(updated?.status === "read");
  assert.notEqual(updated.source.revision, closed.source.revision);
  assert.equal(closed.source.body, "关闭前交付说明");
  const many = await readRelatedIssues(tracker, [], Array.from({ length: 10 }, (_, index) => `关联 #${index + 101}`).join("\n"));
  assert.equal(many.issues.length, 8);
  assert.deepEqual(many.omissions, { count: 2, examples: [109, 110] });
});

test("续推规划能读取冻结的 Issue 正文与截断信号，正文在传入前脱敏", async () => {
  const issues = [{ number: 47, title: "设备直连", body: "范围：真实心跳与回执。\n密码: example-password\n" + "续".repeat(3100),
    state: "OPEN" as const, url: "https://github.com/a/b/issues/47", assignees: [], pulls: [] }];
  const candidates = snapshotIssueCandidates(issues);
  const prompts: string[] = [];
  const service = createConversationFlows(async (flow, phase, targets) => {
    prompts.push(makePhasePrompt(flow, phase, targets));
    return phase.fields.map(field => `示例 ${field}`);
  }, 1, undefined, async () => ({ evidence: {
    plan: { status: "read" }, github: { status: "read" }, issueCandidates: candidates,
  } }));
  service.begin("继续推进 souflow 首版开发");
  await service.settled();
  assert.equal(prompts.length, phases.length);
  for (const prompt of prompts) {
    assert.match(prompt, /真实心跳与回执/);
    assert.match(prompt, /"truncated":true/);
    assert.doesNotMatch(prompt, /example-password/);
  }
});

test("冻结混合 GitHub 引用时保留真实类型，PR 不占用 Issue 候选", async () => {
  const issue = (number: number) => ({ number, title: `工单 ${number}`, state: "CLOSED" as const,
    assignees: [], body: `工单依据 ${number}`, pulls: [], url: `https://github.com/a/b/issues/${number}` });
  const candidates = [{ ...issue(67), body: "依赖 #64\n相关 #60、#61、#62、#75、#76、#55\n[他仓 PR](https://github.com/other/repo/pull/15)" }];
  const texts = "已验 PR #42 与 [旧 PR](https://github.com/a/b/pull/80)。相关 #47、#43、#44、#78、#66、#99。";
  const observed: number[][] = [];
  let head = "a".repeat(40);
  const tracker = { repo: "a/b", read: async () => assert.fail("混合引用应使用连接层类型查询"),
    async readPlanningReferences(numbers: readonly number[]) {
      observed.push([...numbers]);
      const rows = new Map<number, PlanningReference>();
      for (const number of numbers) {
        if ([60, 61, 62, 75, 76, 42, 78, 80].includes(number)) {
          rows.set(number, { number, kind: "pull", title: "旧 PR", body: "真实交付正文\n密码: example-password",
            state: "MERGED", head, mergeCommit: "b".repeat(40) });
        } else if (number !== 99) rows.set(number, { ...issue(number), kind: "issue", assigned: false });
      }
      return rows;
    },
  };
  const result = await readRelatedIssues(tracker, candidates, texts);
  assert.equal(observed.length, 1);
  assert.equal(observed[0]?.[0], 64);
  assert.equal(observed[0]?.length, 15);
  assert.ok(!observed[0]?.includes(15) && !observed[0]?.includes(67));
  assert.equal(result.issues.find(row => row.number === 55)?.status, "read");
  assert.equal(result.issues.find(row => row.number === 99)?.status, "unavailable");
  assert.equal(result.issues.some(row => row.number === 60), false);
  const pr = result.pullRequests.find(row => row.number === 60);
  assert.ok(pr);
  assert.equal(pr.mergeCommit, "b".repeat(40));
  assert.match(pr.source.body ?? "", /真实交付正文/);
  assert.doesNotMatch(pr.source.body ?? "", /example-password/);
  assert.deepEqual(snapshotIssueCandidates(candidates).map(item => item.number), [67]);
  assert.equal(result.omissions, undefined);
  head = "c".repeat(40);
  const reread = await readRelatedIssues(tracker, candidates, texts);
  assert.notEqual(reread.pullRequests.find(row => row.number === 60)?.source.revision, pr.source.revision);
});

const exec = promisify(execFile);

test("规划只接收固定提交的只读正文，编辑工作区与旧版本恢复均有边界", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-frozen-planning-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  await git("init", "-q");
  await mkdir(join(repo, "src", "other"), { recursive: true });
  await writeFile(join(repo, "src/entry.mts"), "export const visible = 'approved-source';\n密码: example-password\n");
  await writeFile(join(repo, "src/route.mts"), "export const route = 'a';\n");
  await writeFile(join(repo, "src/other/route.mts"), "export const route = 'b';\n");
  await writeFile(join(repo, "src/.local.mts"), "do not use");
  await symlink("entry.mts", join(repo, "src/linked.mts"));
  await git("add", "src");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const revision = await git("rev-parse", "HEAD");
  const planningSources = await freezePlanningSources(repo, revision,
    ["entry.mts 和 route.mts", "src/missing.mts\nsrc/linked.mts\nsrc/.local.mts\nsrc/route.mts"], 3);
  assert.ok(planningSources);
  assert.deepEqual(planningSources.files.map(item => [item.path, item.status]),
    [["src/entry.mts", "read"], ["src/missing.mts", "unavailable"], ["src/linked.mts", "unavailable"]]);
  assert.equal(planningSources.omitted, 1);
  await writeFile(join(repo, "src/entry.mts"), "export const visible = 'new-head';");
  await git("add", "src/entry.mts");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "new");
  await writeFile(join(repo, "src/entry.mts"), "export const visible = 'dirty-workspace';");
  const evidence = { repository: { revision, commits: [] }, plan: { status: "read" as const },
    github: { status: "read" as const }, planningSources };
  const input = await frozenPlanningInput(repo, evidence);
  assert.match(input ?? "", /approved-source/);
  assert.doesNotMatch(input ?? "", /new-head|dirty-workspace|example-password/);
  const sent: (string | undefined)[] = [];
  const inbox = createCodexInbox(repo, { limit: 1, answerMaxLength: 100, startAttempt(options) {
    sent.push(options.untrustedContext);
    assert.doesNotMatch(options.prompt, /approved-source/);
    return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, "样例"]))) };
  } });
  const service = createConversationFlows(inbox.runPhase, 1, undefined, async () => ({ evidence }));
  service.begin("更新 entry.mts");
  await service.settled();
  assert.equal(service.list()[0]?.status, "ready");
  assert.deepEqual(sent, Array(phases.length).fill(input));
  assert.doesNotMatch(JSON.stringify(service.list()), /approved-source|example-password/);
  const invalid = structuredClone(evidence);
  const file = invalid.planningSources.files[0];
  assert.ok(file?.status === "read");
  file.sha256 = "0".repeat(64);
  await assert.rejects(frozenPlanningInput(repo, invalid), /固定规划源码资料已不可读/);
  const { planningSources: _unused, ...legacy } = evidence;
  assert.equal(await frozenPlanningInput(repo, legacy), undefined);
});

async function orderRepository(t: TestContext) {
  return frozenNavigationFixture(t, {
    "tests/orders.test.mts": [
      'import { check as duplicate } from "../src/noise.mts";',
      'import { check as verify } from "../src/service.mts";',
      'test("订单额度", () => verify());',
    ].join("\n"),
    "src/noise.mts": "export function check() { return false; }",
    "src/service.mts": 'import { allowed as apply } from "./public.mts";\nexport function check() { return apply(); }',
    "src/public.mts": 'export { rule as allowed } from "./limit.mts";',
    "src/limit.mts": "export function rule() { return true; }",
  }, ["src/noise.mts"]);
}

const orderQuery = { question: "orders 订单额度如何判定" };

test("[Issue #500] 命中用例实际调用的别名优先于只在名称中匹配的预览入口", async t => {
  const { repo, git, commit } = await orderRepository(t);
  await writeFile(join(repo, "src/orders-preview.mts"), "export const preview = true;");
  await commit("Add unrelated preview");
  const revision = await git("rev-parse", "HEAD");
  const selection = await freezePlanningSources(repo, revision, [], 2, orderQuery);
  assert.ok(selection);
  assert.deepEqual(selection.files.map(file => file.path), ["tests/orders.test.mts", "src/service.mts"]);
});

test("[Issue #500] 默认运行时绑定与具名类型混合导入仍能跟进实现", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    "tests/orders.test.mts": [
      'import run, { type Opt } from "../src/rules.mts";',
      'test("订单额度", () => run());',
    ].join("\n"),
    "src/rules.mts": "export type Opt = { count: number }; export default function run() { return true; }",
    "src/orders-preview.mts": "export const preview = true;",
  }, ["src/rules.mts"]);
  const selection = await freezePlanningSources(repo, evidence.repository.revision, [], 2, orderQuery);
  assert.ok(selection);
  assert.deepEqual(selection.files.map(file => file.path), ["tests/orders.test.mts", "src/rules.mts"]);
  assert.ok(selection.files.every(file => file.status === "read"));
});

test("[Issue #500] 目录中常见的通用词不压过具体业务词", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    "tests/project.test.mts": 'test("project invoice", () => {});',
    "src/a-project.mts": "export const first = true;",
    "src/b-project.mts": "export const second = true;",
    "src/c-project.mts": "export const third = true;",
    "src/z-invoice.mts": "export const allowed = true;",
  }, ["src/a-project.mts"]);
  const selection = await freezePlanningSources(repo, evidence.repository.revision, [], 2,
    { question: "project invoice" });
  assert.ok(selection);
  assert.deepEqual(selection.files.map(file => file.path), ["tests/project.test.mts", "src/z-invoice.mts"]);
});

test("[Issue #500] 命中测试中的公共 helpers 不挤掉业务入口和同目录条件依赖", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    "tests/orders.test.mts": [
      'import { setup, cleanup, fixture } from "../src/helpers.mts";',
      'import { orderAllowed } from "../src/order-flow.mts";',
      'test("订单额度", () => { setup(); orderAllowed(fixture()); cleanup(); });',
    ].join("\n"),
    "src/helpers.mts": "export function setup() {} export function cleanup() {} export function fixture() { return 1; }",
    "src/order-flow.mts": [
      'import type { Metadata } from "./metadata.mts";',
      'import { orderPolicy } from "./order-policy.mts";',
      'export function orderAllowed(count: number, metadata?: Metadata) { if (!orderPolicy(count)) return false; return true; }',
    ].join("\n"),
    "src/order-policy.mts": "export function orderPolicy(count: number) { return count < 5; }",
    "src/order-preview.mts": "export function orderPreview() { return true; }",
    "src/metadata.mts": "export type Metadata = { version: number };",
  }, ["src/helpers.mts"]);
  for (const priority of [[], ["src/order-flow.mts"]]) {
    const selection = await freezePlanningSources(repo, evidence.repository.revision, ["src/helpers.mts"], 3,
      { ...orderQuery, priority });
    assert.ok(selection);
    assert.deepEqual(new Set(selection.files.filter(file => file.status === "read").map(file => file.path)),
      new Set(["tests/orders.test.mts", "src/order-flow.mts", "src/order-policy.mts"]));
    assert.equal(selection.files.length, 3);
    const packet = await frozenPlanningInput(repo, { ...evidence, planningSources: selection });
    assert.ok(packet);
    assert.equal(JSON.parse(packet).revision, evidence.repository.revision);
    assert.ok(selection.omitted > 0);
  }
});

test("[Issue #500] 条件依赖优先于无关同目录入口，纯类型导入不作为调用线索", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    "tests/orders.test.mts": 'test("订单额度", () => {});',
    "src/order-flow.mts": [
      'import { type OrderDetails } from "./details.mts";',
      'import { orderReport } from "./report.mts";',
      'import { orderPolicy } from "./policy.mts";',
      'export function orderAllowed(count: number, details?: OrderDetails) { orderReport(); if (!orderPolicy(count)) return false; return true; }',
    ].join("\n"),
    "src/details.mts": "export type OrderDetails = { version: number };",
    "src/policy.mts": "export function orderPolicy(count: number) { return count < 5; }",
    "src/report.mts": "export function orderReport() { return true; }",
    "src/order-preview.mts": "export function orderPreview() { return true; }",
  }, ["src/order-flow.mts"]);
  const selection = await freezePlanningSources(repo, evidence.repository.revision, [], 3,
    { ...orderQuery, priority: ["src/order-flow.mts"] });
  assert.ok(selection);
  assert.deepEqual(selection.files.map(file => file.path),
    ["src/order-flow.mts", "tests/orders.test.mts", "src/policy.mts"]);
  assert.ok(selection.files.every(file => file.status === "read"));
});

const budgetFiles = {
  "tests/report.test.mts": 'test("report", () => {});',
  "src/report.mts": [
    'import { reportBudget } from "./report-budget.mts";',
    'import type { Estimate } from "./estimate.mts";',
    'import { limit as ceiling } from "./policy.mts";',
    'import { unused } from "./unused.mts";',
    'export function calculateReport(reportBudget: number): Estimate { return ceiling + reportBudget; }',
    'export function other() { return reportBudget; }',
  ].join("\n"),
  "src/report-budget.mts": "export const reportBudget = 99;",
  "src/estimate.mts": "export type Estimate = number;",
  "src/unused.mts": "export const unused = 3;",
  "src/policy.mts": "export const limit = 2;",
};

test("[Issue #544] [AC-1] 点名函数时优先其实际引用的别名，排除同名参数、类型和无关导入", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, budgetFiles);
  const selected = await freezePlanningSources(repo, evidence.repository.revision, [], 3, {
    priority: ["tests/report.test.mts", "src/report.mts"], question: "calculateReport 的 report budget 如何计算？",
  });
  assert.deepEqual(selected?.files.map(file => file.path), ["tests/report.test.mts", "src/report.mts", "src/policy.mts"]);
});

test("[Issue #544] [AC-1] 同时指定计算结果时沿解构和别名追到取值规则，不优先无关日志", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    ...budgetFiles,
    "src/report.mts": [
      'import { reportBudget } from "./report-budget.mts";',
      'import { limit as config } from "./policy.mts";',
      'export const calculateReport = () => { const { max } = config; const bytes = 2 * max; console.log(reportBudget); return bytes; };',
    ].join("\n"),
    "src/policy.mts": "export const limit = { max: 2 };",
  });
  const selected = await freezePlanningSources(repo, evidence.repository.revision, [], 3, {
    priority: ["tests/report.test.mts", "src/report.mts"], question: "请查calculateReport的 report budget 里bytes如何计算？",
  });
  assert.deepEqual(selected?.files.map(file => file.path), ["tests/report.test.mts", "src/report.mts", "src/policy.mts"]);
});

test("[Issue #544] [AC-1] 保留默认参数的规则，未调用的嵌套函数与外部包不抢占名额", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    ...budgetFiles,
    "src/report.mts": [
      'import { reportBudget } from "./report-budget.mts";',
      'import { limit as ceiling } from "./policy.mts";',
      'import { basename } from "node:path";',
      'export function calculateReport(limit = ceiling) {',
      '  function other() { return reportBudget; }',
      '  const bytes = basename("a"); return [limit, bytes];',
      '}',
    ].join("\n"),
  });
  const priority = ["tests/report.test.mts", "src/report.mts"];
  for (const question of ["calculateReport 的 report budget", "calculateReport 的 report budget 与 bytes"]) {
    const selected = await freezePlanningSources(repo, evidence.repository.revision, [], 3, { question, priority });
    assert.deepEqual(selected?.files.map(file => file.path), [...priority, "src/policy.mts"]);
  }
});

test("[Issue #544] [AC-2] 点名不替换指定资料，不越过文件和字节上限，未点名沿用原排序", async t => {
  const { repo, evidence, commit } = await frozenNavigationFixture(t, budgetFiles);
  const { revision } = evidence.repository;
  await writeFile(join(repo, "src/policy.mts"), "export const limit = 999;");
  await commit("Change current policy");
  const priority = ["tests/report.test.mts", "src/report.mts"];
  const question = "calculateReport 的 report budget 如何计算？";
  const read = (text: string, extra: string[] = []) =>
    freezePlanningSources(repo, revision, [], 3, { question: text, priority: [...priority, ...extra] });
  assert.deepEqual((await read("recalculateReport 的 report budget 如何计算？"))?.files.map(f => f.path),
    [...priority, "src/report-budget.mts"]);
  assert.deepEqual((await read(question, ["src/unused.mts"]))?.files.map(f => f.path), [...priority, "src/unused.mts"]);
  const selection = await read(question);
  assert.ok(selection && selection.files.length === 3);
  const frozen = { ...evidence, planningSources: selection };
  const packet = await frozenPlanningInput(repo, frozen);
  assert.ok(packet);
  assert.equal(JSON.parse(packet).files["src/policy.mts"], budgetFiles["src/policy.mts"]);
  await assert.rejects(frozenPlanningInput(repo, frozen, { maxBytes: 1 }), /字节预算/);
});

test("[AC-1] [Issue #500] 无路径时按测试用例、调用方和转导出补查固定版本", async t => {
  const { repo, evidence, commit } = await orderRepository(t);
  const { revision } = evidence.repository;
  await writeFile(join(repo, "src/limit.mts"), "throw Error('new-head');");
  await commit("Move branch");
  const selection = await freezePlanningSources(repo, revision, [], 4, orderQuery);
  assert.ok(selection);
  assert.deepEqual(selection.files.map(item => item.path),
    ["tests/orders.test.mts", "src/service.mts", "src/public.mts", "src/limit.mts"]);
  assert.ok(selection.files.every(item => item.status === "read" && item.reason));
  assert.equal(selection.omitted, 1);
  assert.ok("gaps" in selection && selection.gaps?.some(gap => gap.paths?.includes("src/noise.mts")));
  const packet = await frozenPlanningInput(repo, { ...evidence, planningSources: selection });
  assert.ok(packet);
  assert.doesNotMatch(packet, /new-head/);
  const { revision: actual, definitionNavigation } = JSON.parse(packet);
  assert.equal(actual, revision);
  assert.deepEqual(definitionNavigation.map((entry: { call: unknown; definition: unknown }) => [entry.call, entry.definition]), [
    [{ path: "tests/orders.test.mts", line: 3 }, { path: "src/service.mts", line: 2 }],
    [{ path: "src/service.mts", line: 2 }, { path: "src/limit.mts", line: 1 }],
  ]);
});

test("[AC-2] [Issue #500] 上层入口与无关材料共享名额，缺失、越界和取消都不能放宽读取", async t => {
  const { repo, evidence } = await orderRepository(t);
  const { revision } = evidence.repository;
  const selection = await freezePlanningSources(repo, revision, ["src/noise.mts"], 3,
    { ...orderQuery, priority: ["src/service.mts", "src/missing.mts", "../other.mts"] });
  assert.ok(selection);
  assert.deepEqual(selection.files.map(item => [item.path, item.status]), [
    ["src/service.mts", "read"], ["src/missing.mts", "unavailable"], ["tests/orders.test.mts", "read"],
  ]);
  assert.ok(selection.omitted > 0);
  const current = { ...evidence, planningSources: selection };
  const packet = await frozenPlanningInput(repo, current);
  assert.ok(packet);
  assert.deepEqual(Object.keys(JSON.parse(packet).files), ["src/service.mts", "tests/orders.test.mts"]);
  await assert.rejects(frozenPlanningInput(repo, current, { maxBytes: 1 }), /字节预算/);
  await assert.rejects(freezePlanningSources(repo, revision, [], 3, { ...orderQuery, signal: AbortSignal.abort() }),
    { name: "AbortError" });
  await assert.rejects(freezePlanningSources(repo, revision, [], 1, {
    question: "src/missing.mts", signal: AbortSignal.timeout(0),
  }), { name: "TimeoutError" });
});

test("[AC-3] [Issue #500] 在同一版本下复现旧流程、自动查找、指定及干扰路径的选材差异", async t => {
  const { repo, evidence } = await orderRepository(t);
  const first = async (query?: typeof orderQuery & { priority?: string[] }) =>
    (await freezePlanningSources(repo, evidence.repository.revision, ["src/noise.mts"], 2, query))?.files.map(item => item.path);
  assert.deepEqual(await first(), ["src/noise.mts"]);
  assert.deepEqual(await first(orderQuery), ["tests/orders.test.mts", "src/service.mts"]);
  assert.deepEqual(await first({ ...orderQuery, priority: ["src/limit.mts"] }), ["src/limit.mts", "tests/orders.test.mts"]);
  assert.deepEqual(await first({ ...orderQuery, priority: ["src/noise.mts"] }), ["src/noise.mts", "tests/orders.test.mts"]);
});

test("[AC-4] [Issue #500] 无历史资料也能查找，仓外与隐藏路径不进入输入", async t => {
  const { repo, evidence } = await orderRepository(t);
  const selection = await freezePlanningSources(repo, evidence.repository.revision, ["../vault/src/note.mts", "src/.private.mts"],
    5, orderQuery);
  assert.ok(selection);
  assert.equal(selection.files[0]?.path, "tests/orders.test.mts");
  assert.doesNotMatch(JSON.stringify(selection), /vault|private|note\.mts|订单额度/);
});

test("[AC-1] [Issue #479] 冻结测试按实际绑定定位直接调用、别名及具名转导出", async t => {
  const calls = "tests/calls.test.mts";
  const firstInManifest = "tests/z-first.test.mts";
  const one = "src/one.mts";
  const two = "src/two.mts";
  const { repo, evidence, original } = await frozenNavigationFixture(t, {
    [firstInManifest]: 'import { choose } from "../src/one.mts";\nchoose();\n',
    [calls]: [
      'import { choose, separate as alias } from "../src/one.mjs";',
      'import { choose as other } from "../src/two.mts";',
      'import { forwarded as delegated } from "../src/forward.mts";',
      'import { loop } from "../src/loop-a.mts";',
      'import { ambiguous } from "../src/ambiguous.mts";',
      'import { absent } from "../src/one.mjs";',
      'import { phantom } from "../src/missing.mts";',
      "choose(); choose();",
      "alias();",
      "other();",
      "delegated();",
      "{ const choose = () => 0; choose(); }",
      "loop(); ambiguous(); absent(); phantom();",
    ].join("\n") + "\n",
    [one]: "export function choose() { return 1; }\nexport const separate = () => 2;\n",
    [two]: "// 同名实现\nexport function choose() { return 3; }\n",
    "src/forward.mts": 'export { choose as forwarded } from "./two.mts";\n',
    "src/loop-a.mts": 'export { loop } from "./loop-b.mts";\n',
    "src/loop-b.mts": 'export { loop } from "./loop-a.mts";\n',
    "src/ambiguous.mts": 'export { choose as ambiguous } from "./one.mts";\nexport { choose as ambiguous } from "./two.mts";\n',
  });
  const { default: compiler } = await import("typescript");
  assert.match(compiler.version, /^\d+\.\d+\.\d+/);
  const input = await frozenPlanningInput(repo, evidence);
  assert.ok(input);
  const { definitionNavigation, ...base } = JSON.parse(input) as typeof original & {
    definitionNavigation: { symbol: string; call: { path: string; line: number };
      definition: { path: string; line: number }; reason: string }[];
  };
  assert.deepEqual(base, original);
  assert.ok(Array.isArray(definitionNavigation));
  assert.deepEqual(definitionNavigation.map(({ symbol, call, definition }) => [symbol, call, definition]), [
    ["choose", { path: firstInManifest, line: 2 }, { path: one, line: 1 }],
    ["choose", { path: calls, line: 8 }, { path: one, line: 1 }],
    ["alias", { path: calls, line: 9 }, { path: one, line: 2 }],
    ["other", { path: calls, line: 10 }, { path: two, line: 2 }],
    ["delegated", { path: calls, line: 11 }, { path: two, line: 2 }],
  ]);
  for (const entry of definitionNavigation) {
    assert.ok(base.files[entry.call.path]?.split("\n")[entry.call.line - 1]?.includes(`${entry.symbol}(`));
    assert.match(base.files[entry.definition.path]?.split("\n")[entry.definition.line - 1] ?? "", /^export /);
    assert.match(entry.reason, /相对导入.*唯一函数实现/);
  }
  assert.match(definitionNavigation[2]?.reason ?? "", /one\.mjs 的 separate/);
  assert.match(definitionNavigation[4]?.reason ?? "", /forward\.mts 的 forwarded.*具名导出/);
  t.diagnostic(`TypeScript ${compiler.version}，整包 ${Buffer.byteLength(input)} 字节`);
});

test("[AC-1] [Issue #479] 跳过重复转导出、诊断被抑制和同名扩展名冲突，保留无歧义调用", async t => {
  const calls = "tests/calls.test.mts";
  const duplicate = 'export { choose } from "./one.mts";\nexport { choose } from "./two.mts";\n';
  const { repo, evidence, original } = await frozenNavigationFixture(t, {
    [calls]: [
      'import { choose as duplicate } from "../src/barrel.mjs";',
      'import { choose as suppressed } from "../src/suppressed.mts";',
      'import { choose as conflict } from "../src/dual.mjs";',
      'import { choose as direct } from "../src/one.mts";',
      "duplicate(); suppressed(); conflict(); direct();",
    ].join("\n"),
    "src/barrel.mjs": duplicate,
    "src/suppressed.mts": `// @ts-nocheck\n${duplicate}`,
    "src/one.mts": "export function choose() { return 1; }\n",
    "src/two.mts": "export function choose() { return 2; }\n",
    "src/dual.mjs": "export const unrelated = 3;\n",
    "src/dual.mts": "export function choose() { return 4; }\n",
  });
  const input = await frozenPlanningInput(repo, evidence);
  assert.ok(input);
  const { definitionNavigation, ...base } = JSON.parse(input);
  assert.deepEqual(base, original);
  assert.deepEqual(definitionNavigation.map((entry: { symbol: string }) => entry.symbol), ["direct"]);
});

test("[AC-1] [Issue #479] 编译器缺失时返回完整冻结原包", async t => {
  const { repo, evidence, original } = await frozenNavigationFixture(t, {
    "tests/calls.test.mts": 'import { choose } from "../src/one.mts";\nchoose();\n',
    "src/one.mts": "export function choose() { return 1; }\n",
  });
  let attempted = false;
  const input = await frozenPlanningInput(repo, evidence, { async loadCompiler() {
    attempted = true;
    throw Object.assign(Error("TypeScript unavailable"), { code: "ERR_MODULE_NOT_FOUND" });
  } });
  assert.equal(attempted, true);
  assert.equal(input, JSON.stringify(original));
});

test("[AC-2] [Issue #479] 切换分支和工作树修改不影响冻结定位，清单外定义无法进入导航", async t => {
  const calls = "tests/calls.test.mts";
  const target = "src/target.mts";
  const barrel = "src/barrel.mts";
  const outside = "src/outside.mts";
  const { repo, git, commit, evidence, original } = await frozenNavigationFixture(t, {
    [calls]: [
      'import { exported as run } from "../src/barrel.mts";',
      'import { choose as outside } from "../src/outside.mts";',
      "run(); outside();",
    ].join("\n") + "\n",
    [target]: "export function choose() { return '固定实现'; }\n",
    [barrel]: 'export { choose as exported } from "./target.mts";\n',
    [outside]: "export function choose() { return '清单外实现'; }\n",
  }, [calls, target, barrel]);
  const before = await frozenPlanningInput(repo, evidence);
  assert.ok(before);
  const { definitionNavigation, ...base } = JSON.parse(before);
  assert.deepEqual(base, original);
  assert.deepEqual(definitionNavigation, [{ symbol: "run", call: { path: calls, line: 3 },
    definition: { path: target, line: 1 }, reason: "相对导入 ../src/barrel.mts 的 exported，沿具名导出，定位到唯一函数实现。" }]);
  await git("switch", "-c", "updated-planning-fixture");
  await writeFile(join(repo, target), "// 新提交移动实现\nexport function choose() { return 2; }\n");
  await commit("Move implementation in new revision");
  await writeFile(join(repo, barrel), 'export { choose as exported } from "./outside.mts";\n');
  await writeFile(join(repo, calls), "// 未提交改动移除调用\n");
  assert.equal(await frozenPlanningInput(repo, evidence), before);

  const invalid = structuredClone(evidence);
  const source = invalid.planningSources.files.find(file => file.path === target);
  assert.ok(source?.status === "read");
  source.sha256 = "0".repeat(64);
  await assert.rejects(frozenPlanningInput(repo, invalid, { async loadCompiler() {
    assert.fail("摘要失败时不应加载编译器");
  } }), /固定规划源码资料已不可读/);
  const { planningSources: _unused, ...legacy } = evidence;
  assert.equal(await frozenPlanningInput(repo, legacy), undefined);
  t.diagnostic(`读取 ${Object.keys(base.files).join("、")}，整包 ${Buffer.byteLength(before)} 字节，错误摘要已拒绝`);
});

test("[AC-2] [Issue #479] 按中文和转义内容序列化后的整包字节数保留原资料", async t => {
  const { repo, evidence, original } = await frozenNavigationFixture(t, {
    "tests/calls.test.mts": 'import { choose } from "../src/one.mts";\nchoose();\n',
    "src/one.mts": 'export function choose() { return "中文\\\\路径\\"引号"; }\n',
  });
  const input = await frozenPlanningInput(repo, evidence);
  assert.ok(input);
  assert.equal(JSON.parse(input).definitionNavigation?.length, 1);
  const base = JSON.stringify(original);
  const baseBytes = Buffer.byteLength(base);
  const fullBytes = Buffer.byteLength(input);
  assert.ok(baseBytes > base.length);
  assert.ok(fullBytes > baseBytes + 1);
  assert.equal(await frozenPlanningInput(repo, evidence, { maxBytes: fullBytes }), input);
  assert.equal(await frozenPlanningInput(repo, evidence, { maxBytes: fullBytes - 1 }), base);
  assert.equal(await frozenPlanningInput(repo, evidence, { maxBytes: baseBytes }), base);
  await assert.rejects(frozenPlanningInput(repo, evidence, { maxBytes: baseBytes - 1 }), /固定规划源码资料超过输入字节预算/);
  t.diagnostic(`原包 ${baseBytes} 字节，含定位 ${fullBytes} 字节，原包超限一字节时已拒绝`);
});

test("continuing a project binds every stage to the same committed plan, with unavailable sources explicit", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-project-context-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  await git("init", "-q");
  await mkdir(join(repo, "docs"));
  await mkdir(join(repo, "document"));
  const originalPlan = "\uFEFF已跟踪的首版计划\n";
  // 隔离检查不一定带有仓库历史。把本轮实际计划原样写入夹具，交给工作台的 Git 读取入口判定。
  const selfPlan = "docs/requirements-workflow.md";
  const planBytes = await readFile(new URL(`../../${selfPlan}`, import.meta.url));
  await writeFile(join(repo, selfPlan), planBytes);
  const plans = [
    ["docs/plan.md", originalPlan],
    ["document/development_standards.md", "跨仓开发规范\n"],
    ["README.md", "根目录的阶段计划\n"],
    ["document/开发 规范.v2.MD", "补充开发规范\n"],
  ] as const;
  for (const [planPath, text] of plans) {
    await writeFile(join(repo, planPath), text);
  }
  await symlink("plan.md", join(repo, "docs/link.md"));
  await git("add", "docs", "document", "README.md");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "Track first-release plan");
  await git("remote", "add", "origin", "https://github.com/example/other.git");
  const revision = await git("rev-parse", "HEAD");
  const digest = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
  await t.test("[AC-1] [AC-2] [Issue #475] 自开发计划可从固定提交完整读取并绑定原文摘要", async () => {
    await writeFile(join(repo, selfPlan), "未提交的计划");
    const { evidence, planText } = await createWorkbenchProjectContext(repo, { planPath: selfPlan })();
    assert.equal(evidence.repository?.revision, revision);
    assert.equal(evidence.plan.status, "read", "工作台无法读取自开发计划，请核对文件大小、编码和路径");
    assert.equal(evidence.plan.sha256, digest(planBytes));
    assert.ok(planText?.trim());
    assert.equal(planText, planBytes.toString("utf8"));
  });
  for (const [planPath, committedText] of plans) {
    await writeFile(join(repo, planPath), "本机未提交的改动");
    const { evidence, planText } = await createWorkbenchProjectContext(repo, { planPath })();
    assert.equal(evidence.repository?.revision, revision, planPath);
    assert.equal(planText, committedText, planPath);
    assert.deepEqual(evidence.plan, { status: "read", path: planPath, sha256: digest(committedText) });
  }
  const reader = createWorkbenchProjectContext(repo, { planPath: "docs/plan.md", githubRepo: "example/project" });
  let captures = 0;
  const prompts: string[] = [];
  const flows = createConversationFlows(async (flow, phase, targets, planText) => {
    prompts.push(makePhasePrompt(flow, phase, targets, planText));
    return phase.fields.map(field => `说明 ${field}`);
  }, 1, undefined, () => {
    captures++;
    return reader();
  });
  const flow = flows.begin("继续推进 souflow 开发");
  assert.ok(flow);
  await flows.settled();
  assert.equal(flow.status, "ready");
  assert.equal(captures, 1);
  const readPlan = async (commit: string) => (await exec("git", ["-C", repo, "show", `${commit}:docs/plan.md`], { encoding: "buffer" })).stdout;
  assert.deepEqual(await readPlan(revision), Buffer.from(originalPlan));
  assert.deepEqual(flow.project?.plan, {
    status: "read", path: "docs/plan.md", sha256: digest(await readPlan(revision)),
  });
  assert.notEqual(flow.project?.plan.sha256, digest(originalPlan.trim()));
  assert.equal(flow.project?.repository?.revision, revision);
  assert.equal(flow.project?.repository?.commits[0]?.subject, "Track first-release plan");
  assert.equal(flow.project?.github.status, "unavailable");
  assert.equal(prompts.length, phases.length);
  for (const prompt of prompts) {
    assert.match(prompt, /已跟踪的首版计划/);
    assert.ok(prompt.includes(revision));
    assert.doesNotMatch(prompt, /本机未提交的改动/);
  }
  assert.doesNotMatch(JSON.stringify(flow), /已跟踪的首版计划/);
  const linked = await createWorkbenchProjectContext(repo, { planPath: "docs/link.md" })();
  assert.deepEqual(linked.evidence.plan, { status: "unavailable", path: "docs/link.md", readFailure: "unreadable" });
  assert.equal(linked.planText, undefined);
  const invalidPaths = [
    "", "/docs/plan.md", "C:/docs/plan.md", "docs\\plan.md", "docs//plan.md", "docs/plan.md/",
    "docs/./plan.md", "docs/../README.md", ".hidden/plan.md", "document/.hidden/plan.md", "docs/.plan.md",
    "docs/plan.txt", "docs/plan\0.md", "docs/*.md", ":(glob)docs/plan.md",
  ];
  for (const planPath of invalidPaths) {
    assert.throws(() => createWorkbenchProjectContext(repo, { planPath }), /相对 Markdown 路径/, JSON.stringify(planPath));
  }

  await t.test("只读取匹配 origin 的 PR，异常响应保留已冻结的本地计划", async () => {
    await git("remote", "set-url", "origin", "https://github.com/example/project.git");
    const bin = join(repo, "fixture-bin");
    await mkdir(bin);
    await writeFile(join(bin, "gh"), `#!/usr/bin/env node
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
assert.deepEqual(process.argv.slice(2), ["pr", "list", "--repo", "github.com/example/project", "--state", "all", "--limit", "8", "--json", "number,state,title"]);
assert.equal(process.env.GH_PROMPT_DISABLED, "1");
process.stdout.write(readFileSync("fixture-pulls.json"));
`, { mode: 0o700 });
    const originalPath = process.env.PATH;
    process.env.PATH = [bin, originalPath].filter(Boolean).join(delimiter);
    const pulls = join(repo, "fixture-pulls.json");
    try {
      await writeFile(pulls, JSON.stringify([{ number: 31, state: "MERGED", title: "已合并\n的改动" }]));
      assert.deepEqual((await reader()).evidence.github, {
        status: "read", repo: "example/project",
        pullRequests: [{ number: 31, state: "MERGED", title: "已合并 的改动", url: "https://github.com/example/project/pull/31" }],
      });
      await writeFile(pulls, JSON.stringify([{ number: 31, state: "UNKNOWN", title: "无法识别" }]));
      const fallback = await reader();
      assert.equal(fallback.evidence.github.status, "unavailable");
      assert.equal(fallback.evidence.repository?.revision, revision);
      assert.equal(fallback.planText, originalPlan);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  const gitPlanReader = createWorkbenchProjectContext(repo, { planPath: "docs/plan.md" });
  const revisedPlan = "二版阶段计划\n密码: example-password\n";
  await writeFile(join(repo, "docs/plan.md"), revisedPlan);
  await git("add", "docs/plan.md");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "Track revised plan");
  const second = await gitPlanReader();
  const revisedRevision = await git("rev-parse", "HEAD");
  assert.equal(second.evidence.repository?.revision, revisedRevision);
  assert.equal(second.evidence.plan.sha256, digest(await readPlan(revisedRevision)));
  assert.notEqual(second.evidence.plan.sha256, flow.project?.plan.sha256);
  assert.equal(flow.project?.plan.sha256, digest(originalPlan));
  assert.doesNotMatch(second.planText ?? "", /example-password/);
  assert.notEqual(second.evidence.plan.sha256, digest(second.planText ?? ""));

  const unreadablePlans = [
    ["docs/plan.md", Buffer.from([0xff, 0x0a]), "unreadable"],
    ["document/nul.md", "计划\0正文", "unreadable"],
    ["document/empty.md", "   ", "unreadable"],
    ["document/long.md", "长".repeat(16001), "too-long"],
    ["document/large.md", "x".repeat(65537), "too-long"],
  ] as const;
  for (const [planPath, content] of unreadablePlans) {
    await writeFile(join(repo, planPath), content);
    await git("add", planPath);
  }
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "Track unreadable plan fixtures");
  await t.test("[Issue #483] [AC-1] 固定版本只返回可确认的失败类型", async () => {
    for (const [planPath, , readFailure] of [...unreadablePlans, ["document/missing.md", "", "missing"] as const]) {
      const unreadable = await createWorkbenchProjectContext(repo, { planPath })();
      assert.deepEqual(unreadable.evidence.plan, { status: "unavailable", path: planPath, readFailure });
      assert.equal(unreadable.planText, undefined, planPath);
    }
  });
});
