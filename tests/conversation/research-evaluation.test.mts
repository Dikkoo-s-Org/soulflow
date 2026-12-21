import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import type { ConversationEvent } from "../../src/planning/conversation/events.mts";
import {
  createConversationFlows, phases, readPhaseOutput, type StoredFlow,
} from "../../src/planning/conversation/flow.mts";
import type { ResearchConclusion, ResearchEvaluationInput, ResearchEvaluator, ResearchJudgment, ResearchRun } from "../../src/planning/conversation/state.mts";
import { projectArtifact, readDocumentEvidence } from "../../src/planning/conversation/phase-output.mts";
import { evaluateResearchReport, isStoredResearchEvaluation } from "../../src/planning/conversation/research-evaluation.mts";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { createLocalCodexRuntime } from "../../src/workbench/local-codex-runtime.mts";

const controlledResearchRun: ResearchRun = { kind: "controlled", model: null, budget: null,
  elapsedMs: null, timeoutMs: null, usage: null, cost: null };
function present<T>(value: T) {
  assert.ok(value !== undefined && value !== null);
  return value;
}
function contentReceipt(input: ResearchEvaluationInput, judgment: ResearchJudgment, selection = false) {
  const text = present(input.report.sections[0]).text;
  const quotes = selection ? text.split("；") : [text];
  let start = 0;
  const conclusions: ResearchConclusion[] = quotes.map((quote, index) => {
    const locator = { section: 0, start, end: start + quote.length, quote };
    start += quote.length + 1;
    return { id: `${input.report.id}@${input.report.version}:c${index + 1}`, questionId: input.question.id, locator,
      nature: text.includes("建议") ? "recommendation" : "fact", judgment,
      evidence: judgment === "empty" ? [] : input.sources.map((source, sourceIndex) => ({ sourceId: source.id,
        revision: source.revision, sha256: source.sha256, status: source.status,
        quote: source.text ?? null, relation: judgment === "supported" || judgment === "conflicting" && sourceIndex === 0
          ? "supports" : judgment === "refuted" || judgment === "conflicting" ? "refutes" : "context" })),
      reason: `受控独立判断：${judgment}；核对问题、材料含义与适用版本。`, followUp: "补查原始测量及适用版本，不将建议记为实测。",
      checks: selection ? {
        candidates: { judgment: "covered", reason: "比较甲乙两个候选。", followUp: "保留候选约束。" },
        counterexamples: { judgment: "missing", reason: "没有失败反例。", followUp: "补充候选失败场景。" },
        migrationCost: { judgment: "missing", reason: "未核对存量数据迁移成本。", followUp: "核对迁移工作量和回滚。" },
        constraints: { judgment: "covered", reason: "固定材料说明项目约束。", followUp: "回读约束版本。" },
        validation: { judgment: "missing", reason: "没有可重现验证方法。", followUp: "补充受控验证步骤。" },
      } : null };
  });
  return { report: { id: input.report.id, version: input.report.version, sha256: input.report.sha256 },
    questionId: input.question.id, questionType: selection ? "selection" : "answer", conclusions };
}

