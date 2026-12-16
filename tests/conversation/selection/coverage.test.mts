import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { currentDevelopmentPlan } from "../../../src/planning/conversation/flow.mts";
import { createPlanningFileCatalog } from "../../../src/connections/git/sources.mts";
import { createGitHubSelector, readGitHubSelection } from "../../../src/planning/github-selection.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { readyQualityFlow, validation } from "../../fixtures/planning-quality.mts";
import { makeIssue, available, route, readable, up, down } from "../fixtures/batch.mts";

test("[AC-1] [Issue #517] existing selection accepts 32 editable and 12 read-only paths without granting edit authority", async () => {
  const edits = Array.from({ length: 33 }, (_, index) => `src/edit-${index}.mts`);
  const sources = Array.from({ length: 13 }, (_, index) => `src/read-${index}.mts`);
  const editable = new Set(edits);
  const readablePaths = new Set([...edits, ...sources]);
  const issue = makeIssue(1);
  const read = (files: string[], sourcePaths: string[]) => readGitHubSelection(JSON.stringify({ issues: [
    { ...up, files, sourcePaths },
  ] }), [issue], editable, ["AC-1"], readablePaths);
  for (const count of [16, 17, 32]) {
    const files = edits.slice(0, count);
    const selected = read(files, sources.slice(0, 12));
    assert.deepEqual(selected[0]?.files, files);
    assert.deepEqual(selected[0]?.sourcePaths, sources.slice(0, 12));
  }
  for (const [files, sourcePaths] of [
    [edits, []], [edits.slice(0, 32), sources], [[], []],
    [[edits[0], edits[0]], []], [["../outside.mts"], []], [[sources[0]], []], [edits.slice(0, 1), edits.slice(0, 1)],
  ]) assert.throws(() => read(files as string[], sourcePaths as string[]));
  assert.throws(() => readGitHubSelection(JSON.stringify({ issues: [
    { ...up, files: edits.slice(0, 32), sourcePaths: [] },
    { ...down, files: [edits[0]], sourcePaths: [] },
  ] }), [issue, makeIssue(2)], editable, ["AC-1"], readablePaths));

  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  let calls = 0;
  const select = createGitHubSelector("fixture", { timeoutMs: 2000 }, async () =>
    [...readablePaths].map(path => ({ path, size: 1 })), async request => {
      calls++;
      const schema = request.outputSchema as {
        properties: { issues: { items: { properties: {
          files: { minItems: number; maxItems: number }; sourcePaths: { maxItems: number };
        } } } };
      };
      assert.equal(schema.properties.issues.items.properties.files.minItems, 1);
      assert.equal(schema.properties.issues.items.properties.files.maxItems, 32);
      assert.equal(schema.properties.issues.items.properties.sourcePaths.maxItems, 12);
      assert.match(request.prompt, /选择 1 到 32 个可编辑文件/);
      assert.match(request.prompt, /最多 12 个直接相关的文件/);
      return JSON.stringify({ issues: [{ ...up, files: edits.slice(0, 32), sourcePaths: sources.slice(0, 12) }] });
    });
  const selected = await select(flow, "冻结计划", [issue], new AbortController().signal);
  assert.ok(Array.isArray(selected));
  assert.equal(selected[0]?.files.length, 32);
  assert.equal(selected[0]?.sourcePaths?.length, 12);
  assert.equal(calls, 1);
});

test("只选择真实候选及冻结路径，保留 Issue 声明的前置", () => {
  const issues = [makeIssue(1), makeIssue(2, "依赖 https://github.com/a/b/issues/1 合并。")];
  const read = (value: unknown[]) => readGitHubSelection(JSON.stringify({ issues: value }), issues, available, ["AC-1"], readable);
  assert.deepEqual(read([up, down]).map(item => item.dependsOn), [[], [1]]);
  assert.deepEqual(read([up])[0]?.sourcePaths, [route]);
  for (const bad of [
    [{ ...up, number: 999 }], [{ ...up, files: ["src/not-at-this-version.mts"] }],
    [up, { ...down, files: up.files }], [up, { ...down, dependsOn: [] }],
    [{ ...up, validation: [] }],
    [{ ...up, files: [route] }], [{ ...up, sourcePaths: ["../.env"] }], [{ ...up, sourcePaths: [route, route] }],
    [{ ...up, dependsOn: [2] }, down],
  ]) assert.throws(() => read(bad));
});

