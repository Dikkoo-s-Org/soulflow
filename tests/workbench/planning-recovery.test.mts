import { readWorkbenchPageScript } from "./fixtures/page.mts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import { openActivityStore } from "../../src/audit/store.mts";
import type { CodexAttemptEvent } from "../../src/execution/codex/attempt.mts";
import type { Flow } from "../../src/planning/conversation/flow.mts";
import { compareResearchConclusions, recordResearchHumanJudgment, researchReplaySample, researchReport } from "../../src/planning/conversation/research-evaluation.mts";
import type { ResearchConclusion, ResearchEvaluation, ResearchEvaluationInput, ResearchEvaluator, ResearchHumanJudgment, StoredFlow } from "../../src/planning/conversation/state.mts";
import type { DecisionCard } from "../../src/workbench/decisions/demo.mts";
import { start } from "./fixtures/demo.mts";
import { element } from "./fixtures/element.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { isStoredResearchEvaluation } from "../../src/planning/conversation/research-evaluation.mts";
import { createConversationFlows } from "../../src/planning/conversation/flow.mts";
import { freezePlanningSources, frozenPlanningInput } from "../../src/workbench/frozen-planning-sources.mts";
import type { DeliveryTracker } from "../../src/connections/issue-tracker.mts";
import type { BatchEvidence } from "../../src/planning/conversation/state.mts";
import { currentDevelopmentPlan } from "../../src/planning/conversation/flow.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { makeIssue } from "../conversation/fixtures/batch.mts";
import { openPublicationWorkbench } from "../conversation/fixtures/environment.mts";
import { sha256Hex } from "../../src/integrity/sha256.mts";
import { readGitHubSelection } from "../../src/planning/github-selection.mts";
import { storedFlowField } from "../../src/planning/conversation/checkpoint.mts";
import { prepareDirectPlan } from "../../src/planning/conversation/phase-io.mts";

