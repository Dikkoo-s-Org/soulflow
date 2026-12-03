import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { codeEditFileBytes, codeEditFileHardLimit, dispatchTicketOutputBytes, legacyCodeEditFileBytes, qualitySourceFileBytes, qualitySourceInputBytes } from "../src/config/runtime.mts";
import { createLocalDispatch, readDispatchTickets, runLocalJobs } from "../src/execution/local-dispatch.mts";
import { applyLocalCodeChanges, readEditableFile, replayLocalCodePatch } from "../src/execution/local-code-changes.mts";
import { parseDeliveryPlan } from "../src/delivery/plan.mts";
import type { Flow } from "../src/planning/conversation-flow.mts";
import { createDispatchMonitor } from "../src/execution/dispatch-monitor.mts";
import { qualitySources } from "../src/connections/git-sources.mts";
import { createLocalCodexRuntime } from "../src/workbench/local-codex-runtime.mts";
import { passingQualityReview, readyQualityFlow, validation } from "./fixtures/planning-quality.mts";

const exec = promisify(execFile);
const guide = "docs/guide.md";
const draft = [
  { id: "T1", title: "核对版本", instructions: "读取版本规则", criteria: ["AC-1"], dependsOn: [], sources: [guide] },
  { id: "T2", title: "核对依赖", instructions: "读取依赖规则", criteria: ["AC-2"], dependsOn: [], sources: [guide] },
  { id: "T3", title: "汇总规则", instructions: "汇总前置报告", criteria: ["AC-3"], dependsOn: ["T1", "T2"], sources: [] },
];
const criteria = ["AC-1", "AC-2", "AC-3"];

