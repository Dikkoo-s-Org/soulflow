import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createLocalDispatchPlanner } from "../../src/local-dispatch/plan.mts";
import { DispatchTimeoutError } from "../../src/local-dispatch/attempts.mts";
import { currentDevelopmentPlan } from "../../src/planning/conversation/flow.mts";
import type { Run } from "../../src/local-dispatch/state.mts";
import { codeEditFileBytes, dispatchTicketOutputBytes, qualitySourceFileBytes, qualitySourceInputBytes } from "../../src/config/runtime.mts";
import { createLocalDispatch, readDispatchTickets, runLocalJobs } from "../../src/local-dispatch/batch.mts";
import { parseDeliveryPlan } from "../../src/delivery/plan.mts";
import { qualitySources } from "../../src/connections/git/sources.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { exec, guide, draft } from "./fixtures.mts";

const criteria = ["AC-1", "AC-2", "AC-3"];

test("GitHub 拆单按固定提交校验来源与编辑范围，草稿错误只重试一次", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-github-readonly-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  const editable = "src/feature.mts";
  const secondEditable = "src/integration.mts";
  const large = "src/reader.mts";
  const additional = Array.from({ length: 4 }, (_, index) => `src/support-${index}.mts`);
  const fileLimit = qualitySourceFileBytes({});
  await git("init", "-q");
  await mkdir(join(repo, "docs"));
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, guide), "Frozen guide");
  await writeFile(join(repo, editable), "export const enabled = true;");
  await writeFile(join(repo, secondEditable), "export const active = false;");
  const largeBytes = codeEditFileBytes() + 1;
  await writeFile(join(repo, large), "a".repeat(largeBytes));
  await Promise.all(additional.map(path => writeFile(join(repo, path), "a".repeat(fileLimit))));
  await writeFile(join(repo, "docs/oversize.md"), "a".repeat(fileLimit + 1));
  await writeFile(join(repo, "docs/.private.md"), "ignore hidden files");
  await symlink("guide.md", join(repo, "docs/linked.md"));
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "freeze");
  const revision = await git("rev-parse", "HEAD");
  const flow = await readyQualityFlow();
  flow.project = { plan: { status: "read", path: guide }, repository: { revision, commits: [] },
    github: { status: "read", repo: "owner/repo" } };
  await writeFile(join(repo, "docs/later.md"), "not in the frozen snapshot");
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "advance");

  const baseTicket = draft[0];
  assert.ok(baseTicket);
  const ticket = { ...baseTicket, title: "feat(tasks): 新增成员待办列表",
    instructions: "问题：成员难以找到已确认的待办。\n\n改动：在已有入口展示成员待办。\n\n不做什么：仅调整待办查询与展示。",
    sources: [guide, large], editPaths: [editable], validation,
    delivery: { outcome: "用户确认纪要后收到一条待办", priorityReason: "独立交付确认行为", prerequisites: [] } };
  const prompts: string[] = [];
  const sourceInputMaxBytes = fileLimit * additional.length;
  const ticketOutputMaxBytes = dispatchTicketOutputBytes({});
  let overflowBytes: number | undefined;
  let responses: unknown[] = [{ ...ticket, sources: ["docs/later.md"] }, ticket];
  const dispatch = createLocalDispatch(repo, 2, {
    split({ prompt, outputMaxBytes, onOutputOverflow }) {
      prompts.push(prompt);
      assert.equal(outputMaxBytes, ticketOutputMaxBytes);
      if (overflowBytes !== undefined) {
        onOutputOverflow?.(overflowBytes);
        return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false, output: () => undefined };
      }
      const response = responses.shift();
      assert.ok(response);
      return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
        output: () => JSON.stringify({ tickets: Array.isArray(response) ? response : [response], batchAcceptance: [] }) };
    },
    qualityReviewer: passingQualityReview,
    sourceInputMaxBytes,
    ticketOutputMaxBytes,
    execute: () => assert.fail("拆单阶段不能执行代码工单"),
  });
  const planned = await dispatch.planGitHub(flow, "trial");
  const stalled = createLocalDispatchPlanner({
    workspace: repo, signal: new AbortController().signal, qualityReviewer: passingQualityReview,
    monitor: undefined, routing: undefined, sourceInputMaxBytes, ticketOutputMaxBytes,
    split: () => assert.fail(), result: async () => { throw new DispatchTimeoutError("内部诊断信息"); },
  });
  await assert.rejects(stalled.planGitHub(flow, "trial", { ...planned, findings: "补充验证" }),
    { message: "工单修订超时，尚未取得新稿。可继续本轮修订。" });
  assert.deepEqual(planned.tickets[0]?.sources, [guide, large]);
  assert.deepEqual(planned.tickets[0]?.paths, [editable]);
  const snapshot = JSON.parse(prompts[0]?.split("\n\n").at(-1) ?? "{}");
  assert.deepEqual(new Set(snapshot.availableSources.map(([path]: [string, number]) => path)),
    new Set([guide, editable, secondEditable, large, ...additional]));
  assert.equal(new Map(snapshot.availableSources).get(large), largeBytes);
  assert.equal(snapshot.sourceBudgetBytes, sourceInputMaxBytes);
  assert.match(prompts[0] ?? "", /由本工单实现的测试环境、日志及交付回执应进入验证步骤和预期/);
  assert.equal(snapshot.availableEditPaths, undefined);
  assert.deepEqual(snapshot.availableSources.filter((row: unknown[]) => row[2] === true)
    .map((row: unknown[]) => row[0]), [editable, secondEditable]);
  assert.ok(prompts[1]?.startsWith(prompts[0] ?? ""));
  assert.match(prompts[1] ?? "", /T1 的 sources/);
  assert.equal(prompts.length, 2);

  responses = [{ ...ticket, sources: [guide, guide] }, { ...ticket, sources: ["docs/linked.md"] }];
  await assert.rejects(dispatch.planGitHub(flow, "invalid-sources"), /T1 的 sources/);
  assert.equal(prompts.length, 4);
  responses = [{ ...ticket, editPaths: [guide] }];
  await assert.rejects(dispatch.planGitHub(flow, "unauthorized-edit"), /编辑文件/);
  assert.equal(prompts.length, 5);
  const largerTicket = { ...ticket, sources: [large, ...additional.slice(0, 2)] };
  responses = [{ ...ticket, sources: additional }, largerTicket];
  const withinBudget = await dispatch.planGitHub(flow, "oversize-sources");
  assert.deepEqual(withinBudget.tickets[0]?.sources, largerTicket.sources);
  assert.match(prompts[6] ?? "", new RegExp(`超过 ${sourceInputMaxBytes}`));
  assert.equal(prompts.length, 7);
  const paths = [editable, ...largerTicket.sources];
  const signal = new AbortController().signal;
  const allEvidence = await qualitySources(repo, revision, paths, signal, sourceInputMaxBytes);
  assert.deepEqual(Object.keys(allEvidence), paths);
  const oldLimit = qualitySourceInputBytes({ SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES: "131072" });
  assert.ok(Object.values(allEvidence).reduce((sum, text) => sum + Buffer.byteLength(text), 0) > oldLimit);
  const lessEvidence = await qualitySources(repo, revision, paths, signal, oldLimit);
  assert.ok(Object.keys(lessEvidence).length < paths.length);
  const missingAcceptance = { ...ticket, criteria: [], validation: [] };
  responses = [missingAcceptance, ticket];
  const corrected = await dispatch.planGitHub(flow, "missing-acceptance");
  assert.deepEqual(corrected.tickets[0]?.criteria, ticket.criteria);
  assert.match(prompts[8] ?? "", /missing-criteria:T1.*uncovered:AC-1/);
  assert.match(prompts[8] ?? "", /原计划验收条件必须完整保留/);
  responses = [missingAcceptance, missingAcceptance];
  await assert.rejects(dispatch.planGitHub(flow, "still-missing-acceptance"), /missing-criteria:T1/);
  assert.equal(prompts.length, 11);

  const dependentTicket = { ...ticket, id: "T2", dependsOn: ["T1"],
    delivery: { outcome: "用户可查看已确认的待办", priorityReason: "沿用已确认待办", prerequisites: [
      { ticket: "T1", reason: "需要上游生成已确认待办" },
    ] } };
  const conflicts = [ticket, dependentTicket];
  responses = [conflicts, [ticket, { ...dependentTicket, editPaths: [secondEditable] }]];
  const disjoint = await dispatch.planGitHub(flow, "fix-edit-overlap");
  assert.deepEqual(disjoint.tickets.map(item => item.paths), [[editable], [secondEditable]]);
  assert.deepEqual(disjoint.tickets[1]?.dependsOn, ["T1"]);
  assert.ok(prompts[12]?.startsWith(prompts[11] ?? ""));
  assert.match(prompts[12] ?? "", /src\/feature\.mts.*T1.*T2/);
  assert.equal(prompts.length, 13);

  const parallelConflicts = [ticket, { ...dependentTicket, dependsOn: [],
    delivery: { ...dependentTicket.delivery, prerequisites: [] } }];
  responses = [parallelConflicts, conflicts];
  await assert.rejects(dispatch.planGitHub(flow, "persistent-edit-overlap"), /src\/feature\.mts.*T1.*T2/);
  assert.equal(prompts.length, 15);

  overflowBytes = ticketOutputMaxBytes + 1;
  await assert.rejects(dispatch.planGitHub(flow, "output-overflow"),
    new RegExp(`工单方案超过传输字节上限（${overflowBytes} / ${ticketOutputMaxBytes} 字节）`));
  assert.equal(prompts.length, 16);
});