test("[AC-3] [Issue #513] 真实 HTTP 按结论等待、补证逐项批准，重启保留历史且重复请求不扩大认领", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-task-evidence-http-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const database = join(root, "activity.sqlite");
  const template = await readyQualityFlow("按已有工单实现功能并核对资料。");
  const revision = "a".repeat(40);
  const sourceText = "原始资料否定待核实结论。";
  const project = { plan: { status: "unconfigured" as const }, github: { status: "read" as const, repo: "a/b" },
    repository: { revision, commits: [] }, planningSources: { omitted: 0, files: [{ path: "docs/reference.md", status: "read" as const,
      bytes: Buffer.byteLength(sourceText), sha256: sha256Hex(sourceText) }] } };
  const issues = new Map([1, 2, 3].map(number => [number, makeIssue(number)]));
  const assigned: number[] = [];
  const started: number[] = [];
  let beforeStart: (() => Promise<void>) | undefined;
  let afterReservation: (() => Promise<void>) | undefined;
  const evaluator: ResearchEvaluator = { async readSources() { return { "docs/reference.md": sourceText }; }, async evaluate(input) {
    const receipt = recoveryResearchReceipt(input);
    const conclusion = present(receipt.conclusions[0]);
    const supplement = input.report.sections[1]?.text.includes("补充证据已验证");
    conclusion.judgment = supplement ? "supported" : "refuted";
    conclusion.reason = supplement ? "新增材料支持原句。" : "原材料反驳原句。";
    conclusion.followUp = "补齐原句的直接证据。";
    conclusion.evidence = conclusion.evidence.map(evidence => ({ ...evidence, relation: supplement ? "supports" : "refutes" }));
    return { receipt, run: recoveryResearchRun };
  } };
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "member", candidates: async () => [...issues.values()],
    async read(number) { return structuredClone(present(issues.get(number))); },
    async assign(number, login) { assigned.push(number); present(issues.get(number)).assignees = [login]; },
    delivery: { async checkout() { return assert.fail("受控启动替身不检出"); },
      async publish({ issue, head }) {
        const pull = { number: 100 + issue, head, baseName: "main", state: "MERGED", mergeCommit: revision,
          url: `https://github.com/a/b/pull/${100 + issue}` };
        present(issues.get(issue)).pulls.push(pull);
        return pull;
      },
      async find(_branch, _head, number) { return [...issues.values()].flatMap(issue => issue.pulls).find(pull => pull.number === number); },
    },
  };
  let activity = openActivityStore(database);
  let service!: ReturnType<typeof createConversationDelivery>;
  let workflow!: ReturnType<typeof createConversationFlows>;
  let dispatcher!: ReturnType<typeof createIssueDispatch>;
  let http!: Awaited<ReturnType<typeof openPublicationWorkbench>>;
  const authorization = `Basic ${Buffer.from(`member:${randomUUID()}`).toString("base64")}`;
  const open = async () => {
    workflow = createConversationFlows(async (flow, phase) => {
      const admission = workflow.claimAdmission(flow.id);
      assert.ok(admission && workflow.confirmAdmissionStart(flow.id, admission));
      const sections = template.outputs.find(output => output.title === phase.title)?.artifacts.flatMap(artifact => artifact.sections) ?? [];
      return phase.fields.map(field => sections.find(section => section.title === field)?.text ?? "固定结论原句。");
    }, 1, activity.record, async () => ({ evidence: project }), activity.checkpoint<StoredFlow>("flows"), undefined, undefined, evaluator);
    workflow.openQueue(() => true);
    dispatcher = createIssueDispatch(tracker, activity.checkpoint<Claim>("claims"), async () => assert.fail("不进入只读核验"),
      () => true, 3, new Map([["member", tracker]]), { specs: new Map(), conversation: true, requireQuality: true, executionMode: "local", pollMs: 60_000,
        reviewScopeCurrent: claim => !!service.reviewScope(claim, workflow.list().find(flow => flow.id === claim.approval?.flowId)),
        async prepare(input, connected, signal) {
          await input.revalidateWorker?.(signal);
          if (input.number === 1) assert.equal(input.startGuard, undefined);
          else assert.ok(input.startGuard);
          const id = sha256Hex(`fixture-start:${input.number}`);
          await beforeStart?.();
          input.startGuard?.reserve(id);
          await afterReservation?.();
          started.push(input.number);
          input.startGuard?.confirm(id, `thread-${input.number}`);
          connected(`thread-${input.number}`);
          return { workspace: root, branch: input.branch, base: "main", head: revision };
        } });
    service = createConversationDelivery(dispatcher, activity.checkpoint<IssueProposal>("proposals"), async (_flow, _plan, candidates) => readGitHubSelection(JSON.stringify({ issues: [1, 2, 3].map(number => ({
      number, reason: "实施获批范围。", instructions: "按要求验证行为。", files: [`src/task${number}.mts`], sourcePaths: [],
      dependsOn: number === 3 ? [2] : [], criteria: ["AC-1"], validation,
    })) }), candidates, new Set([1, 2, 3].map(number => `src/task${number}.mts`)), ["AC-1"]),
    passingQualityReview, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, "冻结源码"])));
    http = await openPublicationWorkbench({ activity, workflow, authorization, issuePlanning: service, dispatcher });
  };
  const close = async () => { await http.close(); workflow.closeQueue(); await workflow.settled(); await service.close(); await dispatcher.close(); activity.close(); };
  await open();
  t.after(async () => { await close(); });
  const admitted = await http.request("/api/workflows", { prompt: template.prompt, requestId: randomUUID() });
  assert.equal(admitted.status, 202);
  const flowId = (await admitted.json() as { flowId: string }).flowId;
  await workflow.settled();
  let flow = present(workflow.list().find(item => item.id === flowId));
  assert.equal(flow.status, "ready");
  assert.ok(service.begin(flow, "核对三个已有工单。"));
  for (let count = 0; count < 100 && !service.cards([flow], "member").length; count++) await delay(10);
  const card = present(service.cards([flow], "member")[0]);
  assert.equal(card.questions[1]?.id, "taskReferences");
  assert.equal((await http.request(`/api/decisions/${card.id}/answer`,
    { authorization: "授权执行并开草稿 PR", taskReferences: "0\n1" })).status, 422);
  const plan = present(currentDevelopmentPlan(flow));
  const report = present(flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "research"));
  const conclusion = present(report.researchEvaluation?.conclusions[0]);
  assert.equal(conclusion.judgment, "refuted");
  const reference = { reportId: report.id, reportVersion: report.version, reportSha256: researchReport(report).sha256, conclusionId: conclusion.id };
  const endpoint = `/api/workflows/${flowId}/task-evidence`;
  const request = (body: object) => http.request(endpoint, { batchId: card.id, version: plan.version, ...body });
  const read = async () => {
    const response = await request({ operation: "read" });
    assert.equal(response.status, 200);
    return (await response.json() as { taskEvidence: BatchEvidence }).taskEvidence;
  };
  const bindings = [1, 2, 3].map(number => ({ task: String(number), dependsOn: number === 3 ? ["2"] : [], conclusions: number === 2 ? [reference] : [] }));
  assert.equal((await request({ revision: 0, operation: "bind", bindings })).status, 200);
  let evidence = await read();
  const original = structuredClone(present(evidence.history.at(-1)));
  assert.deepEqual(original.tasks.map(task => [task.task, task.status, task.criteria]), [["1", "ready", ["AC-1"]], ["2", "waiting", ["AC-1"]], ["3", "waiting", ["AC-1"]]]);
  assert.deepEqual(present(original.tasks[1]).waits[0]?.via, ["2"]);
  assert.deepEqual(present(original.tasks[2]).waits[0]?.via, ["3", "2"]);
  assert.ok(present(original.tasks[1]).waits[0]?.reason && present(original.tasks[2]).waits[0]?.followUp);
  assert.equal((await request({ revision: 0, operation: "bind", bindings })).status, 409);
  const answer = { authorization: "授权执行并开草稿 PR", evidenceRevision: 1 };
  assert.equal(service.cards([flow], "member")[0]?.questions[1]?.options[0]?.label, "1");
  assert.equal((await http.request(`/api/decisions/${card.id}/answer`, { ...answer, evidenceRevision: 0 })).status, 409);
  assert.equal((await http.request(`/api/decisions/${card.id}/answer`, answer)).status, 200);
  await dispatcher.refresh();
  assert.deepEqual(assigned, [1]);
  assert.deepEqual(started, [1]);
  assert.equal((await http.request(`/api/decisions/${card.id}/answer`, answer)).status, 409);
  const beforeRestart = await read();
  const progress = () => service.statuses([flow], "member")[0]?.progress;
  assert.equal(progress()?.[0]?.session, "thread-1");
  assert.deepEqual(progress()?.slice(1).map(row => row.stage), ["等待补证", "等待补证"]);
  assert.deepEqual(service.statuses([flow], "other"), []);
  const originalOutputs = structuredClone(flow.outputs);
  assert.equal(beforeRestart.history.at(-1)?.revision, 2);
  await close();
  activity = openActivityStore(database);
  await open();
  flow = present(workflow.list().find(item => item.id === flowId));
  assert.deepEqual(await read(), beforeRestart);
  assert.equal(progress()?.[2]?.stage, "等待补证");
  assert.deepEqual(flow.outputs, originalOutputs);
  const supplement = { revision: 2, operation: "supplement", reference, text: "补充证据已验证原句适用条件。" };
  assert.equal((await request(supplement)).status, 200);
  assert.equal((await request(supplement)).status, 409);
  evidence = await read();
  assert.deepEqual(evidence.history[0], original);
  assert.deepEqual(evidence.history.at(-1)?.tasks.map(task => [task.task, task.status, task.approved !== undefined]), [["1", "ready", true], ["2", "ready", false], ["3", "ready", false]]);
  assert.equal((await request({ revision: 2, operation: "approve", task: "2" })).status, 409);
  let revoked: number | undefined;
  beforeStart = async () => {
    beforeStart = undefined;
    revoked = (await request({ ...supplement, revision: 4, text: "该结论仍然存在反例。" })).status;
  };
  assert.equal((await request({ revision: 3, operation: "approve", task: "2" })).status, 200);
  await dispatcher.refresh();
  for (let retry = 0; retry < 100 && revoked === undefined; retry++) await delay(10);
  assert.equal(revoked, 200);
  assert.deepEqual(assigned, [1, 2]);
  assert.deepEqual(started, [1]);
  const paused = (await read()).history.at(-1);
  assert.deepEqual(paused?.tasks.map(row => row.status), ["ready", "waiting", "waiting"]);
  assert.equal((await request({ ...supplement, revision: 5 })).status, 200);
  let conflict: number | undefined;
  afterReservation = async () => {
    afterReservation = undefined;
    conflict = (await request({ ...supplement, revision: 7 })).status;
  };
  assert.equal((await request({ revision: 6, operation: "approve", task: "2" })).status, 200);
  await dispatcher.refresh();
  for (let retry = 0; retry < 100 && conflict === undefined; retry++) await delay(10);
  assert.equal(conflict, 409);
  assert.deepEqual(assigned, [1, 2]);
  assert.deepEqual(started, [1, 2]);
  assert.equal((await request({ revision: 3, operation: "approve", task: "2" })).status, 409);
  assert.equal((await request({ revision: 7, operation: "approve", task: "3" })).status, 200);
  await dispatcher.refresh();
  evidence = await read();
  assert.deepEqual(assigned, [1, 2, 3]);
  assert.deepEqual(started, [1, 2, 3]);
  assert.deepEqual(evidence.starts.map(start => [start.task, start.thread]), [["2", "thread-2"], ["3", "thread-3"]]);
  assert.deepEqual(evidence.history.at(-1)?.tasks.map(task => task.criteria), [["AC-1"], ["AC-1"], ["AC-1"]]);
  const final = structuredClone(evidence);
  await close();
  activity = openActivityStore(database);
  await open();
  assert.deepEqual(await read(), final);
  assert.equal((await request({ revision: 4, operation: "approve", task: "3" })).status, 409);
  await dispatcher.refresh();
  assert.deepEqual(assigned, [1, 2, 3]);
  assert.deepEqual(started, [1, 2, 3]);
});