test("不同对话可以准备并执行各自的本机批次，同一对话仍互斥", { timeout: 8000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-parallel-flows-"));
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await mkdir(join(repo, "docs"));
  await writeFile(join(repo, guide), "归档验收资料");
  await git("add", "docs");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const [first, second] = await Promise.all([readyQualityFlow("核验一次提交"), readyQualityFlow("核验另一份报告")]);
  const runtime = createLocalCodexRuntime(2);
  const active = new Map<string, { workspace: string; finish: () => void }>();
  const dispatch = createLocalDispatch(repo, 2, {
    artifactRoot: join(repo, "artifacts"),
    split: runtime.questions(() => ({ finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify({ tickets: [draft[0]] }) })),
    execute: runtime.readOnly(options => {
      const { admissionGroup, workspace } = options;
      assert.ok(admissionGroup);
      let complete!: (outcome: "completed" | "interrupted") => void;
      const finished = new Promise<"completed" | "interrupted">(resolve => { complete = resolve; });
      active.set(admissionGroup, { workspace, finish: () => complete("completed") });
      return { finished, close: () => complete("interrupted"), output: () => JSON.stringify({ report: `已核对 ${guide}` }) };
    }),
  });
  t.after(async () => {
    runtime.close();
    await dispatch.close();
    await rm(repo, { recursive: true, force: true });
  });
  async function until(check: () => boolean) {
    for (let index = 0; index < 150; index++) {
      if (check()) return;
      await delay(10);
    }
    assert.fail(JSON.stringify(dispatch.list()));
  }
  assert.equal(dispatch.prepare(first), 200);
  assert.equal(dispatch.prepare(first, "code"), 409);
  assert.equal(dispatch.prepare(second), 200);
  await until(() => dispatch.list().every(run => run.status === "ready"));
  const [a, b] = dispatch.list();
  assert.ok(a && b);
  assert.equal(dispatch.start(first, a.id), 200);
  assert.equal(dispatch.start(first, a.id), 200);
  assert.equal(dispatch.start(second, b.id), 200);
  await until(() => active.size === 2);
  assert.deepEqual([...active.keys()].sort(), [first.id, second.id].sort());
  assert.equal(new Set([...active.values()].map(item => item.workspace)).size, 2);
  assert.deepEqual(runtime.snapshot(), { capacity: 2, active: 2, queued: 0 });
  for (const task of active.values()) task.finish();
  await until(() => dispatch.list().every(run => run.status === "finished"));
});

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
  const ticket = { ...baseTicket, sources: [guide, large], editPaths: [editable], validation,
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
  assert.deepEqual(planned.tickets[0]?.sources, [guide, large]);
  assert.deepEqual(planned.tickets[0]?.paths, [editable]);
  const snapshot = JSON.parse(prompts[0]?.split("\n\n").at(-1) ?? "{}");
  assert.deepEqual(new Set(snapshot.availableSources.map(([path]: [string, number]) => path)),
    new Set([guide, editable, secondEditable, large, ...additional]));
  assert.equal(new Map(snapshot.availableSources).get(large), largeBytes);
  assert.equal(snapshot.sourceBudgetBytes, sourceInputMaxBytes);
  assert.match(prompts[0] ?? "", /由本工单实现的测试环境、日志及交付回执应进入验证步骤和预期/);
  assert.deepEqual(snapshot.availableEditPaths, [editable, secondEditable]);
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

test("固定提交上的工单编辑范围", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-ticket-edit-range-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  const commit = (message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", message);
  const firstPath = "src/feature.mts";
  const editPaths = [firstPath, ...Array.from({ length: 16 }, (_, index) => `src/feature-${index + 2}.mts`)];
  const sourcePaths = [guide, ...Array.from({ length: 4 }, (_, index) => `docs/support-${index + 1}.md`)];
  const linked = "src/linked.mts";
  const later = "src/later.mts";
  const codeText = "export const enabled = true;\n";
  const guideText = "Frozen source material\n";
  await git("init", "-q");
  await mkdir(join(repo, "src"));
  await mkdir(join(repo, "docs"));
  await Promise.all([
    ...editPaths.map(path => writeFile(join(repo, path), codeText)),
    ...sourcePaths.map(path => writeFile(join(repo, path), guideText)),
    symlink("feature.mts", join(repo, linked)),
  ]);
  await git("add", "src", "docs");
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
    ...baseTicket, editPaths: paths, sources, validation,
    delivery: { outcome: "用户确认纪要后收到一条待办", priorityReason: "先交付可独立验收的确认行为", prerequisites: [] },
  });

  type SplitCall = { prompt: string; schema: unknown };
  function controlledDispatch(context: TestContext, tickets: readonly unknown[], {
    github = true, sourceInputMaxBytes = qualitySourceInputBytes({}),
  } = {}) {
    const calls: SplitCall[] = [];
    const effects = { executions: 0, auditWrites: 0 };
    const dispatch = createLocalDispatch(repo, 2, {
      split({ prompt, outputSchema }) {
        calls.push({ prompt, schema: outputSchema });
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

  function assertEditRange(call: SplitCall | undefined, promptRange: RegExp, maxItems: number) {
    assert.ok(call);
    assert.match(call.prompt, promptRange);
    const schema = call.schema as { properties?: { tickets?: { items?: { properties?: { editPaths?: unknown } } } } } | undefined;
    assert.deepEqual(schema?.properties?.tickets?.items?.properties?.editPaths,
      { type: "array", items: { type: "string" }, minItems: 1, maxItems });
  }

  await t.test("AC-1 五个冻结编辑路径按原顺序进入同一张 GitHub 候选工单", async context => {
    const network = context.mock.method(globalThis, "fetch", async () => {
      throw Error("准备草稿不能发起 GitHub 请求");
    });
    const paths = editPaths.slice(0, 5);
    const { dispatch, calls, effects } = controlledDispatch(context, [ticket(paths)]);
    const batch = await dispatch.planGitHub(await frozenFlow(), "five-edit-paths");
    assert.equal(calls.length, 1);
    assertEditRange(calls[0], /从 availableEditPaths 选择 1 到 16 个路径/, 16);
    assert.deepEqual(batch.tickets.map(({ id, dependsOn, paths }) => ({ id, dependsOn, paths })),
      [{ id: "T1", dependsOn: [], paths }]);
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual(effects, { executions: 0, auditWrites: 0 });
  });

  await t.test("AC-2 GitHub 准备入口与交付解析器接受 1 和 16 个文件并拒绝 0 和 17 个", async context => {
    const flow = await frozenFlow();
    for (const count of [1, 16, 17, 0]) {
      const files = editPaths.slice(0, count);
      const input = JSON.stringify({ 1: { instructions: "验证文件数", files, dependsOn: [] } });
      const { dispatch, calls } = controlledDispatch(context, [ticket(files)]);
      const planned = dispatch.planGitHub(flow, `edit-count-${count}`);
      if (count === 1 || count === 16) {
        assert.deepEqual((await planned).tickets.map(item => item.paths), [files]);
        assert.deepEqual(parseDeliveryPlan(input).get(1)?.files, files);
      } else {
        await assert.rejects(planned, /1 到 16 个编辑文件/);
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
      const second = { ...ticket([firstPath]), id: "T2", title: "查看待办", instructions: "查看已确认的待办", dependsOn,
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

test("the process reads local .env and inherited settings take precedence", async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-dispatch-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const local = {
    SOULFLOW_DISPATCH_TICKET_OUTPUT_MAX_BYTES: "1428",
    SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES: "230000",
    SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: "131072",
    SOULFLOW_QUALITY_SOURCE_MAX_FILES: "18",
    SOULFLOW_QUALITY_SOURCE_GIT_TIMEOUT_MS: "6500",
  };
  await writeFile(join(dir, ".env"), Object.entries(local).map(([key, value]) => `${key}=${value}\n`).join(""));
  const runtime = new URL("../src/config/runtime.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { loadLocalEnv, dispatchTicketOutputBytes, qualitySourceInputBytes, qualitySourceFileBytes, qualitySourceMaxFiles,
      qualitySourceGitTimeoutMs } from ${JSON.stringify(runtime)};
    loadLocalEnv();
    const readers = [dispatchTicketOutputBytes, qualitySourceInputBytes, qualitySourceFileBytes, qualitySourceMaxFiles, qualitySourceGitTimeoutMs];
    process.stdout.write(JSON.stringify({ configured: readers.map(read => read()), defaults: readers.map(read => read({})) }));
  `];
  const env = { ...process.env };
  for (const key of Object.keys(local)) delete env[key];
  const defaults = [524288, 327680, 131072, 20, 10000];
  assert.deepEqual(JSON.parse((await exec(process.execPath, args, { cwd: dir, env })).stdout),
    { configured: [1428, 230000, 131072, 18, 6500], defaults });
  assert.deepEqual(JSON.parse((await exec(process.execPath, args, {
    cwd: dir, env: { ...env, SOULFLOW_DISPATCH_TICKET_OUTPUT_MAX_BYTES: "2856", SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES: "280000",
      SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: "98304", SOULFLOW_QUALITY_SOURCE_MAX_FILES: "16", SOULFLOW_QUALITY_SOURCE_GIT_TIMEOUT_MS: "3000" },
  })).stdout), { configured: [2856, 280000, 98304, 16, 3000], defaults });
  await assert.rejects(exec(process.execPath, args, {
    cwd: dir, env: { ...env, SOULFLOW_QUALITY_SOURCE_MAX_FILES: "0" },
  }), /SOULFLOW_QUALITY_SOURCE_MAX_FILES/);
});

test("编辑器按配置修改和复验大文件，补丁体积仍按实际差异计算", async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-edit-file-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = "src/source.mts";
  const content = `${"// 大文件的原有内容\n".repeat(24_000)}export const status = 1;\n`;
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, path), content);
  const git = (...args: string[]) => exec("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args]);
  await git("init", "-q");
  await git("add", path);
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const module = new URL("../src/execution/local-code-changes.mts", import.meta.url).href;
  const evidence = new URL("../src/execution/candidate-snapshot.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { applyLocalCodeChanges, readEditableFile } from ${JSON.stringify(module)};
    import { readCandidateSnapshot } from ${JSON.stringify(evidence)};
    const path = ${JSON.stringify(path)};
    const file = await readEditableFile(process.cwd(), path);
    const applied = await applyLocalCodeChanges(process.cwd(), process.cwd(), new Map([[path, file]]),
      [{ path, before: "export const status = 1;", after: "export const status = 2;" }]);
    const candidate = await readCandidateSnapshot(process.cwd(), ${JSON.stringify(head)}, [path], new AbortController().signal);
    if (candidate.files.length !== 1 || applied.changes[0]?.after !== candidate.files[0].after) throw Error("大文件改动未被正确复验");
    process.stdout.write(String(Buffer.byteLength(file.content)));
  `];
  const enabled = { ...process.env, SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(Buffer.byteLength(content)) };
  assert.equal((await exec(process.execPath, args, { cwd: dir, env: enabled })).stdout, String(Buffer.byteLength(content)));
  await assert.rejects(exec(process.execPath, args, { cwd: dir,
    env: { ...enabled, SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(legacyCodeEditFileBytes) } }), /普通文本文件/);
  await assert.rejects(exec(process.execPath, args, { cwd: dir,
    env: { ...enabled, SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(codeEditFileHardLimit + 1) } }), /SOULFLOW_CODE_EDIT_FILE_MAX_BYTES/);
});

test("放宽单文件上限后仍限制同一任务读取的源码总量", async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-edit-group-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const content = "a".repeat(codeEditFileHardLimit / 2 + 1);
  await Promise.all(["first.mts", "second.mts"].map(path => writeFile(join(dir, path), content)));
  const module = new URL("../src/execution/local-code-changes.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { readEditableFiles } from ${JSON.stringify(module)};
    await readEditableFiles(process.cwd(), ["first.mts", "second.mts"]);
  `];
  await assert.rejects(exec(process.execPath, args, { cwd: dir, env: { ...process.env,
    SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(codeEditFileHardLimit) } }), /文件合计超过源码传输容量/);
});

test("code edits validate every path and anchor before changing a snapshot and emit an applicable patch", async t => {
  const target = await mkdtemp(join(tmpdir(), "souflow-code-edits-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  const workspace = join(target, "source");
  const destination = join(target, "integration");
  await mkdir(join(workspace, "docs"), { recursive: true });
  await mkdir(join(destination, "docs"), { recursive: true });
  await writeFile(join(workspace, guide), "before\nrepeated repeated\n");
  await writeFile(join(destination, guide), "before\nrepeated repeated\n");
  await symlink(join(destination, guide), join(workspace, "docs", "linked.md"));
  await assert.rejects(readEditableFile(workspace, "docs/linked.md"), /普通文本/);
  const original = await readEditableFile(workspace, guide);
  const files = new Map([[guide, original]]);
  const edit = { path: guide, before: "before", after: "after" };
  await assert.rejects(applyLocalCodeChanges(target, workspace, files, [edit, { ...edit, path: "../unapproved.md" }]), /未获批准/);
  await assert.rejects(applyLocalCodeChanges(target, workspace, files, [{ ...edit, after: "[已隐藏凭据]" }]), /已脱敏内容/);
  await assert.rejects(applyLocalCodeChanges(target, workspace, files, [{ ...edit, before: "repeated" }]), /唯一匹配/);
  assert.equal(await readFile(join(workspace, guide), "utf8"), original.content);
  const result = await applyLocalCodeChanges(target, workspace, files, [edit]);
  assert.deepEqual(result.files, [guide]);
  await exec("git", ["-C", destination, "apply", "--check", "-p2", result.patchPath]);
  await exec("git", ["-C", destination, "apply", "-p2", result.patchPath]);
  assert.equal(await readFile(join(workspace, guide), "utf8"), "after\nrepeated repeated\n");
  assert.equal(await readFile(join(destination, guide), "utf8"), "after\nrepeated repeated\n");
});

test("replays a verified patch across umask differences and rejects executable-mode changes", async t => {
  const target = await mkdtemp(join(tmpdir(), "souflow-code-mode-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  const source = join(target, "source");
  const successor = join(target, "successor");
  for (const workspace of [source, successor]) {
    await mkdir(join(workspace, "docs"), { recursive: true });
    await writeFile(join(workspace, guide), "before\n");
    await chmod(join(workspace, guide), 0o664);
  }
  const files = new Map([[guide, await readEditableFile(source, guide)]]);
  const patch = await applyLocalCodeChanges(target, source, files, [{ path: guide, before: "before", after: "after" }]);
  await chmod(join(successor, guide), 0o755);
  await assert.rejects(replayLocalCodePatch(successor, patch.patchPath, patch), /补丁文件版本不匹配/);
  await chmod(join(successor, guide), 0o664);
  await replayLocalCodePatch(successor, patch.patchPath, patch);
  assert.equal(await readFile(join(successor, guide), "utf8"), "after\n");
});

test("independent jobs overlap and a failed dependency blocks its successor", async () => {
  const jobs = draft.map(ticket => ({ ...ticket, status: "queued" as const }));
  const started: string[] = [];
  await runLocalJobs(jobs, 2, async job => {
    started.push(job.id);
    await delay(0);
    assert.deepEqual(started, ["T1", "T2"]);
    if (job.id === "T1") throw Error("fixture failure");
  });
  assert.deepEqual(jobs.map(job => job.status), ["failed", "ready", "blocked"]);
});

test("a ready successor starts while an independent job is still running", { timeout: 8000 }, async t => {
  const jobs: Parameters<typeof runLocalJobs>[0] = draft.map(ticket => ({
    ...ticket, dependsOn: ticket.id === "T3" ? ["T1"] : ticket.dependsOn, status: "queued",
  }));
  const gate = () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
  };
  const t1 = { started: gate(), finish: gate() };
  const t2 = { started: gate(), finish: gate() };
  const started: string[] = [];

  const dispatch = runLocalJobs(jobs, 2, async job => {
    started.push(job.id);
    if (job.id === "T3") return;
    const control = job.id === "T1" ? t1 : t2;
    control.started.release();
    await control.finish.wait;
  });
  t.after(async () => {
    t1.finish.release();
    t2.finish.release();
    await dispatch;
  });

  await Promise.all([t1.started.wait, t2.started.wait]);
  assert.deepEqual(started, ["T1", "T2"]);
  assert.deepEqual(jobs.map(job => job.status), ["running", "running", "queued"]);

  t1.finish.release();
  await setImmediate();
  assert.deepEqual(started, ["T1", "T2", "T3"]);
  assert.equal(jobs[0]?.status, "ready");
  assert.equal(typeof jobs[0]?.finishedAt, "number");
  assert.equal(jobs[1]?.status, "running");
  assert.equal(jobs[1]?.finishedAt, undefined);

  t2.finish.release();
  await dispatch;
  assert.deepEqual(jobs.map(job => job.status), ["ready", "ready", "ready"]);
  assert.ok(jobs.every(job => typeof job.startedAt === "number" && typeof job.finishedAt === "number"));
});

test("prepares without executing, rejects stale confirmation and reads only the pinned Git blobs", { timeout: 8000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-dispatch-test-"));
  const commit = async () => {
    await exec("git", ["-C", repo, "add", "docs"]);
    await exec("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "fixture"]);
  };
  await exec("git", ["-C", repo, "init", "-q"]);
  await mkdir(join(repo, "docs"));
  await writeFile(join(repo, guide), "frozen evidence");
  await symlink(guide, join(repo, "docs", "linked.md"));
  await commit();
  let allowValid = false;
  const actualWorkspaces: string[] = [];
  const flow: Flow = {
    id: "flow", title: "验收", prompt: "核验首版", status: "ready",
    source: { id: "flow/request", version: 1, kind: "request", upstream: [] },
    outputs: [
      { title: "需求澄清", artifacts: [{ id: "flow/requirements", version: 1, kind: "requirements", upstream: [],
        sections: [{ title: "验收条件", text: "版本报告\n依赖报告\n汇总报告" }] }] },
      { title: "开发文档", artifacts: [{ id: "flow/development-plan", version: 1, kind: "development-plan", upstream: [],
        sections: [{ title: "开发计划", text: "两项核验后汇总。" }] }] },
    ],
  };
  const terminal = () => ({ finished: Promise.resolve("completed" as const), close() {} });
  const routing = { routine: "fixture-sol", advanced: "fixture-astra" };
  const classified = draft.map(ticket => ({
    ...ticket, difficulty: ticket.id === "T2" ? "advanced" : "routine", routingReason: `核对 ${ticket.id} 的验收范围`,
  }));
  const monitor = createDispatchMonitor("测试机器");
  let snapshotsChecked = 0;
  const dispatch = createLocalDispatch(repo, 2, {
    routing, monitor,
    split(options) {
      assert.equal(options.disableWebSearch, true);
      assert.doesNotMatch(options.prompt, /docs\/linked\.md/);
      return { ...terminal(), answerQuestions() { return false; },
        output: () => JSON.stringify({ tickets: allowValid ? classified : [{ ...classified[0], sources: ["docs/linked.md"] }, ...classified.slice(1)] }) };
    },
    execute(options) {
      actualWorkspaces.push(options.workspace);
      const input = JSON.parse(options.prompt.split("\n\n").at(-1) ?? "{}");
      assert.ok(input.evidence.every((entry: { text: string }) => entry.text === "frozen evidence"));
      assert.ok(options.model);
      options.onModel?.(options.model);
      const threadId = `thread-${actualWorkspaces.length}`;
      // 在真实派发回调前后读取，确保测试观察的是同一个会话。
      const before = monitor.snapshot().hosts[0]?.active.find(session => session.status === "connecting");
      assert.ok(before);
      const readSession = () => monitor.snapshot().hosts[0]?.active.find(session => session.id === before.id);
      options.onThread?.(threadId);
      const after = readSession();
      assert.ok(after);
      assert.equal(before.status, "connecting");
      assert.equal(before.threadId, undefined);
      assert.equal(after.status, "running");
      assert.equal(after.threadId, threadId);
      after.status = "connecting";
      assert.equal(readSession()?.status, "running");
      snapshotsChecked++;
      const names = [...input.evidence.map((item: { path: string }) => item.path), ...input.previousReports.map((item: { id: string }) => item.id)];
      return { ...terminal(), output: () => JSON.stringify({ report: `核验 ${names.join(" ")}` }) };
    },
  });
  t.after(async () => {
    await dispatch.close();
    for (const run of dispatch.list()) {
      if (run.directory) await rm(run.directory, { recursive: true, force: true });
    }
    await rm(repo, { recursive: true, force: true });
  });
  const wait = async () => {
    for (let round = 0; round < 100; round++) {
      const run = dispatch.list()[0];
      if (run && !["preparing", "running"].includes(run.status)) return run;
      await delay(20);
    }
    throw Error("等待本地派发状态超时");
  };
  assert.equal(dispatch.prepare(flow), 200);
  const rejected = await wait();
  assert.equal(rejected.status, "failed");
  assert.equal(actualWorkspaces.length, 0);
  allowValid = true;
  assert.equal(dispatch.prepare(flow), 200);
  const ready = await wait();
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.jobs.map(job => job.modelRoute?.requestedModel), ["fixture-sol", "fixture-astra", "fixture-sol"]);
  assert.notEqual(ready.id, rejected.id);
  assert.equal(dispatch.start(flow, rejected.id), 409);
  const updatedPlan = structuredClone(flow);
  const documentOutput = updatedPlan.outputs[1];
  assert.ok(documentOutput?.artifacts[0]);
  updatedPlan.outputs[1] = { ...documentOutput, artifacts: [{ ...documentOutput.artifacts[0], version: 2 }] };
  assert.equal(dispatch.start(updatedPlan, ready.id), 409);
  assert.equal(actualWorkspaces.length, 0);
  await writeFile(join(repo, guide), "later evidence");
  await commit();
  assert.equal(dispatch.start(flow, ready.id), 200);
  assert.equal(dispatch.start(flow, ready.id), 200);
  const done = await wait();
  assert.equal(done.status, "finished");
  assert.equal(actualWorkspaces.length, 3);
  assert.equal(snapshotsChecked, actualWorkspaces.length);
  assert.equal(new Set(actualWorkspaces).size, 3);
  assert.equal(new Set(done.jobs.map(job => job.threadId)).size, 3);
  assert.deepEqual(done.jobs.map(job => job.model), ["fixture-sol", "fixture-astra", "fixture-sol"]);
  const host = monitor.snapshot().hosts[0];
  assert.ok(host);
  assert.equal(host.name, "测试机器");
  assert.deepEqual(host.active, []);
  for (const job of done.jobs) {
    const session: (typeof host.recent)[number] | undefined = host.recent.find(item => item.ticketId === job.id);
    assert.ok(session);
    assert.equal(session.batchId, done.id);
    assert.equal(session.flowId, flow.id);
    assert.equal(session.planVersion, 1);
    assert.equal(session.threadId, job.threadId);
    assert.equal(session.model, job.model);
    assert.equal(session.status, "completed");
    assert.ok(session.connectedAt && session.finishedAt && session.finishedAt >= session.connectedAt);
  }
  assert.equal(JSON.parse(await readFile(join(done.directory ?? "", "run.json"), "utf8")).status, "finished");
});