test("保留 Issue 正文中用井号声明的依赖，拒绝遗漏该依赖的选单", () => {
  const issues = [makeIssue(1), makeIssue(2, "- 依赖 #1")];
  const read = (value: unknown[]) => readGitHubSelection(JSON.stringify({ issues: value }), issues, available, ["AC-1"], readable);

  assert.deepEqual(read([up, down])[1]?.dependsOn, [1]);
  assert.throws(() => read([up, { ...down, dependsOn: [] }]));
});

test("AC-1 依赖字段只约束同仓 Issue，保留引用目标与原仓库身份", () => {
  const issue = { ...makeIssue(2), previousUrl: "https://github.com/old/project/issues/2" };
  const select = (body: string, dependsOn: number[] = []) => readGitHubSelection(
    JSON.stringify({ issues: [up, { ...down, dependsOn }] }), [makeIssue(1), { ...issue, body }], available, ["AC-1"], readable);
  for (const body of [
    "依赖库升级记录见 #42，无前置工单。", "依赖：无，参考 PR #42", "依赖：PR #42",
    "依赖：无，参考 [#42](https://github.com/other/project/issues/42)",
    "依赖：[#42](https://github.com/a/b/pull/42)", "依赖：other/project#42", "依赖：无，参考 #42", "依赖：无（见 #42）",
    "示例\n\n```md\n依赖：#42\n```", "> 依赖 #42", "依赖：[说明](https://example.invalid/#42)",
  ]) assert.deepEqual(select(body)[1]?.dependsOn, [], body);
  for (const body of [
    "依赖于 #1", "依赖项：#1", "依赖工单：#1", "前置工单：#1（参考 #42）",
    "前置工单：\n- #1\n\n参考 #42", "- 依赖：\n  - #1\n- 参考 #42", "前置工单：\n#1\n背景 #42",
    "依赖：#1", "前置工单：#1", "依赖：https://github.com/a/b/issues/1合并后", "- **依赖**：#1，参考 PR #42", "Depends on: #1",
    "依赖：[#42](https://github.com/a/b/issues/1)", "依赖 https://github.com/old/project/issues/1 合并。",
    "依赖：[#1][前置]\n\n[前置]: https://github.com/a/b/issues/1", "依赖：#1，参考 #42",
  ]) {
    assert.throws(() => select(body), /候选资料/, body);
    assert.deepEqual(select(body, [1])[1]?.dependsOn, [1], body);
  }
  assert.throws(() => select("依赖：#1、#42", [1]), /候选资料/);
  assert.throws(() => select("前置工单：\n- #1\n- #42", [1]), /候选资料/);
});

test("现有 Issue 遗漏验收时允许原发起者重规划，旧未授权失败也能恢复", async () => {
  const flow = await readyQualityFlow("推进设备接入");
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const item = makeIssue(1);
  const oldError = "工单校验未通过：uncovered:AC-2。";
  const legacy = { id: "old", flowId: flow.id, actor: "member", planId: plan.id, version: plan.version,
    base: "a".repeat(40), items: [], status: "uncertain" as const, error: oldError, createdAt: 1 };
  const saved = new Map<string, IssueProposal>([
    [legacy.id, legacy],
    ["approved", { ...legacy, id: "approved", actor: "other", approvedAt: 2 }],
  ]);
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [item],
    claimApproved: async () => assert.fail("缺少验收覆盖不得认领"),
  }, { load: () => [...saved.values()], save(id, proposal) { saved.set(id, structuredClone(proposal)); return true; } },
  async () => readGitHubSelection(JSON.stringify({ issues: [up] }), [item], available, ["AC-1", "AC-2"], readable),
  async () => assert.fail("结构检查失败时不得进入内容复核"), async () => ({}));
  try {
    assert.equal(saved.get("approved")?.status, "uncertain");
    assert.equal(service.replanFeedback(flow, "other"), undefined);
    assert.equal(service.replanFeedback(flow, "member")?.batchId, "old");
    assert.match(service.replanFeedback(flow, "member")?.findings ?? "", /未覆盖验收项 AC-2/);
    assert.deepEqual(service.cards([flow], "member"), []);

    const next = { ...flow, outputs: flow.outputs.map(output => ({ ...output, artifacts: output.artifacts
      .filter(artifact => artifact.kind !== "ticket-drafts")
      .map(artifact => artifact.id === plan.id ? { ...artifact, version: plan.version + 1 } : artifact) })) };
    assert.equal(service.begin(next, "当前计划"), true);
    await setImmediate();
    const status = service.statuses([next], "member")[0];
    assert.equal(status?.status, "blocked");
    assert.match(status?.error ?? "", /未覆盖验收项 AC-2/);
    assert.notEqual(service.replanFeedback(next, "member")?.batchId, "old");
    assert.deepEqual(service.cards([next], "member"), []);
  } finally { await service.close(); }
});