function present<T>(value: T) {
  assert.ok(value !== undefined && value !== null);
  return value;
}
function recoveryResearchReceipt(input: ResearchEvaluationInput) {
  const text = present(input.report.sections[0]).text;
  const conclusion: ResearchConclusion = { id: `${input.report.id}@${input.report.version}:c1`, questionId: input.question.id,
    locator: { section: 0, start: 0, end: text.length, quote: text }, nature: "fact", judgment: "supported",
    evidence: input.sources.map(source => ({ sourceId: source.id, revision: source.revision, sha256: source.sha256,
      status: source.status, quote: source.text ?? null, relation: "supports" })), reason: "受控来源支持本条结论。",
    followUp: "真实模型及独立人工结果仍待取得。", checks: null };
  return { report: { id: input.report.id, version: input.report.version, sha256: input.report.sha256 },
    questionId: input.question.id, questionType: "answer", conclusions: [conclusion] };
}
const recoveryResearchRun = { kind: "controlled" as const, model: null, budget: null,
  elapsedMs: null, timeoutMs: null, usage: null, cost: null };

test("[AC-2] [Issue #512] 应用入口事务保存评价，重启兼容旧报告并隔离新旧版本与历史引文", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-research-evaluation-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const evaluatedId = randomUUID();
  const sourcePath = "docs/fixed.md";
  let sourceText = "v1 固定来源原文。";
  execFileSync("git", ["init", "--quiet", "--object-format=sha1"], { cwd: workspace });
  await mkdir(join(workspace, "docs"));
  async function freezeSource() {
    await writeFile(join(workspace, sourcePath), sourceText);
    execFileSync("git", ["add", "--", sourcePath], { cwd: workspace });
    execFileSync("git", ["-c", "user.name=Souflow Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
      "commit", "--quiet", "-m", "test: freeze recovery evidence"], { cwd: workspace });
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim();
  }
  let revision = await freezeSource();
  const firstRevision = revision;
  const report = "简短正确的原报告。";
  const seedStore = openActivityStore(database);
  const source = () => ({ plan: { status: "unconfigured" as const }, github: { status: "read" as const, repo: "owner/project" },
    repository: { revision, commits: [] }, planningSources: { omitted: 0, files: [{ path: sourcePath, status: "read" as const,
      bytes: Buffer.byteLength(sourceText), sha256: createHash("sha256").update(sourceText).digest("hex") }] } });
  function seeded(id: string, history?: Flow["planHistory"]): Flow {
    return { id, prompt: "核对固定来源的报告。", title: id, status: "interrupted", source: { id: `${id}/request`, kind: "request", version: 1, upstream: [] },
      project: source(), outputs: [], ...(history ? { planHistory: history } : {}) };
  }
  assert.ok(seedStore.checkpoint<StoredFlow>("flows").save(evaluatedId, { flow: seeded(evaluatedId) }));
  const legacy = seeded("legacy");
  legacy.status = "ready";
  legacy.outputs = [{ title: "调研", artifacts: [{ id: "legacy/research", version: 1, kind: "research",
    upstream: [{ id: "legacy/request", version: 1 }], sections: [{ title: "场景与已有依据", text: "旧报告" }, { title: "待核实事项", text: "旧材料" }] }] }];
  assert.ok(seedStore.checkpoint<StoredFlow>("flows").save("legacy", { flow: legacy }));
  seedStore.close();
  let calls = 0;
  const evaluator: ResearchEvaluator = { readSources: async () => ({ [sourcePath]: sourceText }), evaluate: async input => {
    calls++;
    const receipt = recoveryResearchReceipt(input);
    if (input.report.version === 2) {
      present(receipt.conclusions[0]).judgment = "refuted";
      present(receipt.conclusions[0]).reason = "v2 来源否定原报告。";
      present(present(receipt.conclusions[0]).evidence[0]).relation = "refutes";
    }
    return { receipt, run: recoveryResearchRun };
  } };
  const open = () => start(t, [workspace, options => {
    const fields = options.outputSchema?.required as string[] | undefined;
    assert.ok(fields);
    return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(fields.map(key => [key,
        key === "场景与已有依据" ? report : key === "规划判断" ? "" : "有效产物"]))) };
  }, evaluator], {}, database);
  let server = await open();
  assert.equal((await server.post(`/api/workflows/${evaluatedId}/resume`)).status, 200);
  const ready = async () => {
    for (let index = 0; index < 100; index++) {
      const flow = (await server.read()).flows.find(item => item.id === evaluatedId);
      if (flow?.status === "ready") return flow;
      await delay(20);
    }
    assert.fail("等待评价保存超时");
  };
  const first = await ready();
  const original = present(present(first.outputs[0]).artifacts[0]);
  assert.equal(original.researchEvaluation?.state, "evaluated");
  assert.equal(original.researchEvaluation?.conclusions.length, 1);
  assert.equal(original.researchEvaluation?.sources.length, 1);
  assert.equal(present(original.researchEvaluation?.sources[0]).text, undefined);
  assert.ok(!JSON.stringify(first).includes(sourceText));
  const evaluation = present(original.researchEvaluation);
  for (const mutate of [
    (value: ResearchEvaluation) => { value.flowId = randomUUID(); },
    (value: ResearchEvaluation) => { value.question.text = "被改写的问题"; },
    (value: ResearchEvaluation) => { present(value.sources[0]).revision = "8".repeat(40); },
    (value: ResearchEvaluation) => { Object.assign(present(value.sources[0]), { text: "不应恢复的正文" }); },
  ]) {
    const changed = structuredClone(evaluation);
    mutate(changed);
    assert.equal(isStoredResearchEvaluation(changed, original, first), false);
  }
  await server.close();
  server = await open();
  assert.deepEqual((await server.read()).flows.find(item => item.id === evaluatedId), first);
  assert.equal((await server.read()).flows.find(item => item.id === "legacy")?.outputs[0]?.artifacts[0]?.researchEvaluation, undefined);
  assert.equal(calls, 1);
  await server.close();
  sourceText = "v2 固定来源原文，否定旧结论。";
  revision = await freezeSource();
  assert.notEqual(revision, firstRevision);
  const nextStore = openActivityStore(database);
  assert.ok(nextStore.checkpoint<StoredFlow>("flows").save(evaluatedId, { flow: seeded(evaluatedId, first.outputs.flatMap(output => output.artifacts)) }));
  nextStore.close();
  server = await open();
  assert.equal((await server.post(`/api/workflows/${evaluatedId}/resume`)).status, 200);
  const second = await ready();
  const current = present(present(second.outputs[0]).artifacts[0]);
  assert.equal(current.version, 2);
  assert.equal(current.researchEvaluation?.report.version, 2);
  assert.equal(current.researchEvaluation?.conclusions[0]?.judgment, "refuted");
  assert.match(present(current.sections[0]).title, /原文反驳/u);
  assert.equal(present(current.sections[0]).text, report);
  assert.equal(current.researchEvaluation?.sources[0]?.revision, revision);
  assert.equal(current.researchEvaluation?.sources[0]?.text, undefined);
  assert.ok(!JSON.stringify(second).includes(sourceText));
  const historical = present(present(second.planHistory).find(item => item.kind === "research"));
  assert.deepEqual(historical, original);
  assert.equal(historical.researchEvaluation?.sources[0]?.revision, firstRevision);
  assert.equal(historical.researchEvaluation?.conclusions[0]?.evidence[0]?.quote, null);
  assert.equal(historical.researchEvaluation?.conclusions[0]?.evidence[0]?.location?.sha256,
    createHash("sha256").update("v1 固定来源原文。").digest("hex"));
  assert.doesNotMatch(present(historical.sections[0]).title, /原文反驳/u);
  await server.close();
  server = await open();
  assert.deepEqual((await server.read()).flows.find(item => item.id === evaluatedId), second);
  assert.equal(calls, 2);
});