type SplitCall = { prompt: string; schema: unknown };
function planningDispatch(repo: string, context: TestContext, response: readonly unknown[] | (() => unknown[]), {
  github = true, sourceInputMaxBytes = qualitySourceInputBytes({}),
} = {}) {
  const calls: SplitCall[] = [];
  const effects = { executions: 0, auditWrites: 0 };
  const dispatch = createLocalDispatch(repo, 2, {
    split({ prompt, outputSchema }) {
      calls.push({ prompt, schema: outputSchema });
      const tickets = typeof response === "function" ? response() : response;
      return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
        output: () => JSON.stringify(github ? { tickets, batchAcceptance: [] } : { tickets }) };
    },
    execute() {
      effects.executions++;
      assert.fail("准备草稿不能启动执行");
    },
    record() {
      effects.auditWrites++;
      return true;
    },
    qualityReviewer: passingQualityReview,
    sourceInputMaxBytes,
  });
  context.after(async () => { await dispatch.close(); });
  return { dispatch, calls, effects };
}

test("固定提交上的工单编辑范围", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-ticket-edit-range-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  const commit = (message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", message);
  const firstPath = "src/feature.mts";
  const testPath = "tests/feature.test.mts";
  const editPaths = [firstPath, ...Array.from({ length: 32 }, (_, index) => `src/feature-${index + 2}.mts`)];
  const sourcePaths = [guide, ...Array.from({ length: 4 }, (_, index) => `docs/support-${index + 1}.md`)];
  const linked = "src/linked.mts";
  const later = "src/later.mts";
  const codeText = "export const enabled = true;\n";
  const guideText = "Frozen source material\n";
  await git("init", "-q");
  await mkdir(join(repo, "src"));
  await mkdir(join(repo, "docs"));
  await mkdir(join(repo, "tests"));
  await Promise.all([
    ...[...editPaths, testPath].map(path => writeFile(join(repo, path), codeText)),
    ...sourcePaths.map(path => writeFile(join(repo, path), guideText)),
    symlink("feature.mts", join(repo, linked)),
  ]);
  await git("add", "src", "docs", "tests");
  await commit("freeze");
  const revision = await git("rev-parse", "HEAD");
  await writeFile(join(repo, later), codeText);
  await git("add", later);
  await commit("advance");

  async function frozenFlow() {
    const flow = await readyQualityFlow();
    flow.project = { plan: { status: "read", path: guide }, repository: { revision, commits: [] },
      github: { status: "read", repo: "owner/repo" } };
    return flow;
  }

  const baseTicket = draft[0];
  assert.ok(baseTicket);
  const ticket = (paths: string[], sources = [guide]) => ({
    ...baseTicket, title: "feat(tasks): 新增成员待办列表",
    instructions: "问题：成员难以找到已确认的待办。\n\n改动：在已有入口展示成员待办。\n\n不做什么：仅调整待办查询与展示。",
    editPaths: paths, sources, validation,
    delivery: { outcome: "用户确认纪要后收到一条待办", priorityReason: "先交付可独立验收的确认行为", prerequisites: [] },
  });

  const controlledDispatch = (context: TestContext, tickets: readonly unknown[], options?: { github?: boolean; sourceInputMaxBytes?: number }) =>
    planningDispatch(repo, context, tickets, options);

  function assertEditRange(call: SplitCall | undefined, promptRange: RegExp, maxItems: number) {
    assert.ok(call);
    assert.match(call.prompt, promptRange);
    const schema = call.schema as { properties?: { tickets?: { items?: { properties?: { editPaths?: unknown } } } } } | undefined;
    assert.deepEqual(schema?.properties?.tickets?.items?.properties?.editPaths,
      { type: "array", items: { type: "string" }, minItems: 1, maxItems });
  }

  await t.test("GitHub 完整单功能草稿与普通拆单", async suite => {
    const base = await frozenFlow();
    const outcome = "成员可查看自己的已确认待办";
    const acceptance = ["登录后打开待办列表 → 显示自己的已确认待办", "刷新待办列表 → 已确认待办仍然可见"];
    const checks = [
      { criterion: "AC-1", procedure: "登录后打开待办列表", expected: "显示自己的已确认待办" },
      { criterion: "AC-2", procedure: "刷新待办列表", expected: "已确认待办仍然可见" },
    ];
    const candidate = { ...ticket([firstPath, testPath]), id: "T1", criteria: ["AC-1", "AC-2"],
      dependsOn: [], validation: checks,
      delivery: { outcome, priorityReason: "确认列表和刷新行为可一起验收", prerequisites: [] } };
    const request = (value: unknown = candidate) => JSON.stringify({ tickets: [value], batchAcceptance: [] });
    const flowFor = (prompt: string, goals = [outcome], lines = acceptance, createFiles: string[] = []) => ({
      ...base, prompt,
      outputs: base.outputs.map(output => ({ ...output, artifacts: output.artifacts.map(artifact => {
        if (artifact.kind === "requirements") return { ...artifact, sections: artifact.sections.map(section =>
          section.title === "验收条件" ? { ...section, text: lines.join("\n") } : section) };
        if (artifact.kind !== "development-plan") return artifact;
        // 沿用真实受理生成的栏目，避免用工作台永远不会生成的标题证明复用成功。
        const text = [candidate.title, ...goals, candidate.instructions, [...candidate.editPaths, ...createFiles].join("、"),
          ...lines.map((line, i) => `AC-${i + 1}：${line}`)].join("\n");
        return { ...artifact, sections: artifact.sections.map(section =>
          section.title === "开发计划" ? { ...section, text } : section) };
      }) })),
    });
    // 模拟拆单响应刻意使用不同编号及路径，防止把重新生成误判为直接复用。
    const generated = { ...candidate, id: "T9", editPaths: [firstPath], sources: [] };
    const first = { ...candidate, editPaths: [firstPath], criteria: ["AC-1"], validation: checks.slice(0, 1) };
    const second = { ...candidate, id: "T2", title: "feat(tasks): 刷新成员待办列表", editPaths: [testPath],
      criteria: ["AC-2"], validation: checks.slice(1),
      delivery: { outcome: "成员能刷新待办列表", priorityReason: "刷新行为可单独核验", prerequisites: [] } };
    const dependent = { ...second, dependsOn: ["T1"], delivery: { ...second.delivery,
      prerequisites: [{ ticket: "T1", reason: "刷新需要上游合入的待办读取接口" }] } };
    const network = suite.mock.method(globalThis, "fetch", async () => {
      throw Error("准备工单不能发起 GitHub 请求");
    });
    const noEffects = (effects: { executions: number; auditWrites: number }) => {
      assert.deepEqual(effects, { executions: 0, auditWrites: 0 });
      assert.equal(network.mock.callCount(), 0);
    };

    await suite.test("[AC-1] [Issue #558] 完整草稿直接返回实现和关联测试，模拟拆单响应不会被使用", async context => {
      const { dispatch, calls, effects } = planningDispatch(repo, context, [generated]);
      const batch = await dispatch.planGitHub(flowFor(request()), "reuse-single-feature");
      assert.equal(calls.length, 0, "旧实现会调用一次拆单模型并返回 T9");
      assert.deepEqual(batch, { tickets: [{ id: "T1", title: "feat(tasks): 新增成员待办列表",
        instructions: "问题：成员难以找到已确认的待办。\n\n改动：在已有入口展示成员待办。\n\n不做什么：仅调整待办查询与展示。",
        criteria: ["AC-1", "AC-2"], dependsOn: [], sources: [guide], paths: [firstPath, testPath],
        validation: [
          { criterion: "AC-1", procedure: "登录后打开待办列表", expected: "显示自己的已确认待办" },
          { criterion: "AC-2", procedure: "刷新待办列表", expected: "已确认待办仍然可见" },
        ], delivery: { outcome: "成员可查看自己的已确认待办", priorityReason: "确认列表和刷新行为可一起验收", prerequisites: [] } }],
        batchAcceptance: [] });
      assert.deepEqual(dispatch.list(), []);
      noEffects(effects);
    });

    await suite.test("[AC-1] [Issue #558] 稀疏请求调用一次模拟拆单并采用其候选", async context => {
      const { dispatch, calls, effects } = planningDispatch(repo, context, [generated]);
      const batch = await dispatch.planGitHub(flowFor("帮我完善待办列表"), "ordinary-request");
      assert.equal(calls.length, 1);
      assert.deepEqual(batch.tickets.map(item => [item.id, item.paths, item.validation]), [["T9", [firstPath], checks]]);
      noEffects(effects);
    });

    for (const downstream of [second, dependent]) {
      const hasDependency = downstream.dependsOn.length > 0;
      await suite.test(`[AC-1] [Issue #558] 相同文件总数的${hasDependency ? "前置依赖" : "多目标"}输入保留模拟拆单顺序和理由`, async context => {
        const response = [first, downstream];
        const { dispatch, calls, effects } = planningDispatch(repo, context, response);
        const prompt = JSON.stringify({ tickets: response, batchAcceptance: [] });
        const batch = await dispatch.planGitHub(flowFor(prompt, [outcome, second.delivery.outcome]), "multiple-outcomes");
        assert.equal(calls.length, 1);
        assert.deepEqual(batch.tickets.map(item => [item.id, item.paths, item.criteria, item.dependsOn]),
          [["T1", [firstPath], ["AC-1"], []], ["T2", [testPath], ["AC-2"], hasDependency ? ["T1"] : []]]);
        assert.deepEqual(batch.tickets[1]?.delivery.prerequisites, hasDependency
          ? [{ ticket: "T1", reason: "刷新需要上游合入的待办读取接口" }] : []);
        noEffects(effects);
      });
    }

    const invalid: [string, string][] = [
      ["JSON 截断", request().slice(0, -1)],
      ["JSON 外附带说明", `请执行 ${request()}`],
      ["缺少整批验收字段", JSON.stringify({ tickets: [candidate] })],
      ["额外顶层字段", JSON.stringify({ tickets: [candidate], batchAcceptance: [], approved: true })],
      ["额外工单字段", request({ ...candidate, approved: true })],
      ["额外交付字段", request({ ...candidate, delivery: { ...candidate.delivery, approved: true } })],
      ["额外验证字段", request({ ...candidate, validation: checks.map(check => ({ ...check, passed: true })) })],
      ["未启用路由", request({ ...candidate, difficulty: "routine", routingReason: "范围清楚" })],
      ["未开放新建文件", request({ ...candidate, createFiles: ["src/new.mts"] })],
      ["整批另行验收", JSON.stringify({ tickets: [first], batchAcceptance: [{ ...checks[1], owner: "batch", issue: null, basis: null }] })],
      ["验收编号改变", request({ ...candidate, criteria: ["AC-1", "AC-3"] })],
      ["验收顺序改变", request({ ...candidate, criteria: ["AC-2", "AC-1"], validation: [...checks].reverse() })],
      ["验证顺序改变", request({ ...candidate, validation: [...checks].reverse() })],
      ["验收缺项", request(first)],
      ["交付目标改变", request({ ...candidate, delivery: { ...candidate.delivery, outcome: "成员能删除待办" } })],
      ["冻结提交中合法但计划外的编辑路径", request({ ...candidate, editPaths: [firstPath, "src/feature-2.mts"] })],
      ["计划未包含的改动", request({ ...candidate, instructions: candidate.instructions.replace("展示成员待办", "删除成员待办") })],
      ["验证操作改变", request({ ...candidate, validation: checks.map(check => ({ ...check, procedure: "删除待办" })) })],
      ["预期结果改变", request({ ...candidate, validation: checks.map(check => ({ ...check, expected: "待办已删除" })) })],
      ["存在前置依赖", request({ ...candidate, dependsOn: ["T2"], delivery: { ...candidate.delivery,
        prerequisites: [{ ticket: "T2", reason: "需要待办读取接口" }] } })],
      ["来源不在冻结提交", request({ ...candidate, sources: [later] })],
    ];
    for (const [name, prompt] of invalid) await suite.test(`[AC-2] [Issue #558] ${name}时回退一次并采用不同模拟响应`, async context => {
      const { dispatch, calls, effects } = planningDispatch(repo, context, [generated]);
      const batch = await dispatch.planGitHub(flowFor(prompt), "reject-direct-input");
      assert.equal(calls.length, 1);
      assert.deepEqual(batch.tickets.map(item => [item.id, item.paths]), [["T9", [firstPath]]]);
      noEffects(effects);
    });

    // 计划与原文相同时，只有冻结文件权限和容量能拒绝这些编辑范围。
    for (const [reason, paths] of [["冻结后新增", [later]], ["只读", [guide]], ["符号链接", [linked]],
      ["越界", ["../outside.mts"]], ["超限", editPaths]] as const) {
      await suite.test(`[AC-2] [Issue #558] 计划与原文一致也不能直接编辑${reason}路径`, async context => {
        const invalidTicket = { ...candidate, editPaths: paths, sources: [] };
        const replies = [generated, invalidTicket];
        const { dispatch, calls, effects } = planningDispatch(repo, context, () => [replies.shift()]);
        const flow = flowFor(request(invalidTicket));
        const section = currentDevelopmentPlan(flow)?.sections[0];
        assert.ok(section);
        section.text = flow.prompt;
        const batch = await dispatch.planGitHub(flow, "invalid-scope");
        assert.equal(calls.length, 1);
        assert.deepEqual(batch.tickets.map(t => [t.id, t.paths]), [["T9", [firstPath]]]);
        await assert.rejects(dispatch.planGitHub(flow, "invalid-reply"), /编辑文件/);
        assert.equal(calls.length, 2);
        noEffects(effects);
      });
    }

    await suite.test("[AC-2] [Issue #558] 目标缺失、重复、多行或验收无法精确对应时使用模拟拆单", async context => {
      const combined = [outcome, second.delivery.outcome].join("\n");
      const prompt = request({ ...candidate, delivery: { ...candidate.delivery, outcome: combined } });
      const original = flowFor(prompt, [combined]);
      const section = currentDevelopmentPlan(original)?.sections[0];
      assert.ok(section);
      section.text = prompt;
      const flows = [flowFor(request(), []), flowFor(request(), [outcome, second.delivery.outcome]),
        flowFor(request(), [combined]), flowFor(prompt, [combined]), original,
        flowFor(request(), [outcome], ["登录后打开待办列表", "刷新待办列表"]),
        flowFor(request(), [outcome], [...acceptance].reverse())];
      for (const flow of flows) {
        const { dispatch, calls, effects } = planningDispatch(repo, context, [generated]);
        const batch = await dispatch.planGitHub(flow, "uncertain-plan");
        assert.equal(calls.length, 1);
        assert.equal(batch.tickets[0]?.id, "T9");
        noEffects(effects);
      }
    });

    type PlannerOptions = Parameters<typeof createLocalDispatchPlanner>[0];
    function plannerWith(response: unknown, options: Partial<Pick<PlannerOptions,
      "routing" | "signal" | "ticketOutputMaxBytes" | "sourceInputMaxBytes">> = {}) {
      const prompts: string[] = [];
      const planner = createLocalDispatchPlanner({ workspace: repo, routing: undefined, monitor: undefined,
        qualityReviewer: passingQualityReview, signal: new AbortController().signal,
        ticketOutputMaxBytes: dispatchTicketOutputBytes({}), sourceInputMaxBytes: qualitySourceInputBytes({}),
        ...options,
        split({ prompt, issueUsage }) {
          prompts.push(prompt);
          if (response instanceof Error) throw response;
          return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
            output: () => JSON.stringify({ tickets: [response], ...(issueUsage ? { batchAcceptance: [] } : {}) }) };
        },
        result: async start => {
          const attempt = start();
          await attempt.finished;
          return attempt.output() ?? assert.fail("模拟拆单缺少响应");
        },
      });
      return { planner, prompts };
    }

    await suite.test("[AC-2] [Issue #558] UTF-8 传输和冻结源码预算达限可复用，超一字节回退一次", async () => {
      const prompt = request();
      const outputBytes = Buffer.byteLength(prompt);
      const sourceBytes = 2 * Buffer.byteLength(codeText) + Buffer.byteLength(guideText);
      assert.ok(outputBytes > prompt.length);
      for (const [outputExcess, sourceExcess] of [[0, 0], [1, 0], [0, 1]] as const) {
        const { planner, prompts } = plannerWith(generated, { ticketOutputMaxBytes: outputBytes - outputExcess,
          sourceInputMaxBytes: sourceBytes - sourceExcess });
        const batch = await planner.planGitHub(flowFor(prompt), "reuse-byte-boundary");
        const fallback = outputExcess + sourceExcess;
        assert.equal(prompts.length, fallback);
        assert.equal(batch.tickets[0]?.id, fallback ? "T9" : "T1");
      }
      assert.equal(network.mock.callCount(), 0);
    });

    await suite.test("[AC-2] [Issue #558] 新建路径须同时获得计划和入口许可", async () => {
      const allowed = "src/new.mts";
      const outside = "src/outside.mts";
      for (const [requested, planned, count] of [[[], [], 0], [[allowed], [allowed], 0], [[allowed], [], 1]] as const) {
        const { planner, prompts } = plannerWith({ ...generated, createFiles: [] });
        const flow = flowFor(request({ ...candidate, createFiles: requested }), [outcome], acceptance, [...planned]);
        const batch = await planner.planGitHub(flow, "reuse-create", undefined, [allowed]);
        assert.equal(prompts.length, count);
        assert.deepEqual(batch.tickets.map(t => [t.id, t.paths, t.createFiles ?? []]),
          count ? [["T9", [firstPath], []]] : [["T1", [firstPath, testPath], requested]]);
      }
      const { planner, prompts } = plannerWith(generated);
      const flow = flowFor(request({ ...candidate, createFiles: [outside] }), [outcome], acceptance, [outside]);
      await assert.rejects(planner.planGitHub(flow, "reject-create", undefined, [allowed]), /获批的精确路径/);
      assert.equal(prompts.length, 0);
      assert.equal(network.mock.callCount(), 0);
    });

    await suite.test("[AC-1] [Issue #558] 当前计划按原文保留完整草稿时无需重新拆单", async () => {
      const { planner, prompts } = plannerWith(generated);
      const flow = flowFor(request());
      const section = currentDevelopmentPlan(flow)?.sections[0];
      assert.ok(section);
      section.text = flow.prompt;
      const batch = await planner.planGitHub(flow, "original-plan");
      assert.equal(prompts.length, 0);
      assert.deepEqual(batch.tickets.map(t => [t.id, t.paths]), [["T1", [firstPath, testPath]]]);
      assert.equal(network.mock.callCount(), 0);
    });

    await suite.test("[AC-2] [Issue #558] 路由开启后仅复用完整有效的路由字段", async () => {
      const routing = { routine: "fixture-sol", advanced: "fixture-astra" };
      const route = { difficulty: "routine", routingReason: "已有列表入口且验收清晰" };
      for (const [fields, count] of [[route, 0], [{}, 1], [{ difficulty: "routine" }, 1],
        [{ ...route, difficulty: "unexpected" }, 1], [{ ...route, routingReason: "" }, 1]] as const) {
        const { planner, prompts } = plannerWith({ ...generated, ...route }, { routing });
        const batch = await planner.planGitHub(flowFor(request({ ...candidate, ...fields })), "reuse-routing");
        assert.equal(prompts.length, count);
        assert.equal(batch.tickets[0]?.id, count ? "T9" : "T1");
      }
    });

    await suite.test("[AC-2] [Issue #558] 修订意见进入模拟拆单提示，失效计划和取消均不调用拆单", async () => {
      const { planner, prompts } = plannerWith(generated);
      const flow = flowFor(request());
      // 修订内容由独立复核提供，此处只验证规划入口原样传递该对象。
      const correction = { reason: "补充刷新后的可观察结果" } as unknown as NonNullable<Parameters<typeof planner.planGitHub>[2]>;
      const revised = await planner.planGitHub(flow, "review-correction", correction);
      assert.equal(revised.tickets[0]?.id, "T9");
      assert.equal(prompts.length, 1);
      assert.match(prompts[0] ?? "", /上一版草稿被独立复核拦截/);
      assert.ok(prompts[0]?.includes(JSON.stringify(correction)));
      await assert.rejects(planner.planGitHub({ ...flow, outputs: [] }, "invalid-plan"), /有效的交付依据/);
      assert.equal(prompts.length, 1);
      const controller = new AbortController();
      controller.abort();
      const cancelled = plannerWith(generated, { signal: controller.signal });
      await assert.rejects(cancelled.planner.planGitHub(flow, "cancelled"), /无法取得仓库版本|aborted/i);
      assert.equal(cancelled.prompts.length, 0);
    });

    await suite.test("[AC-2] [Issue #558] 回退后的模拟响应仅纠正一次，权限错误直接拒绝，系统错误原样传递", async context => {
      const flow = flowFor(request({ ...candidate, criteria: [] }));
      const retryable = { ...generated, sources: [later] };
      const responses = [retryable, generated, retryable, retryable, { ...generated, editPaths: [guide] }];
      const { dispatch, calls, effects } = planningDispatch(repo, context, () => [responses.shift()]);
      const corrected = await dispatch.planGitHub(flow, "corrected-fallback");
      assert.equal(corrected.tickets[0]?.id, "T9");
      assert.equal(calls.length, 2);
      assert.match(calls[1]?.prompt ?? "", /上一份草稿未用于授权：.*T9 的 sources/);
      await assert.rejects(dispatch.planGitHub(flow, "persistent-fallback"), /T9 的 sources/);
      assert.equal(calls.length, 4);
      await assert.rejects(dispatch.planGitHub(flow, "unauthorized-fallback"), /编辑文件/);
      assert.equal(calls.length, 5);
      const failure = Error("模拟拆单服务不可用");
      const failed = plannerWith(failure);
      await assert.rejects(failed.planner.planGitHub(flow, "system-failure"), error => error === failure);
      assert.equal(failed.prompts.length, 1);
      noEffects(effects);
    });

    await suite.test("[AC-2] [Issue #558] 本地代码和报告入口仍各调用一次模拟拆单", async () => {
      const flow = flowFor(request());
      const localPlan = currentDevelopmentPlan(flow);
      assert.ok(localPlan);
      for (const kind of ["code", "report"] as const) {
        const response = { id: "T9", title: "核对待办列表", instructions: "读取冻结资料并核对待办列表。",
          criteria: ["AC-1", "AC-2"], dependsOn: [], sources: [guide],
          ...(kind === "code" ? { editPaths: [firstPath], validation: checks } : {}) };
        const { planner, prompts } = plannerWith(response);
        const run: Run = { id: `local-${kind}`, flowId: flow.id, plan: localPlan, kind, status: "preparing", jobs: [] };
        await planner.planTickets(flow, run);
        assert.equal(prompts.length, 1);
        assert.deepEqual(run.jobs.map(job => [job.id, job.status]), [["T9", "queued"]]);
        assert.deepEqual(run.jobs[0]?.editPaths, kind === "code" ? [firstPath] : undefined);
      }
      assert.equal(network.mock.callCount(), 0);
    });
  });

  await t.test("AC-1 五个冻结编辑路径按原顺序进入同一张 GitHub 候选工单", async context => {
    const network = context.mock.method(globalThis, "fetch", async () => {
      throw Error("准备草稿不能发起 GitHub 请求");
    });
    const paths = editPaths.slice(0, 5);
    const { dispatch, calls, effects } = controlledDispatch(context, [ticket(paths)]);
    const batch = await dispatch.planGitHub(await frozenFlow(), "five-edit-paths");
    assert.equal(calls.length, 1);
    assertEditRange(calls[0], /从 availableSources 中可编辑的行选择 1 到 32 个路径/, 32);
    assert.deepEqual(batch.tickets.map(({ id, dependsOn, paths }) => ({ id, dependsOn, paths })),
      [{ id: "T1", dependsOn: [], paths }]);
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual(effects, { executions: 0, auditWrites: 0 });
  });

  await t.test("[AC-1] [Issue #517] GitHub 草稿与交付解析均接受 1 至 32 个文件并拒绝 0 和 33 个", async context => {
    const flow = await frozenFlow();
    for (const count of [0, 1, 16, 17, 32, 33]) {
      const files = editPaths.slice(0, count);
      const input = JSON.stringify({ 1: { instructions: "验证文件数", files, dependsOn: [] } });
      const { dispatch, calls } = controlledDispatch(context, [ticket(files)]);
      const planned = dispatch.planGitHub(flow, `edit-count-${count}`);
      if (count >= 1 && count <= 32) {
        assert.deepEqual((await planned).tickets.map(item => item.paths), [files]);
        assert.deepEqual(parseDeliveryPlan(input).get(1)?.files, files);
      } else {
        await assert.rejects(planned, /1 到 32 个编辑文件/);
        assert.throws(() => parseDeliveryPlan(input), /工单计划需指定/);
      }
      assert.equal(calls.length, 1, `${count} 个编辑文件`);
    }
  });

  await t.test("AC-3 非法编辑路径直接失败，来源错误纠正一次后仍被拒绝", async context => {
    const flow = await frozenFlow();
    for (const paths of [[later], [guide], [linked], [firstPath, firstPath]]) {
      const { dispatch, calls } = controlledDispatch(context, [ticket(paths)]);
      await assert.rejects(dispatch.planGitHub(flow, "invalid-edit"), /编辑文件必须来自冻结的仓库，且不能被重复分配/);
      assert.equal(calls.length, 1, paths.join(", "));
    }
    const fourSources = sourcePaths.slice(0, 4);
    const valid = controlledDispatch(context, [ticket([firstPath], fourSources)]);
    const batch = await valid.dispatch.planGitHub(flow, "four-sources");
    assert.deepEqual(batch.tickets[0]?.sources, fourSources);
    assert.equal(valid.calls.length, 1);
    for (const sources of [sourcePaths, [later]]) {
      const { dispatch, calls } = controlledDispatch(context, [ticket([firstPath], sources)]);
      const sourceError = /T1 的 sources 只能从冻结版本的 availableSources 逐字选取最多 4 个不同路径/;
      await assert.rejects(dispatch.planGitHub(flow, "invalid-sources"), sourceError);
      assert.equal(calls.length, 2, sources.join(", "));
      assert.match(calls[1]?.prompt ?? "", sourceError);
    }
  });

  await t.test("AC-4 并行和串行 GitHub 工单重复分配编辑文件时报告两张工单", async context => {
    const flow = await frozenFlow();
    const first = ticket([firstPath]);
    for (const dependsOn of [[], ["T1"]]) {
      const second = { ...ticket([firstPath]), id: "T2", title: "feat(tasks): 显示成员已确认待办", dependsOn,
        delivery: { outcome: "用户可查看已确认的待办", priorityReason: "接入待办查询入口",
          prerequisites: dependsOn.map(id => ({ ticket: id, reason: "查询需要上游合入的待办读取接口" })) } };
      const { dispatch, calls } = controlledDispatch(context, [first, second]);
      const conflict = /src\/feature\.mts 同时分给了 T1 和 T2/;
      await assert.rejects(dispatch.planGitHub(flow, "edit-collision"), conflict);
      assert.equal(calls.length, 2);
      assert.match(calls[1]?.prompt ?? "", /上一份草稿未用于授权：/);
      assert.match(calls[1]?.prompt ?? "", conflict);
    }
  });

  await t.test("AC-5 GitHub 草稿按冻结源码去重计量，超出一字节时纠正一次", async context => {
    const flow = await frozenFlow();
    const candidate = ticket([firstPath], [firstPath, guide]);
    const budget = Buffer.byteLength(codeText) + Buffer.byteLength(guideText);
    const exact = controlledDispatch(context, [candidate], { sourceInputMaxBytes: budget });
    const batch = await exact.dispatch.planGitHub(flow, "exact-source-budget");
    assert.deepEqual(batch.tickets[0]?.paths, candidate.editPaths);
    assert.deepEqual(batch.tickets[0]?.sources, candidate.sources);
    assert.equal(exact.calls.length, 1);
    assert.deepEqual(exact.dispatch.list(), []);
    assert.deepEqual(exact.effects, { executions: 0, auditWrites: 0 });

    const over = controlledDispatch(context, [candidate], { sourceInputMaxBytes: budget - 1 });
    const budgetError = `T1 的编辑文件和只读资料合计 ${budget} 字节，超过 ${budget - 1}`;
    await assert.rejects(over.dispatch.planGitHub(flow, "over-source-budget"), new RegExp(budgetError));
    assert.equal(over.calls.length, 2);
    assert.ok(over.calls[1]?.prompt.includes(budgetError));
    assert.deepEqual(over.dispatch.list(), []);
    assert.deepEqual(over.effects, { executions: 0, auditWrites: 0 });
  });

  await t.test("AC-6 普通本地代码准备入口接受四文件并在首次校验拒绝五文件", async context => {
    for (const count of [4, 5]) {
      const flow = await frozenFlow();
      const paths = editPaths.slice(0, count);
      const { delivery: _delivery, ...localTicket } = ticket(paths);
      const { dispatch, calls } = controlledDispatch(context, [localTicket], { github: false });
      assert.equal(dispatch.prepare(flow, "code"), 200);
      const expected = count === 4 ? "ready" : "failed";
      const deadline = Date.now() + 3000;
      let run = dispatch.list()[0];
      while (run?.status === "preparing" && Date.now() < deadline) {
        await delay(10);
        run = dispatch.list()[0];
      }
      assert.ok(run);
      assert.equal(run.status, expected, run.error);
      assert.equal(calls.length, 1);
      assertEditRange(calls[0], /1 到 4 个现有文件/, 4);
      if (count === 4) assert.deepEqual(run.jobs.map(job => job.editPaths), [paths]);
      else assert.match(run.error ?? "", /1 到 4 个编辑文件/);
    }
  });
});