test("GitHub 选单验收映射错误时，在同一冻结资料内只修正一次", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-selection-repair-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const path of [...up.files, route]) {
    await mkdir(join(repo, dirname(path)), { recursive: true });
    await writeFile(join(repo, path), "export const valid = true;\n");
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo }).toString().trim();
  git("init", "-q");
  git("add", "src");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: git("rev-parse", "HEAD"), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const signal = new AbortController().signal;
  const issue = makeIssue(1);
  async function select(second: typeof up, first: typeof up = { ...up, validation: [] }) {
    const calls: { prompt: string; context?: string }[] = [];
    const selector = createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async (options, suppliedSignal, timeoutMs) => {
      assert.equal(suppliedSignal, signal);
      assert.equal(timeoutMs, 2000);
      calls.push({ prompt: options.prompt, ...(options.untrustedContext ? { context: options.untrustedContext } : {}) });
      const candidate = calls.length === 1 ? first : second;
      return JSON.stringify({ intent: "existing", issues: [candidate] });
    });
    const result = await selector(flow, "已冻结的计划正文", [issue], signal).catch((error: unknown) => error);
    return { result, calls };
  }
  const repaired = await select(up);
  assert.ok(Array.isArray(repaired.result));
  assert.equal(repaired.calls.length, 2);
  assert.equal(repaired.calls[0]?.context, repaired.calls[1]?.context);
  assert.match(repaired.calls[1]?.prompt ?? "", /工单 #1.*AC-1/);
  assert.equal(repaired.result[0]?.validation[0]?.criterion, "AC-1");

  const step = validation[0];
  assert.ok(step);
  const wrongId = { ...up, validation: [{ ...step, criterion: "AC-01" }] };
  const rejected = await select(wrongId);
  assert.equal(rejected.calls.length, 2);
  assert.match(String(rejected.result), /工单 #1.*AC-1/);

  const copiedNumber = await select(up, { ...wrongId, criteria: ["AC-01"] });
  assert.equal(copiedNumber.calls.length, 2);
  assert.match(copiedNumber.calls[1]?.prompt ?? "", /工单 #1 验收编号必须从本轮资料原样选择：AC-1/);
  assert.ok(Array.isArray(copiedNumber.result));

  const outsideScope = await select(up, { ...up, number: 99 });
  assert.equal(outsideScope.calls.length, 1);
  assert.match(String(outsideScope.result), /不在本轮候选资料/);

  await t.test("候选只覆盖部分验收时可转入新工单，二次漏项保持拦截", async () => {
    const section = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
      ?.sections.find(item => item.title === "验收条件");
    assert.ok(section);
    section.text += "\n新人在自己的设备完成登录与配对";
    const incomplete = { intent: "existing", issues: [up] };
    const allCriteria = { ...up, criteria: ["AC-1", "AC-2"], validation: [...validation,
      { criterion: "AC-2", procedure: "从新设备登录", expected: "可以完成配对" }] };
    for (const [second, expected] of [
      [{ intent: "new", issues: [] }, "new"],
      [{ intent: "existing", issues: [allCriteria] }, "existing"],
      [incomplete, "blocked"],
      [{ intent: "none", issues: [] }, "blocked"],
    ] as const) {
      const calls: Parameters<NonNullable<Parameters<typeof createGitHubSelector>[3]>>[0][] = [];
      const selector = createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async options => {
        calls.push(options);
        const reply = calls.length === 1 ? incomplete : second;
        return JSON.stringify(reply);
      });
      const selected = await selector(flow, "已冻结的计划正文", [issue], signal).catch((error: unknown) => error);
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.untrustedContext, calls[1]?.untrustedContext);
      assert.match(calls[1]?.prompt ?? "", /现有 Issue 未覆盖 AC-2.*intent=new/);
      if (expected === "new") assert.equal(selected, "new");
      else if (expected === "existing") {
        assert.ok(Array.isArray(selected));
        assert.deepEqual(selected[0]?.criteria, ["AC-1", "AC-2"]);
      } else assert.match(String(selected), /未覆盖验收项 AC-2/);
    }
  });
});