test("[AC-2] [Issue #512] 同提交重规划扩大资料集后，历史评价仍按原来源恢复", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-research-replan-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, "docs"));
  await writeFile(join(workspace, "AGENTS.md"), "原始约定资料。");
  await writeFile(join(workspace, "docs/architecture.md"), "额外架构资料。");
  execFileSync("git", ["init", "--quiet", "--object-format=sha1"], { cwd: workspace });
  execFileSync("git", ["add", "."], { cwd: workspace });
  execFileSync("git", ["-c", "user.name=Souflow Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "test: freeze source sets"], { cwd: workspace });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim();
  const database = join(workspace, "audit.sqlite");
  const store = openActivityStore(database);
  const load = async (flow: Flow) => ({ evidence: {
    plan: { status: "unconfigured" as const }, github: { status: "read" as const, repo: "owner/project" },
    repository: { revision, commits: [] }, planningSources: present(await freezePlanningSources(workspace, revision,
      [flow.prompt, ...(flow.replan?.sourcePaths ?? [])])),
  } });
  const evaluator: ResearchEvaluator = {
    async readSources(flow) { return JSON.parse(present(await frozenPlanningInput(workspace, flow.project))).files; },
    async evaluate(input) { return { receipt: recoveryResearchReceipt(input), run: recoveryResearchRun }; },
  };
  const open = (activity: typeof store) => createConversationFlows(async (_flow, phase) => phase.fields.map(() => "固定报告内容。"),
    1, undefined, load, activity.checkpoint<StoredFlow>("flows"), undefined, undefined, evaluator);
  const manager = open(store);
  const flow = manager.begin("核对 AGENTS.md 并开发。", "initiator");
  assert.ok(flow);
  await manager.settled();
  assert.equal(flow.status, "ready");
  const first = structuredClone(present(present(flow.outputs[0]).artifacts[0]));
  assert.equal(first.researchEvaluation?.sources.length, 1);
  assert.equal(manager.replan(flow, { batchId: "blocked", findings: "核对 docs/architecture.md",
    sourcePaths: ["docs/architecture.md"] }, "initiator"), 200);
  await manager.settled();
  assert.equal(flow.status, "ready");
  assert.equal(present(present(flow.outputs[0]).artifacts[0]).researchEvaluation?.sources.length, 2);
  assert.deepEqual(present(flow.planHistory).find(item => item.kind === "research"), first);
  const expected = structuredClone(flow);
  store.close();
  const reopened = openActivityStore(database);
  t.after(() => reopened.close());
  assert.deepEqual(open(reopened).list()[0], expected);
});