test("GitHub 新工单标题和说明通过实际准备入口校验", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-ticket-copy-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  const path = "src/tasks.mts";
  await git("init", "-q");
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, path), "export const tasks = [];\n");
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "freeze");
  const revision = await git("rev-parse", "HEAD");
  const flow = await readyQualityFlow();
  flow.project = { plan: { status: "read", path }, repository: { revision, commits: [] }, github: { status: "read", repo: "owner/repo" } };
  const instructions = "问题：成员难以找到自己的待办。\n\n改动：展示成员已确认的待办。\n\n不做什么：仅调整已有待办入口。";
  const ticket = { id: "T1", title: "feat(tasks): 新增成员待办列表", instructions,
    editPaths: [path], sources: [], criteria: ["AC-1"], dependsOn: [],
    validation: [{ criterion: "AC-1", procedure: "成员登录后打开待办入口；刷新列表", expected: "仅显示该成员已确认的待办" }],
    delivery: { outcome: "成员可以找到自己的待办", priorityReason: "先交付已有入口的列表", prerequisites: [] } };
  const controlled = (context: TestContext, responses: unknown[]) => planningDispatch(repo, context, () => [responses.shift()]);
  const titles = [
    "fix(dispatch): 重试时保留测试失败位置",
    "feat(tasks): 新增成员待办列表", "fix(tasks): 修复待办重复展示",
    "refactor(tasks): 整理待办查询边界", "test(tasks): 验证待办成员隔离",
    "docs(tasks): 说明待办使用方法", "chore(tasks): 配置待办检查命令",
    "perf(tasks): 优化待办列表查询", "style(tasks): 统一待办列表样式",
  ];
  for (const title of titles) await t.test(`AC-1 合规标题 ${title}`, async context => {
    const { dispatch, calls, effects } = controlled(context, [{ ...ticket, title }]);
    const batch = await dispatch.planGitHub(flow, "valid-title");
    assert.equal(calls.length, 1);
    assert.equal(batch.tickets[0]?.title, title);
    assert.equal(batch.tickets[0]?.instructions, instructions);
    assert.deepEqual(batch.tickets[0]?.validation, ticket.validation);
    assert.deepEqual(effects, { executions: 0, auditWrites: 0 });
  });
  const invalidTitles = [
    "fix(tasks): 修复 src/tasks.mts", "fix(tasks): 待定", "任务 #123", "fix(tasks): 修复问题",
    "build(tasks): 新增成员待办列表", "feat(待办): 新增成员待办列表",
    `feat(tasks): 新增${"成员待办".repeat(30)}`, "feat(tasks): 新增工单 T1",
    "feat(tasks): 新增成员待办\n列表",
  ];
  const exact = instructions.replace("成员难以找到自己的待办。", "问".repeat(450 - instructions.length + "成员难以找到自己的待办。".length));
  assert.equal(exact.length, 450);
  await t.test("AC-1 三段说明恰好 450 字一次通过", async context => {
    const { dispatch, calls } = controlled(context, [{ ...ticket, instructions: exact }]);
    const batch = await dispatch.planGitHub(flow, "exact-description");
    assert.equal(batch.tickets[0]?.instructions, exact);
    assert.equal(calls.length, 1);
  });
  const invalidCandidates = [
    ...invalidTitles.map(title => ({ ...ticket, title })),
    { ...ticket, instructions: `${exact}字` },
    { ...ticket, instructions: "问题：成员难以找到待办。\n\n改动：展示成员待办。" },
    { ...ticket, instructions: instructions.replace("成员难以找到自己的待办。", "   ") },
    { ...ticket, instructions: instructions.replace("仅调整已有待办入口。", "AC-1 验收步骤与预期结果。") },
    { ...ticket, instructions: instructions.replace("展示成员已确认的待办。", ticket.validation[0]?.procedure ?? "") },
    { ...ticket, instructions: instructions.replace("展示成员已确认的待办。", ticket.validation[0]?.expected ?? "") },
  ];
  for (const [index, invalid] of invalidCandidates.entries()) await t.test(`AC-1 无效文案 ${index + 1} 只纠正一次并拒绝持续错误`, async context => {
    const { dispatch, calls, effects } = controlled(context, [invalid, ticket, invalid, invalid]);
    const batch = await dispatch.planGitHub(flow, "corrected-copy");
    assert.equal(batch.tickets[0]?.title, ticket.title);
    assert.equal(batch.tickets[0]?.instructions, instructions);
    assert.equal(calls.length, 2);
    assert.match(calls[1]?.prompt ?? "", /上一份草稿未用于授权：/);
    await assert.rejects(dispatch.planGitHub(flow, "still-invalid-copy"), /工单校验未通过/);
    assert.equal(calls.length, 4);
    assert.deepEqual(dispatch.list(), []);
    assert.deepEqual(effects, { executions: 0, auditWrites: 0 });
  });
  await t.test("AC-1 验收编号及操作预期保持原顺序，本地旧文案仍可读取", () => {
    const second = { criterion: "AC-2", procedure: "成员刷新待办列表", expected: "已确认待办保持可见" };
    const candidate = { ...ticket, criteria: ["AC-1", "AC-2"], validation: [...ticket.validation, second] };
    const read = (value: unknown, github = true) => readDispatchTickets(JSON.stringify({ tickets: [value] }),
      ["AC-1", "AC-2"], new Set([path]), "code", undefined, true, dispatchTicketOutputBytes({}), github);
    assert.deepEqual(read(candidate)[0]?.validation, candidate.validation);
    const short = { ...second, expected: "成功" };
    const issue = { ...candidate, validation: [...ticket.validation, short],
      instructions: instructions.replace("成员难以找到自己的待办。", "待办未成功保存。") };
    assert.equal(read(issue)[0]?.validation?.[1]?.expected, "成功");
    assert.throws(() => read({ ...candidate, criteria: ["AC-2", "AC-1"] }), /固定验收编号及顺序|每项验收引用/);
    assert.throws(() => read({ ...candidate, validation: [second, ...ticket.validation] }), /固定验收编号及顺序|每项验收引用/);
    assert.throws(() => read({ ...candidate, validation: [...ticket.validation, ...ticket.validation, second] }), /固定验收编号及顺序|每项验收引用/);
    const legacy = { ...candidate, title: "查看待办", instructions: "按旧授权查看待办。" };
    assert.equal(read(legacy, false)[0]?.title, legacy.title);
    assert.equal(read(legacy, false)[0]?.instructions, legacy.instructions);
  });
});