async function researchFlowCase(t: TestContext, sample: { report: string; judgment: ResearchJudgment; selection?: boolean;
  sources?: string[]; unavailable?: boolean; adapter?: boolean; failure?: boolean;
  mutate?: (receipt: ReturnType<typeof contentReceipt>, input: ResearchEvaluationInput) => void; changedSource?: boolean }) {
  const sources = sample.sources ?? [sample.selection
    ? "固定选型资料：候选甲适用，候选乙需迁移。" : "固定资料：按钮显示已保存。"];
  const material = Object.fromEntries(sources.map((text, index) => [`docs/source-${index}.md`, text]));
  const workspace = mkdtempSync(join(tmpdir(), "souflow-research-content-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet", "--object-format=sha1"], { cwd: workspace });
  mkdirSync(join(workspace, "docs"));
  for (const [path, text] of Object.entries(material)) writeFileSync(join(workspace, path), text);
  execFileSync("git", ["add", "--", "docs"], { cwd: workspace });
  execFileSync("git", ["-c", "user.name=Souflow Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null",
    "commit", "--quiet", "-m", "test: freeze research evidence"], { cwd: workspace });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim();
  const prompts: string[] = [];
  const inputs: ResearchEvaluationInput[] = [];
  const makeReceipt = (input: ResearchEvaluationInput) => {
    inputs.push(structuredClone(input));
    const receipt = contentReceipt(input, sample.judgment, sample.selection);
    sample.mutate?.(receipt, input);
    return receipt;
  };
  const inbox = createCodexInbox(workspace, { limit: 1, answerMaxLength: 100, researchModel: "configured-model",
    researchTimeoutMs: 1000,
    startAttempt({ prompt, outputSchema }) {
      prompts.push(prompt);
      const fields = (outputSchema as { required: string[] }).required;
      return settledAttempt(JSON.stringify(Object.fromEntries(fields.map(field => [field,
        field === "场景与已有依据" ? sample.report : field === "规划判断" ? "" : "有效产物"]))));
    },
    startResearchEvaluation(options) {
      assert.equal(options.model, "configured-model");
      assert.equal(options.disableWebSearch, true);
      assert.equal(options.localLoginOnly, true);
      options.onModel?.("configured-model");
      const input = JSON.parse(present(options.untrustedContext)) as ResearchEvaluationInput;
      return { finished: Promise.resolve("completed"), close() {},
        output: () => JSON.stringify({ receipt: JSON.stringify(makeReceipt(input)) }) };
    },
  });
  t.after(() => inbox.close());
  const evaluator: ResearchEvaluator = {
    readSources: sample.changedSource ? async () => ({}) : inbox.researchEvaluator.readSources,
    evaluate: sample.adapter ? inbox.researchEvaluator.evaluate : async input => {
      if (sample.failure) throw Error("受控评价故障");
      return { receipt: makeReceipt(input), run: controlledResearchRun };
    } };
  const capture = captureConversation();
  const manager = createConversationFlows(inbox.runPhase, 1, undefined, async () => ({ evidence: {
    plan: { status: "unconfigured" }, github: { status: "read", repo: "owner/project" }, repository: { revision, commits: [] },
    planningSources: { omitted: 0, files: Object.entries(material).map(([path, text]) => sample.unavailable
      ? { path, status: "unavailable" as const } : { path, status: "read" as const, bytes: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex") }) },
  } }), capture.store, undefined, undefined, evaluator);
  const flow = manager.begin(sample.selection ? "比较候选甲乙，核对反例、迁移成本、项目约束和验证方法。" : "按钮保存后显示什么？", "owner");
  assert.ok(flow);
  await manager.settled();
  assert.equal(flow.status, "ready");
  const artifact = present(present(flow.outputs[0]).artifacts[0]);
  assert.deepEqual(readPhaseOutput(present(phases[0]), JSON.stringify(Object.fromEntries(artifact.sections.map(section => [section.title, section.text])))),
    artifact.sections.map(section => section.text));
  assert.deepEqual(capture.saved.get(flow.id)?.flow.outputs[0]?.artifacts[0]?.researchEvaluation, artifact.researchEvaluation);
  assert.match(present(prompts[1]), /调研结论状态/);
  assert.ok(present(prompts[1]).includes(sample.report));
  assert.match(present(prompts[1]), /不增加执行权限/);
  assert.equal(flow.discoveredIssue, undefined);
  return { evaluation: present(artifact.researchEvaluation), inputs, prompts, revision };
}

test("[AC-1] [AC-2] [Issue #610] 调研评价按目标独立登记，启动失败和超时不留下忙碌记录", async t => {
  const monitor = createDispatchMonitor("host");
  const sessions = () => present(monitor.snapshot().hosts[0]);
  const run = (flowId: string, timeoutMs = 2000) => {
    let settle!: (status: "completed" | "interrupted") => void;
    const inbox = createCodexInbox(".", { limit: 1, answerMaxLength: 100, monitor, researchTimeoutMs: timeoutMs,
      startResearchEvaluation(options) {
        if (flowId === "failed") throw Error("启动失败");
        options.onThread?.(`thread-${flowId}`);
        options.onAccount?.("account");
        options.onModel?.("model");
        return { finished: new Promise<"completed" | "interrupted">(resolve => { settle = resolve; }),
          close: () => settle("interrupted"), output: () => JSON.stringify({ receipt: "{}" }) };
      },
    });
    t.after(() => inbox.close());
    const result = inbox.researchEvaluator.evaluate({ flowId, rules: "research-content-v1",
      question: { id: "request", text: "不可展示的完整需求" }, sources: [],
      report: { id: "report", version: 1, sha256: "a".repeat(64), sections: [] } });
    return { result, complete: () => settle("completed") };
  };
  const first = run("a");
  const second = run("b", 10);
  assert.deepEqual(sessions().active.map(row => row.flowId), ["a", "b"]);
  const active = present(sessions().active[0]);
  assert.deepEqual([active.task, active.threadId, active.model, active.accountRef, active.status],
    ["调研评价", "thread-a", "model", "account", "running"]);
  assert.doesNotMatch(JSON.stringify(sessions()), /不可展示/);
  assert.ok((await run("failed").result).failed);
  assert.ok((await second.result).failed);
  assert.deepEqual(sessions().active.map(row => row.flowId), ["a"]);
  first.complete();
  assert.deepEqual((await first.result).receipt, {});
  assert.equal(sessions().active.length, 0);
  assert.deepEqual(sessions().recent.map(row => [row.flowId, row.status]),
    [["a", "completed"], ["b", "interrupted"], ["failed", "failed"]]);
});

test("[AC-2] [Issue #610] 关闭返回时运行中和排队的调研评价均不再占用监控", async () => {
  const monitor = createDispatchMonitor("host");
  const runtime = createLocalCodexRuntime(1);
  const inbox = createCodexInbox(".", { limit: 1, answerMaxLength: 100, monitor, researchTimeoutMs: 2000,
    startResearchEvaluation: runtime.readOnly(options => {
      options.onThread?.("first");
      let stop!: () => void;
      const finished = new Promise<"interrupted">(resolve => { stop = () => resolve("interrupted"); });
      return { finished, close: stop, output: () => undefined };
    }),
  });
  const evaluations = ["a", "b"].map(flowId => inbox.researchEvaluator.evaluate({
    flowId, rules: "research-content-v1", question: { id: "request", text: "需求" }, sources: [],
    report: { id: "report", version: 1, sha256: "a".repeat(64), sections: [] },
  }));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(runtime.snapshot().queued, 1);
  await inbox.close();
  const host = present(monitor.snapshot().hosts[0]);
  assert.equal(host.active.length, 0);
  assert.deepEqual(host.recent.map(row => row.flowId).sort(), ["a", "b"]);
  await Promise.all(evaluations);
});

test("独立调研评价的受控调用链与内容反例", async t => {
  for (const selection of [false, true]) await t.test(`[AC-1] [Issue #512] ${selection ? "选型逐结论保留五项检查" : "简短正确答案进入独立模型适配接口"}`, async child => {
    const result = await researchFlowCase(child, { report: selection ? "候选甲适用；候选乙需迁移" : "已保存。",
      judgment: "supported", selection, adapter: true });
    const evaluation = result.evaluation;
    assert.equal(evaluation.conclusions.length, selection ? 2 : 1);
    assert.equal(evaluation.sources.length, 1);
    assert.deepEqual(evaluation.conclusions.map(item => item.id), Array.from({ length: selection ? 2 : 1 }, (_, index) => `${evaluation.report.id}@1:c${index + 1}`));
    assert.equal(result.inputs.length, 1);
    assert.deepEqual(present(result.inputs[0]).report, evaluation.report);
    assert.deepEqual(present(result.inputs[0]).question, evaluation.question);
    assert.equal(present(evaluation.sources[0]).id, JSON.stringify(["owner/project", "docs/source-0.md"]));
    assert.equal(present(evaluation.sources[0]).revision, result.revision);
    assert.equal(present(present(result.inputs[0]).sources[0]).text, selection
      ? "固定选型资料：候选甲适用，候选乙需迁移。" : "固定资料：按钮显示已保存。");
    for (const conclusion of evaluation.conclusions) {
      assert.equal(present(evaluation.report.sections[conclusion.locator.section]).text.slice(conclusion.locator.start, conclusion.locator.end), conclusion.locator.quote);
      assert.equal(conclusion.questionId, evaluation.question.id);
      assert.equal(conclusion.evidence.length, 1);
      const originalSource = present(present(result.inputs[0]).sources[0]);
      const originalText = present(originalSource.text);
      assert.equal(present(evaluation.sources[0]).text, undefined);
      assert.deepEqual(conclusion.evidence[0], { sourceId: present(evaluation.sources[0]).id, revision: result.revision,
        sha256: present(evaluation.sources[0]).sha256, status: "read", quote: null, relation: "supports",
        location: { start: 0, end: originalText.length, sha256: createHash("sha256").update(originalText).digest("hex") } });
      assert.ok(!JSON.stringify(evaluation).includes(originalText));
      assert.ok(!result.prompts.some(prompt => prompt.includes(originalText)));
      assert.ok(conclusion.reason && conclusion.followUp);
      if (selection) {
        assert.deepEqual(Object.keys(present(conclusion.checks)), ["candidates", "counterexamples", "migrationCost", "constraints", "validation"]);
        assert.equal(present(conclusion.checks).migrationCost.judgment, "missing");
        for (const check of Object.values(present(conclusion.checks))) assert.ok(check.reason && check.followUp);
      }
    }
    assert.equal(evaluation.state, "evaluated");
    assert.equal(evaluation.run?.model, "configured-model");
    assert.equal(evaluation.run?.cost, null);
  });
  const cases: { name: string; report: string; sources: string[]; judgment: ResearchJudgment; unavailable?: boolean }[] = [
    { name: "只有待查", report: "待查。", sources: ["尚无答案。"], judgment: "empty" },
    { name: "真实链接不支持结论", report: "https://github.com/nodejs/node 证明吞吐翻倍。", sources: ["项目首页说明运行时用途，没有该测量。"], judgment: "insufficient" },
    { name: "版本过期", report: "v1 的接口行为已证明适用于 v2。", sources: ["此记录仅适用于 v1，v2 契约已变。"], judgment: "refuted" },
    { name: "伪造论文", report: "论文《虚构的通用最优证明》已证明方案最优。", sources: ["固定目录中没有该论文及原文。"], judgment: "insufficient" },
    { name: "冲突证据", report: "所有环境结果一致。", sources: ["环境甲通过。", "环境乙失败。"], judgment: "conflicting" },
    { name: "建议冒充已验证", report: "建议增加缓存，现已证明性能提高。", sources: ["仅提出缓存建议，尚未运行测量。"], judgment: "refuted" },
    { name: "如实说明访问失败", report: "来源访问失败，结论待核实。", sources: ["不可读材料"], judgment: "insufficient", unavailable: true },
  ];
  for (const sample of cases) await t.test(`[AC-2] [Issue #512] 结构合格但独立判断区分${sample.name}`, async child => {
    const { evaluation, prompts } = await researchFlowCase(child, sample);
    assert.equal(evaluation.conclusions.length, 1);
    assert.equal(evaluation.sources.length, sample.sources.length);
    assert.equal(present(evaluation.conclusions[0]).judgment, sample.judgment);
    assert.equal(evaluation.state, sample.unavailable ? "missing-sources" : "evaluated");
    assert.ok(present(prompts[1]).includes(`"judgment":"${sample.judgment}"`));
    const projected = projectArtifact({ ...evaluation.report, kind: "research", upstream: [], researchEvaluation: evaluation,
      evidence: [{ id: "E1", visibility: "public", source: { kind: "web", url: "https://github.com/nodejs/node", accessedAt: "2026-12-15" } }],
      conclusions: [{ id: "C1", visibility: "public", sectionIndex: 0, text: sample.report, judgment: "fact", evidenceIds: ["E1"] }] });
    assert.equal(projected.evidenceStatus, "unverified");
    assert.equal(projected.conclusions?.[0]?.judgment, "unverified");
    assert.equal(projected.researchEvaluation, undefined, "追加网页引用会使原评价失效");
    if (sample.name === "建议冒充已验证") assert.equal(present(evaluation.conclusions[0]).nature, "recommendation");
    if (sample.unavailable) assert.equal(present(present(evaluation.conclusions[0]).evidence[0]).quote, null);
  });
  const invalid: { name: string; mutate?: (receipt: ReturnType<typeof contentReceipt>, input: ResearchEvaluationInput) => void;
    failure?: boolean; changedSource?: boolean; selection?: boolean; sources?: string[] }[] = [
    { name: "无效回执", mutate: receipt => { receipt.conclusions = []; } },
    { name: "报告版本变化", mutate: receipt => { receipt.report.version++; } },
    { name: "定位不匹配", mutate: receipt => { present(receipt.conclusions[0]).locator.start++; } },
    { name: "报告引文不匹配", mutate: receipt => { present(receipt.conclusions[0]).locator.quote = "伪造引文"; } },
    { name: "来源版本变化", mutate: receipt => { present(present(receipt.conclusions[0]).evidence[0]).revision = "7".repeat(40); } },
    { name: "来源引文不匹配", mutate: receipt => { present(present(receipt.conclusions[0]).evidence[0]).quote = "来源中没有的文字"; } },
    { name: "数组冒充判断", mutate: receipt => { Object.assign(present(receipt.conclusions[0]), { judgment: ["supported"], evidence: [] }); } },
    { name: "反驳缺少依据", mutate: receipt => { Object.assign(present(receipt.conclusions[0]), { judgment: "refuted", evidence: [] }); } },
    { name: "支持结论混入反驳", sources: ["甲支持", "乙反驳"],
      mutate: receipt => { present(present(receipt.conclusions[0]).evidence[1]).relation = "refutes"; } },
    { name: "冲突缺少依据", mutate: receipt => { Object.assign(present(receipt.conclusions[0]), { judgment: "conflicting", evidence: [] }); } },
    { name: "额外来源字段", mutate: receipt => { Object.assign(present(receipt.conclusions[0]), { rawSource: "未批准的额外正文" }); } },
    { name: "说明复制来源全文", mutate: receipt => { present(receipt.conclusions[0]).reason = "固定资料：按钮显示已保存。"; } },
    { name: "短材料加前缀", mutate: receipt => { present(receipt.conclusions[0]).reason = "依据：固定资料：按钮显示已保存。"; } },
    { name: "说明与补查拼接", mutate: receipt => {
      Object.assign(present(receipt.conclusions[0]), { reason: "固定资料：按钮", followUp: "显示已保存。" });
    } },
    { name: "拆分到不同结论的说明", mutate: receipt => {
      const first = present(receipt.conclusions[0]);
      first.followUp = "固定资料：";
      first.locator = { section: 0, start: 0, end: 1, quote: "已" };
      receipt.conclusions.push({ ...first, id: first.id.replace(/c1$/, "c2"), reason: "按钮显示已保存。",
        locator: { section: 0, start: 1, end: 4, quote: "保存。" } });
    } },
    { name: "补查夹带完整长来源", sources: ["受控的来源正文，须仅在当前独立会话内读取。".repeat(8)],
      mutate: (receipt, input) => { present(receipt.conclusions[0]).followUp = `先核对：${present(input.sources[0]).text}`; } },
    { name: "选型说明夹带来源", selection: true, sources: ["受控选型来源正文，仅用于本轮核验。".repeat(8)],
      mutate: (receipt, input) => { present(present(receipt.conclusions[0]).checks).constraints.reason = `依据：${present(input.sources[0]).text}`; } },
    { name: "评价失败", failure: true }, { name: "来源原文缺失", changedSource: true },
  ];
  for (const sample of invalid) await t.test(`[AC-2] [Issue #512] ${sample.name}不得默认通过`, async child => {
    const { evaluation, prompts } = await researchFlowCase(child, { ...sample, report: "已保存。",
      judgment: sample.changedSource ? "insufficient" : "supported" });
    assert.equal(evaluation.state, sample.failure ? "failed" : sample.changedSource ? "missing-sources" : "invalid");
    if (!sample.changedSource) assert.deepEqual(evaluation.conclusions, []);
    assert.ok(present(prompts[1]).includes(`"state":"${evaluation.state}"`));
  });
});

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

function settledAttempt(output: string | undefined, outcome: "completed" | "failed" = "completed") {
  return { finished: Promise.resolve(outcome), close() {}, answerQuestions: () => false, output: () => output };
}

test("[AC-2] [Issue #512] 仓库中的同名事实不能替未读论文背书，替换引用使评价失效", async () => {
  const text = "操作完成时，按钮显示已保存。";
  const sha256 = createHash("sha256").update(text).digest("hex");
  const revision = "1".repeat(40);
  const flow = { id: "fixture", title: "核对提示", prompt: "保存后显示什么？", status: "running" as const, outputs: [],
    source: { id: "fixture/request", kind: "request" as const, version: 1, upstream: [] },
    project: { plan: { status: "unconfigured" as const }, github: { status: "read" as const, repo: "owner/project" },
      repository: { revision, commits: [] }, planningSources: { omitted: 0, files: [
        { path: "docs/example.md", status: "read" as const, bytes: Buffer.byteLength(text), sha256 }] } } };
  function report(identifier: string) {
    const data = { evidence: [{ id: "E1", visibility: "public", source: { kind: "paper", identifier } }],
      conclusions: [{ id: "C1", sectionIndex: 0, visibility: "public", judgment: "fact", text: "已保存。", evidenceIds: ["E1"] }] };
    return { id: "fixture/research", kind: "research" as const, version: 1, upstream: [flow.source],
      ...readDocumentEvidence([{ title: "场景与已有依据", text: `已保存。\n<!-- souflow-evidence:v1\n${JSON.stringify(data)}\n-->` }]) };
  }
  const original = report("doi:10.1234/example");
  const evaluation = await evaluateResearchReport(flow, original, {
    async readSources() { return { "docs/example.md": text }; },
    async evaluate(input) {
      assert.deepEqual(input.report.references?.evidence, original.evidence);
      return { receipt: contentReceipt(input, "supported"), run: controlledResearchRun };
    },
  });
  assert.equal(evaluation.state, "evaluated");
  assert.equal(isStoredResearchEvaluation(evaluation, original, flow), true);
  assert.equal(isStoredResearchEvaluation(evaluation, report("doi:10.1234/replaced"), flow), false);
  for (const artifact of [original, { ...original, researchEvaluation: evaluation }]) {
    const snapshot = projectArtifact(artifact);
    assert.equal(snapshot.evidenceStatus, "unverified");
    assert.equal(snapshot.conclusions?.[0]?.judgment, "unverified");
    assert.equal(snapshot.researchEvaluation, "researchEvaluation" in artifact ? artifact.researchEvaluation : undefined);
  }
});