test("固定样例、人工原始记录和逐结论比较", async t => {
  const { evaluateResearchReport } = await import("../../src/planning/conversation/research-evaluation.mts");
  // 合成材料只验证评价、留出和比较路径。题目、来源和待判断的主张均独立，不能代替真实盲评。
  const fixtures = [
    { category: "repository", split: "development", question: "保存入口写入后显示什么？",
      fact: "成功时显示已保存。", unknown: "离线写入也能成功。", falseClaim: "失败也显示已保存。", counter: "失败时显示重试。" },
    { category: "repository", split: "holdout", question: "重启后会自动提交草稿吗？",
      fact: "重启后仅恢复草稿。", unknown: "重启耗时不变。", falseClaim: "恢复后自动提交。", counter: "提交需再次确认。" },
    { category: "public-comparison", split: "development", question: "甲乙两个公开客户端如何选择超时机制？",
      fact: "甲支持取消信号，乙仅停止等待。", unknown: "乙的迁移成本更低。", falseClaim: "甲能终止所有任务。", counter: "甲不能终止忽略信号的任务。" },
    { category: "public-comparison", split: "holdout", question: "比较两个公开解析库的旧版兼容性并推荐。",
      fact: "丙支持旧版，丁只读新版。", unknown: "丁更节省内存。", falseClaim: "丙能无损回写。", counter: "丙回写时丢弃未知字段。" },
    { category: "cross-discipline", split: "development", question: "传感器选型如何兼顾测量误差与维护成本？",
      fact: "甲误差低，乙维护费用低。", unknown: "乙寿命更长。", falseClaim: "甲无需保养。", counter: "甲需要定期校准。" },
    { category: "cross-discipline", split: "holdout", question: "怎样结合人因研究和自动评分选择引用复核方式？",
      fact: "独立盲评与自动判定出现分歧。", unknown: "先盲评能减少错判。", falseClaim: "所有学科都做过复现。", counter: "仅有单学科试点。" },
  ] as const;
  assert.equal(new Set(fixtures.map(item => item.question)).size, fixtures.length);
  assert.equal(new Set(fixtures.map(item => item.fact + item.counter)).size, fixtures.length);
  for (const fixture of fixtures) {
    const { split } = fixture;
    await t.test(`[AC-3] [Issue #512] ${fixture.category} 的 ${split} 样例保存固定输入并区分合成计算与独立人工结果`, async () => {
      const revision = "6".repeat(40);
      const text = `受控样例资料。\n${fixture.fact}\n${fixture.counter}`;
      const input: ResearchEvaluationInput = { flowId: `fixture-${fixture.category}-${split}`, rules: "research-content-v1",
        question: { id: `${fixture.category}/${split}/request`, text: fixture.question },
        report: researchReport({ id: `${fixture.category}/${split}/research`, version: 1,
          sections: [{ title: "场景与已有依据", text: fixture.fact },
            { title: "待核实事项", text: fixture.unknown },
            { title: "待评价主张", text: fixture.falseClaim }] }),
        sources: [{ id: JSON.stringify(["owner/project", "fixture.md"]), repository: "owner/project", path: "fixture.md", revision,
          sha256: createHash("sha256").update(text).digest("hex"), declaredStatus: "read", status: "read", text }] };
      const sample = researchReplaySample(input, { id: input.flowId, category: fixture.category, split, repositoryRevision: revision });
      assert.equal(sample.split, split);
      assert.equal(sample.usedForTuning, false);
      assert.deepEqual(sample.input, input);
      assert.equal(sample.model, null);
      assert.equal(sample.budget, null);
      assert.match(sample.rerun, /tests\/conversation\/research-evaluation\.test\.mts tests\/workbench\/planning-recovery\.test\.mts/);
      const questionType = fixture.category === "repository" ? "answer" : "selection";
      const flow: Flow = {
        id: input.flowId, title: fixture.question, prompt: fixture.question, status: "running", outputs: [],
        source: { id: input.question.id, kind: "request", version: 1, upstream: [] },
        project: { plan: { status: "unconfigured" }, github: { status: "read", repo: "owner/project" },
          repository: { revision, commits: [] }, planningSources: { omitted: 0, files: [{ path: "fixture.md",
            status: "read", bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }] } },
      };
      const evaluation: ResearchEvaluation = await evaluateResearchReport(flow,
        { ...input.report, kind: "research", upstream: [flow.source] }, {
          async readSources() { return { "fixture.md": text }; },
          async evaluate(actual) {
            assert.deepEqual(actual, sample.input);
            const receipt = recoveryResearchReceipt(actual);
            const template = present(receipt.conclusions[0]);
            const missing = (dimension: string) => ({ judgment: "missing" as const, reason: `未说明${dimension}`, followUp: `补查${dimension}` });
            const conclusions = (["supported", "insufficient", "refuted"] as const).map((judgment, index): ResearchConclusion => {
              const quote = present(actual.report.sections[index]).text;
              return { ...template, id: `${actual.report.id}@1:c${index + 1}`, judgment,
                locator: { section: index, start: 0, end: quote.length, quote },
                nature: index === 1 ? "inference" : "fact",
                reason: ["与材料一致", "材料没有提供依据", "原文明确反驳"][index] ?? "待复核",
                checks: questionType === "answer" ? null : { candidates: { judgment: "covered", reason: fixture.fact, followUp: "核对候选适用范围" },
                  counterexamples: missing("反例"), migrationCost: missing("迁移成本"), constraints: missing("项目约束"), validation: missing("验证方法") },
                evidence: judgment === "insufficient" ? [] : template.evidence.map(evidence => ({ ...evidence,
                  quote: judgment === "supported" ? fixture.fact : fixture.counter,
                  relation: judgment === "supported" ? "supports" : "refutes" })) };
            });
            return { receipt: { ...receipt, questionType, conclusions }, run: recoveryResearchRun };
          },
        });
      assert.equal(evaluation.state, "evaluated");
      assert.equal(evaluation.questionType, questionType);
      const { conclusions } = evaluation;
      if (questionType === "selection") assert.equal(present(conclusions[0]).checks?.migrationCost.judgment, "missing");
      const pending = compareResearchConclusions(sample, evaluation, [], "independent-human");
      assert.equal(pending.status, "pending");
      assert.equal(pending.accuracy, null);
      assert.equal(pending.cost, null);
      assert.equal(pending.rows.length, 3);
      assert.ok(pending.rows.every(row => row.human === null));
      let records: ResearchHumanJudgment[] = [];
      for (const [index, judgment] of (["refuted", "supported", "refuted"] as const).entries()) {
        records = recordResearchHumanJudgment(sample, evaluation, records, { sampleId: sample.id,
          report: { id: input.report.id, version: 1, sha256: input.report.sha256 }, conclusionId: present(conclusions[index]).id,
          locator: present(conclusions[index]).locator, judgment, assessor: "synthetic-fixture", recordedAt: "2026-12-15T00:00:00.000Z", provenance: "synthetic" });
      }
      const originalRecords = structuredClone(records);
      const result = compareResearchConclusions(sample, evaluation, records, "synthetic");
      assert.equal(result.provenance, "synthetic");
      assert.equal(result.falsePositive, 1);
      assert.equal(result.falseNegative, 1);
      assert.equal(result.successes, 1);
      assert.equal(result.failures, 2);
      assert.equal(result.accuracy, 1 / 3);
      assert.equal(present(result.rows[2]).status, "correct");
      assert.equal(present(result.rows[0]).status, "incorrect");
      assert.deepEqual(records, originalRecords);
      assert.equal(compareResearchConclusions(sample, evaluation, records, "independent-human").status, "pending");
      assert.ok(result.outstanding.some(item => item.owner === "负责人指定的独立人员"));
      assert.throws(() => recordResearchHumanJudgment(sample, evaluation, records,
        { ...present(records[0]), report: { ...present(records[0]).report, version: 2 } }), /版本/);
      assert.throws(() => recordResearchHumanJudgment(sample, evaluation, records, present(records[0])), /原始记录/);
      const moved = { ...present(records[0]), locator: present(conclusions[1]).locator };
      assert.throws(() => compareResearchConclusions(sample, evaluation, [moved], "synthetic"), /原始记录/);
      for (const changed of [{ model: "different" }, { budget: "timeoutMs=10" }]) {
        assert.throws(() => compareResearchConclusions({ ...sample, ...changed }, evaluation, records, "synthetic"), /绑定/);
      }
      const changedQuestion = { ...sample, input: { ...input, question: { ...input.question, text: "不同的问题。" } } };
      assert.throws(() => recordResearchHumanJudgment(changedQuestion, evaluation, [], present(records[0])), /样例/);
      assert.throws(() => compareResearchConclusions(changedQuestion, evaluation, [], "independent-human"), /样例/);
      const changedSource = { ...sample, input: { ...input,
        sources: input.sources.map(source => ({ ...source, revision: "7".repeat(40) })) } };
      assert.throws(() => compareResearchConclusions(changedSource, evaluation, [], "synthetic"), /绑定/);
      const invalidEvaluation = { ...evaluation, conclusions: [{ ...present(conclusions[0]),
        locator: { ...present(conclusions[0]).locator, quote: "与报告不匹配的原文。" } }] };
      assert.throws(() => compareResearchConclusions(sample, invalidEvaluation, [], "synthetic"), /评价/);
      const retired = researchReplaySample(input, { id: sample.id, category: fixture.category, split: "holdout",
        repositoryRevision: revision, usedForTuning: true });
      assert.equal(retired.split, "retired-holdout");
      assert.equal(retired.usedForTuning, true);
    });
  }
});