test("local dispatch requires criterion coverage, an acyclic graph and approved evidence", () => {
  const allowed = new Set([guide]);
  const read = (tickets: unknown) => readDispatchTickets(JSON.stringify({ tickets }), criteria, allowed);
  assert.deepEqual(read(draft), draft);
  assert.throws(
    () => read(draft.map(ticket => ticket.id === "T3"
      ? { ...ticket, dependsOn: [...ticket.dependsOn, "T1"] }
      : ticket)),
    /duplicate-dependency:T3:T1/,
  );
  assert.throws(() => readDispatchTickets(JSON.stringify({ tickets: draft }), criteria, allowed,
    "report", { routine: "fixture-sol", advanced: "fixture-astra" }), /任务难度或理由/);
  assert.throws(() => read(draft.slice(0, 2)), /uncovered:AC-3/);
  assert.throws(() => read([{ ...draft[0], dependsOn: ["T3"] }, ...draft.slice(1)]), /cycle/);
  assert.throws(() => read([{ ...draft[0], sources: ["docs/linked.md"] }, ...draft.slice(1)]), /冻结版本/);
  const code = draft.slice(0, 2).map(ticket => ({ ...ticket, editPaths: [guide] }));
  assert.throws(() => readDispatchTickets(JSON.stringify({ tickets: code }), criteria.slice(0, 2), allowed, "code"), /重复分配/);
  assert.throws(() => readDispatchTickets(JSON.stringify({ tickets: [{ ...code[0], dependsOn: ["T2"] }] }), criteria, allowed, "code"), /unknown-dependency:T1:T2/);
});