test("[Issue #473] [AC-1] [AC-2] 只调研经工作台受理和重启后仍只有调研记录，不可派发", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-research-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  const owner = `Basic ${Buffer.from(`implementer:${members.implementer}`).toString("base64")}`;
  const calls: string[][] = [];
  const open = () => start(t, [workspace, options => {
    const fields = options.outputSchema?.required as string[];
    calls.push(fields);
    queueMicrotask(() => options.onThread?.(randomUUID()));
    return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(fields.map(key => [key, "已核对公开资料"]))) };
  }], { members }, database);
  let server = await open();
  const message = { prompt: "只调研，不开发。梳理工作台已有的工单列表入口。", requestId: randomUUID() };
  const submit = () => server.post("/api/workflows", message, server.url, owner);
  const response = await submit();
  assert.equal(response.status, 202);
  const { flowId } = await response.json();
  const read = async () => (await server.read(owner)).flows.find(row => row.id === flowId);
  for (let i = 0; i < 100 && (await read())?.status !== "ready"; i++) await delay(20);
  const completed = await read();
  assert.equal(completed?.status, "ready");
  assert.deepEqual(completed?.outputs.flatMap(row => row.artifacts.map(item => item.kind)), ["research"]);
  await server.close();
  server = await open();
  assert.equal((await (await submit()).json()).flowId, flowId);
  assert.deepEqual(await read(), completed);
  for (const kind of ["report", "code"]) {
    const attempt = await server.post(`/api/workflows/${flowId}/local-dispatch/prepare`, { kind }, server.url, owner);
    assert.equal(attempt.status, 409);
  }
  assert.deepEqual((await server.read(owner)).dispatches, []);
  assert.equal(calls.length, 1);
});

test("[AC-3] [Issue #562] SQLite 恢复保留旧规划，拒绝替换原文、文件范围和固定提交", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-direct-checkpoint-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacy = await readyQualityFlow("继续开发已有功能");
  const planText = "固定计划";
  const prompt = "请开发查询\n目标：查询订单\n允许修改：src/orders.mts\nAC-1：查询订单 → 返回状态";
  const id = randomUUID();
  const flow: Flow = { id, requestedBy: "member", title: "订单查询", prompt, status: "ready", outputs: [],
    source: { id: `${id}/request`, version: 1, kind: "request", upstream: [] },
    project: { github: { status: "read", repo: "a/b" }, plan: { status: "read" },
      repository: { revision: "a".repeat(40), commits: [] } } };
  const prepared = prepareDirectPlan(flow, sha256Hex(planText));
  assert.ok(prepared?.direct.material);
  Object.assign(flow, prepared);
  const saved: StoredFlow = { flow, planText, admission: { memberId: "member", requestId: randomUUID(),
    promptSha256: createHash("sha256").update(prompt, "utf16le").digest("hex") } };
  const database = join(root, "valid.sqlite");
  const audit = openActivityStore(database);
  assert.ok(audit.checkpoint<StoredFlow>("flows").save(id, saved));
  assert.ok(audit.checkpoint<StoredFlow>("flows").save(legacy.id, { flow: legacy }));
  audit.close();
  const restored = openActivityStore(database);
  try {
    const rows = restored.checkpoint<StoredFlow>("flows").load(storedFlowField);
    assert.deepEqual(rows.find(row => row.flow.id === id), saved);
    assert.deepEqual(rows.find(row => row.flow.id === legacy.id)?.flow, legacy);
  } finally { restored.close(); }
  const changes: ((row: StoredFlow) => void)[] = [
    row => { row.flow.prompt += "修改范围"; },
    row => { present(row.admission).promptSha256 = createHash("sha256").update("另一请求", "utf16le").digest("hex"); },
    row => { present(row.flow.direct?.material).paths.push("src/other.mts"); },
    row => { present(row.flow.project?.repository).revision = "b".repeat(40); },
    row => { present(present(row.flow.outputs[0]).artifacts[1]).sections = [{ title: "开发计划", text: "另一版" }]; },
    row => { row.planText = "不同计划"; },
    row => { delete row.flow.direct; },
    row => { delete row.admission; },
  ];
  for (const [index, change] of changes.entries()) {
    const corrupt = openActivityStore(join(root, `invalid-${index}.sqlite`));
    try {
      const row = structuredClone(saved);
      change(row);
      const checkpoint = corrupt.checkpoint<StoredFlow>("flows");
      assert.ok(checkpoint.save(id, row));
      assert.throws(() => checkpoint.load(storedFlowField), /flow\.direct/u);
    } finally { corrupt.close(); }
  }
});

test("工作台从 SQLite 恢复固定计划摘要，兼容旧记录并拒绝不可信摘要", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-plan-digest-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const beginAttempt = () => assert.fail("恢复已完成的对话不应重新规划");
  const valid = { status: "read", path: "docs/plan.md", sha256: "a".repeat(64) } as const;
  const legacy = { status: "read", path: "docs/plan.md" } as const;
  function seed(database: string, id: string, plan: NonNullable<Flow["project"]>["plan"]) {
    const store = openActivityStore(database);
    try {
      assert.ok(store.checkpoint<StoredFlow>("flows").save(id, { flow: {
        id, title: id, prompt: "核对计划版本", status: "ready", outputs: [],
        source: { id: `${id}/request`, kind: "request", version: 1, upstream: [] },
        project: { plan, github: { status: "unconfigured" } },
      } }));
    } finally {
      store.close();
    }
  }
  const database = join(workspace, "valid.sqlite");
  seed(database, "current", valid);
  seed(database, "legacy", legacy);
  const server = createWorkbenchServer(undefined, [workspace, beginAttempt], database);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/decisions`);
    assert.equal(response.status, 200);
    const { flows } = await response.json() as { flows: Flow[] };
    assert.deepEqual(flows.find(flow => flow.id === "current")?.project?.plan, valid);
    assert.deepEqual(flows.find(flow => flow.id === "legacy")?.project?.plan, legacy);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  for (const invalid of [
    { ...valid, sha256: "A".repeat(64) },
    { ...valid, sha256: "abc" },
    { status: "unavailable", path: valid.path, sha256: valid.sha256 } as const,
    { status: "read", sha256: valid.sha256 } as const,
  ]) {
    const corrupt = join(workspace, "invalid.sqlite");
    seed(corrupt, "invalid", invalid);
    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], corrupt), /field=flow\.project\.plan/);
  }
});

test("restores interrupted planning and receipt state without redelivering a stale answer", { timeout: 12000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-recovery-"));
  const database = join(workspace, "existing.sqlite");
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  const beginAttempt: NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]> = options => {
    const clarify = options.prompt.includes("阶段「需求澄清」");
    let finish!: (status: "completed" | "needs-reconciliation") => void;
    const finished = new Promise<"completed" | "needs-reconciliation">(resolve => { finish = resolve; });
    const requestId = randomUUID();
    let sent = false;
    const publish = (kind: "question-cleared" | "question-expired" | "question-uncertain") => options.onEvent({ kind, requestId });
    phases.push(clarify ? "clarify" : "output");
    queueMicrotask(() => {
      options.onThread?.(randomUUID());
      if (!clarify) return finish("completed");
      const event: CodexAttemptEvent = { kind: "question-requested", requestId, questions: [
        { id: "scope", title: "范围", prompt: "请选择范围。", allowCustom: true, options: [] },
        { id: "mode", title: "演示模式", prompt: "请选择演示模式。", allowCustom: true, options: [] },
      ] };
      options.onEvent(event);
      disconnect = () => {
        publish(sent ? "question-uncertain" : "question-expired");
        finish("needs-reconciliation");
      };
    });
    return {
      finished,
      close() {
        if (clarify) publish(sent ? "question-uncertain" : "question-expired");
        finish("needs-reconciliation");
      },
      output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, "已核对依据"]))),
      answerQuestions(id, answer) {
        if (id !== requestId) return false;
        sent = true;
        delivered.push(answer);
        if (delivered.length === 2) {
          publish("question-cleared");
          finish("completed");
        }
        return true;
      },
    };
  };
  const phases: string[] = [];
  const delivered: unknown[] = [];
  let disconnect: (() => void) | undefined;
  let server: ReturnType<typeof createWorkbenchServer> | undefined;
  let origin = "";
  async function start() {
    server = createWorkbenchServer(undefined, [workspace, beginAttempt], database, { members });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    origin = `http://127.0.0.1:${address.port}`;
  }
  async function close() {
    if (!server) return;
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  const identity = (role: keyof typeof members) => `Basic ${Buffer.from(`${role}:${members[role]}`).toString("base64")}`;
  const post = (path: string, data?: object, role: keyof typeof members = "implementer") => fetch(origin + path, {
    method: "POST", headers: { origin, authorization: identity(role), ...(data ? { "Content-Type": "application/json" } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const read = async () => {
    const response = await fetch(`${origin}/api/decisions`, { headers: { authorization: identity("implementer") } });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ flows: Flow[]; requests: DecisionCard[] }>;
  };
  async function until<T>(lookup: (snapshot: Awaited<ReturnType<typeof read>>) => T | undefined) {
    for (let index = 0; index < 80; index++) {
      const result = lookup(await read());
      if (result !== undefined) return result;
      await delay(20);
    }
    assert.fail("等待恢复状态超时");
  }
  try {
    await start();
    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], database, { members }), /另一个工作台/);
    const initial = await post("/api/workflows", { prompt: "B4 验收样例" });
    assert.equal(initial.status, 200);
    const { flowId } = await initial.json() as { flowId: string };
    const path = `/api/workflows/${flowId}/resume`;
    const mode = "选择本机演示";
    const answer = (id: string, scope: string) => post(`/api/decisions/${id}/answer`, { scope, mode });
    const first = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    const request = { id: `${flowId}/request`, version: 1 };
    const requirements = { id: `${flowId}/requirements`, version: 1 };
    const source = { phase: "需求澄清", request, requirements };
    assert.deepEqual(first.clarificationOrigin, source);
    const original = (await read()).flows[0]?.outputs[0];
    assert.ok(original);
    const writer = new DatabaseSync(database);
    try {
      writer.exec("BEGIN IMMEDIATE");
      assert.equal((await answer(first.id, "未持久化的答复")).status, 503);
      assert.deepEqual(delivered, []);
    } finally {
      writer.close();
    }
    assert.equal((await answer(first.id, "已发出但无回执")).status, 200);
    await close();

    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], database), /成员登录模式不一致/);
    await start();
    const afterRestart = await read();
    assert.equal(afterRestart.flows[0]?.status, "interrupted");
    assert.deepEqual(afterRestart.flows[0]?.outputs, [original]);
    assert.equal(afterRestart.requests[0]?.status, "uncertain");
    assert.deepEqual(afterRestart.requests[0]?.clarificationOrigin, source);
    assert.equal((await fetch(`${origin}/api/decisions`)).status, 401);
    assert.equal((await post(path, undefined, "reviewer")).status, 403);
    assert.equal((await answer(first.id, "旧答复")).status, 409);
    assert.equal((await post(path)).status, 200);
    assert.equal((await post(path)).status, 409);
    const second = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    assert.notEqual(second.id, first.id);
    assert.ok(disconnect);
    disconnect();
    await until(snapshot => snapshot.flows[0]?.status === "interrupted" ? true : undefined);
    assert.equal((await read()).requests[1]?.status, "expired");
    assert.equal((await answer(second.id, "旧答复")).status, 409);
    assert.equal((await post(path)).status, 200);
    const third = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    assert.notEqual(third.id, second.id);
    assert.equal((await answer(third.id, "新会话的确认")).status, 200);
    const ready = await until(snapshot => snapshot.flows.find(flow => flow.status === "ready"));
    assert.deepEqual(ready.outputs[0], original);
    assert.deepEqual(ready.clarifications, [
      { cardId: third.id, questionId: "scope", question: "请选择范围。", answer: "新会话的确认", origin: source },
      { cardId: third.id, questionId: "mode", question: "请选择演示模式。", answer: mode, origin: source },
    ]);
    for (const artifact of ready.outputs.slice(1).flatMap(output => output.artifacts)) {
      assert.deepEqual(artifact.clarificationInputs, [
        { cardId: third.id, questionId: "scope" }, { cardId: third.id, questionId: "mode" },
      ]);
    }
    assert.deepEqual(phases, ["output", "clarify", "clarify", "clarify", "output", "output", "output"]);
    assert.deepEqual(delivered, [{ scope: "已发出但无回执", mode }, { scope: "新会话的确认", mode }]);

    await t.test("归档只读引用拒绝错误目标和身份变化前的迟到快照", async () => {
      const fetchSnapshot = (role: keyof typeof members) => fetch(`${origin}/api/decisions`, {
        headers: { Authorization: identity(role) },
      });
      const authenticated = await fetchSnapshot("implementer");
      const reviewer = await fetchSnapshot("reviewer");
      assert.equal(authenticated.status, 200);
      assert.equal(reviewer.status, 200);
      const snapshot = await authenticated.clone().json() as Awaited<ReturnType<typeof read>>;
      const reviewed = await reviewer.clone().json() as typeof snapshot;
      const card = snapshot.requests.find(entry => entry.id === third.id);
      assert.equal(card?.status, "closed");
      assert.deepEqual(card?.answers, { scope: "新会话的确认", mode });
      assert.deepEqual(reviewed.requests.find(entry => entry.id === third.id), card);
      const pendingCount = snapshot.requests.filter(entry => entry.status === "pending").length;

      // 使用真实 HTTP 快照驱动前端轮询。这里只替换归档视图及浏览器 DOM。
      const route = (questionId: string, version = requirements.version) => `#reference=${encodeURIComponent(JSON.stringify([
        [flowId, requirements.id, version, 0, 0], ["clarification", third.id, questionId],
      ]))}`;
      const location = { hash: route("mode") };
      let nextRead = () => Promise.resolve(authenticated);
      const browser = createContext({
        location, AbortSignal, fetch: () => nextRead(), setTimeout: () => 0, clearTimeout: () => {},
        document: { ...element(), body: element(), createElement: element }, window: element(), matchMedia: element,
        createArchive: () => ({ show() {} }), createAuditView: () => ({}), createDispatchPanel: () => ({}),
        createMonitorView: () => ({}), createGithubPanel: () => ({ setAvailable() {} }),
        renderQualityDetails() {}, renderDeliveryReviews() {},
      });
      const script = await readWorkbenchPageScript();
      const references = await readFile(new URL("../../src/workbench/public/archive/references.mjs", import.meta.url), "utf8");
      runInContext(references.replace(/^export /, "") + "\n"
        + script.replace(/\nrenderPage\(\);\nvoid refresh\(\);\s*$/, ""), browser);
      runInContext("render = () => archiveReferences.render(archiveReferences.current());", browser);
      const poll = (): Promise<void> => runInContext("refresh()", browser);
      const contents = (): string => runInContext("document.body.children[0].children[1].children.map(node => node.textContent).join('\\n')", browser);
      const renderedMember = (): string | undefined => runInContext("state.member?.id", browser);
      const reroute = (hash: string) => { location.hash = hash; runInContext("render()", browser); };
      function holdPoll() {
        let release!: (response: Response) => void;
        nextRead = () => new Promise(resolve => { release = resolve; });
        const finished = poll();
        return async (response: Response) => { release(response); await finished; };
      }

      await poll();
      assert.match(contents(), /需求说明 v1\n请选择演示模式。\n选择本机演示/);
      assert.doesNotMatch(contents(), /新会话的确认/);
      reroute(route("不存在的问题"));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode", requirements.version + 1));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode"));
      assert.match(contents(), /选择本机演示/);

      const staleOwner = await fetchSnapshot("implementer");
      const switchMember = holdPoll();
      const releaseOwner = holdPoll();
      await switchMember(reviewer);
      assert.equal(renderedMember(), "reviewer");
      assert.match(contents(), /选择本机演示/);
      const confirmReviewer = holdPoll();
      await confirmReviewer(await fetchSnapshot("reviewer"));
      await releaseOwner(staleOwner);
      assert.equal(renderedMember(), "reviewer");
      assert.match(contents(), /选择本机演示/);

      const staleReviewer = await fetchSnapshot("reviewer");
      const unauthorized = await fetch(`${origin}/api/decisions`);
      assert.equal(unauthorized.status, 401);
      const expireMember = holdPoll();
      const releaseReviewer = holdPoll();
      await expireMember(unauthorized);
      assert.equal(contents(), "此引用当前不可查看");
      await releaseReviewer(staleReviewer);
      assert.equal(renderedMember(), undefined);
      assert.equal(contents(), "此引用当前不可查看");
      nextRead = () => fetchSnapshot("implementer");
      await poll();
      assert.match(contents(), /选择本机演示/);
      assert.equal((await read()).requests.filter(entry => entry.status === "pending").length, pendingCount);
    });
  } finally {
    await close();
    await rm(workspace, { recursive: true, force: true });
  }
});