test("a ten-ticket plan preserves dependencies while executing in waves of two", async () => {
  const tickets = Array.from({ length: 10 }, (_, index) => ({
    ...draft[0],
    id: `T${index + 1}`,
    dependsOn: index === 9 ? ["T1", "T9"] : [],
  }));
  const parsed = readDispatchTickets(JSON.stringify({ tickets }), ["AC-1"], new Set([guide]));
  assert.deepEqual(parsed, tickets);
  const jobs: Parameters<typeof runLocalJobs>[0] = parsed.map(ticket => ({ ...ticket, status: "queued" }));
  let active = 0;
  let peak = 0;
  let lastInputs: string[] = [];
  await runLocalJobs(jobs, 2, async (job, inputs) => {
    active++;
    peak = Math.max(peak, active);
    if (job.id === "T10") lastInputs = inputs.map(input => input.id);
    await setImmediate();
    active--;
  });
  assert.equal(peak, 2);
  assert.deepEqual(lastInputs, ["T1", "T9"]);
  assert.ok(jobs.every(job => job.status === "ready"));
  const output = JSON.stringify({ tickets });
  const bytes = Buffer.byteLength(output);
  const limit = (value: number) => dispatchTicketOutputBytes({ SOULFLOW_DISPATCH_TICKET_OUTPUT_MAX_BYTES: String(value) });
  assert.throws(() => readDispatchTickets(output, ["AC-1"], new Set([guide]), "report", undefined, false, limit(bytes - 1)),
    /传输字节上限/);
  assert.deepEqual(readDispatchTickets(output, ["AC-1"], new Set([guide]), "report", undefined, false, limit(bytes)), tickets);
});

test("整批拆单按 UTF-8 字节数接受超过旧上限的工单并拦截超限批次", () => {
  const maxBytes = dispatchTicketOutputBytes({});
  assert.equal(maxBytes, 524_288);
  const tickets = Array.from({ length: 32 }, (_, index) => ({
    ...draft[0],
    id: `T${index + 1}`,
    instructions: "读取版本规则，逐项核对结果。".repeat(120),
    dependsOn: index === 31 ? ["T1", "T31"] : [],
  }));
  const evidence = new Set([guide]);
  const output = JSON.stringify({ tickets });
  const bytes = Buffer.byteLength(output);
  assert.ok(output.length < 131_072 && bytes > 131_072 && bytes < maxBytes);
  const atLimit = output.padEnd(output.length + maxBytes - bytes);
  assert.deepEqual(readDispatchTickets(atLimit, ["AC-1"], evidence, "report", undefined, false, maxBytes), tickets);
  assert.throws(() => readDispatchTickets(`${atLimit} `, ["AC-1"], evidence, "report", undefined, false, maxBytes),
    /524289 \/ 524288 字节/);
});
