import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, type IssueDetail } from "../../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, } from "../../../src/planning/conversation/flow.mts";
import { createPlanningFileCatalog } from "../../../src/connections/git/sources.mts";
import { createGitHubSelector, readGitHubSelection } from "../../../src/planning/github-selection.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, } from "../../fixtures/planning-quality.mts";
import { makeIssue, available, route, readable, up } from "../fixtures/batch.mts";

async function existingIssueBatch(t: TestContext, count: number, required = count) {
  const repo = await mkdtemp(join(tmpdir(), "souflow-existing-batch-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const issues = Array.from({ length: count }, (_, index) => makeIssue(index + 1,
    index < required ? `交付并验证结果 ${index + 1}。` : "后续维护事项，无本轮验收。"));
  const rows = issues.map(({ number }) => {
    const criterion = `AC-${number}`;
    return { ...up, number, files: [`src/batch-${number}.mts`], sourcePaths: [], criteria: [criterion],
      validation: [{ criterion, procedure: `打开结果 ${number}`, expected: `显示结果 ${number}` }] };
  });
  await mkdir(join(repo, "src"));
  for (const { number, files: [path] } of rows) {
    assert.ok(path);
    await writeFile(join(repo, path), `export const result = ${number};\n`);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "src");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const flow = await readyQualityFlow("推进既有工单交付");
  flow.project = { repository: { revision: git("rev-parse", "HEAD"), commits: [] },
    plan: { status: "read" }, github: { status: "read", repo: "a/b" }, issueCandidates: snapshotIssueCandidates(issues) };
  const acceptance = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
    ?.sections.find(section => section.title === "验收条件");
  assert.ok(acceptance);
  acceptance.text += Array.from({ length: required - 1 }, (_, index) => `\n用户能核对结果 ${index + 2}`).join("");
  return { repo, flow, issues, rows };
}

function existingBatchDelivery(select: ReturnType<typeof createGitHubSelector>, issues: readonly IssueDetail[]) {
  let claims = 0;
  let assignments = 0;
  let starts = 0;
  let reviews = 0;
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => [...issues],
    async read(number) {
      const issue = issues.find(item => item.number === number);
      assert.ok(issue);
      return structuredClone(issue);
    },
    async assign() { assignments++; assert.fail("授权前不得指派"); },
    delivery: { checkout: async () => assert.fail("授权前不得准备工作区"), find: async () => undefined,
      publish: async () => assert.fail("授权前不得发布") },
  };
  const github = createIssueDispatch(tracker, { load: (): Claim[] => [], save: () => true },
    async () => assert.fail("不得启动核验"), () => true, 1, new Map([["member", tracker]]), {
      specs: new Map(), conversation: true, pollMs: 60_000,
      async prepare() { starts++; assert.fail("授权前不得开工"); },
    });
  let finish: (proposal: IssueProposal) => void = () => {};
  const settled = new Promise<IssueProposal>(resolve => { finish = resolve; });
  const service = createConversationDelivery({
    permits: actor => github.permits(actor), suggest: () => github.suggest(),
    claimApproved: (...args) => { claims++; return github.claimApproved(...args); },
  }, { load: () => [], save(_id, proposal) {
    if (proposal.status !== "selecting" && proposal.status !== "reviewing") finish(proposal);
    return true;
  } }, select, async (packet, signal) => {
    reviews++;
    return passingQualityReview(packet, signal);
  }, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, `固定源码 ${path}`])));
  return { service, settled, counts: () => ({ claims, assignments, starts, reviews }), async close() {
    await service.close();
    await github.close();
  } };
}

function assertVisibleIssues(request: { prompt: string; untrustedContext: string }, numbers: number[]) {
  const context = JSON.parse(request.untrustedContext) as { issues: { number: number }[] };
  assert.deepEqual(context.issues.map(issue => issue.number), numbers);
  const listed = numbers.map(number => `#${number}`).join("、") || "无";
  assert.ok(request.prompt.includes(`本轮可选 GitHub Issue（${numbers.length} 张）：${listed}。`));
}

test("AC-1 四张与五张既有 Issue 分别共用一张待授权卡，授权前零认领和开工", { timeout: 10_000 }, async t => {
  for (const count of [4, 5]) await t.test(`AC-1 ${count} 张既有 Issue`, async subtest => {
    const { repo, flow, issues, rows } = await existingIssueBatch(subtest, count);
    const selector = createGitHubSelector(repo, { timeoutMs: 2000 }, createPlanningFileCatalog(repo), async () => JSON.stringify({ issues: rows }));
    const run = existingBatchDelivery(selector, issues);
    try {
      assert.equal(run.service.begin(flow, "首版"), true);
      assert.equal((await run.settled).status, "pending");
      const cards = run.service.cards([flow], "member");
      assert.equal(cards.length, 1);
      assert.deepEqual(run.service.cards([flow], "other"), []);
      const [card] = cards;
      assert.ok(card);
      const ranges = card.prompt.split(/#(?=\d+\b)/).slice(1).flatMap(section => {
        const files = [...new Set(section.match(/src\/batch-\d+\.mts/g) ?? [])];
        return files.length ? [{ number: Number(/^\d+/.exec(section)?.[0]), files }] : [];
      });
      assert.deepEqual(ranges, rows.map(({ number, files }) => ({ number, files })));
      assert.deepEqual(run.counts(), { claims: 0, assignments: 0, starts: 0, reviews: 1 });
    } finally { await run.close(); }
  });
});

test("AC-2 普通选单的提示、资料和校验支持六张全集、完整子集及空候选", async t => {
  const signal = new AbortController().signal;
  for (const count of [6, 4]) {
    const { repo, flow, issues, rows } = await existingIssueBatch(t, 6, count);
    const expected = rows.slice(0, count);
    const select = createGitHubSelector(repo, { timeoutMs: 2000 }, createPlanningFileCatalog(repo), async request => {
      assertVisibleIssues(request, issues.map(issue => issue.number));
      return JSON.stringify({ issues: expected });
    });
    const selected = await select(flow, "首版", issues, signal);
    assert.ok(Array.isArray(selected));
    assert.deepEqual(selected.map(({ number, criteria }) => ({ number, criteria })),
      expected.map(({ number, criteria }) => ({ number, criteria })));
  }
  const { repo, flow, rows } = await existingIssueBatch(t, 1);
  const select = (value: typeof rows) => createGitHubSelector(repo, { timeoutMs: 2000 }, createPlanningFileCatalog(repo), async request => {
    assertVisibleIssues(request, []);
    return JSON.stringify({ issues: value });
  })(flow, "首版", [], signal);
  assert.deepEqual(await select([]), []);
  await assert.rejects(select(rows), /不在本轮候选资料/);
});

test("AC-3 四张既有 Issue 的单项违规均在质量复核和授权前拦截", { timeout: 10_000 }, async t => {
  const { repo, flow, issues, rows } = await existingIssueBatch(t, 4);
  const [first, second, ...rest] = rows;
  const secondIssue = issues[1];
  assert.ok(first && second && secondIssue && flow.project);
  secondIssue.body = `- 依赖 #${first.number}`;
  flow.project.issueCandidates = snapshotIssueCandidates(issues);
  const dependent = { ...second, dependsOn: [first.number] };
  const valid = [first, dependent, ...rest];
  assert.equal(readGitHubSelection(JSON.stringify({ issues: valid }), issues,
    new Set(rows.flatMap(row => row.files)), rows.flatMap(row => row.criteria)).length, valid.length);
  const cases = [
    { name: "重复编号", value: [{ ...first, number: second.number }, dependent, ...rest] },
    { name: "集合外编号", value: [{ ...first, number: 99 }, dependent, ...rest] },
    { name: "跨单编辑路径重叠", value: [first, { ...dependent, files: first.files }, ...rest] },
    { name: "遗漏正文前置", value: [first, second, ...rest] },
    { name: "未知依赖", value: [{ ...first, dependsOn: [99] }, dependent, ...rest] },
    { name: "依赖环", value: [{ ...first, dependsOn: [second.number] }, dependent, ...rest] },
    { name: "验收漏项", value: valid.slice(0, -1), gap: "AC-4" },
    { name: "验证编号错配", value: [{ ...first, validation: dependent.validation }, dependent, ...rest] },
  ];
  for (const { name, value, gap } of cases) await t.test(`AC-3 ${name}`, async () => {
    const prompts: string[] = [];
    const selector = createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async request => {
      prompts.push(request.prompt);
      return JSON.stringify({ intent: "existing", issues: value });
    });
    const run = existingBatchDelivery(selector, issues);
    try {
      assert.equal(run.service.begin(flow, "首版"), true);
      const proposal = await run.settled;
      assert.ok(prompts.length > 0);
      assert.ok(proposal.status === "blocked" || proposal.status === "uncertain");
      assert.deepEqual(run.service.cards([flow], "member"), []);
      assert.deepEqual(run.counts(), { claims: 0, assignments: 0, starts: 0, reviews: 0 });
      if (gap) {
        assert.equal(prompts.length, 2);
        assert.ok(prompts[1]?.includes(`现有 Issue 未覆盖 ${gap}。`));
        assert.ok(proposal.error?.includes(`未覆盖验收项 ${gap}。`));
      }
    } finally { await run.close(); }
  });
});

test("AC-4 自动发现只允许绑定工单单独待授权，缺少绑定时可选集合为空", { timeout: 10_000 }, async t => {
  const { repo, flow, issues, rows } = await existingIssueBatch(t, 2, 1);
  const [bound, distractor] = issues;
  const [first, second] = rows;
  assert.ok(bound && distractor && first && second && flow.project);
  flow.discoveredIssue = { repo: "a/b", number: bound.number };
  flow.project.issueCandidates = snapshotIssueCandidates([bound]);
  const alternate = { ...first, number: distractor.number, files: second.files };
  const selectorFor = (value: typeof rows, visible: number[]) => createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async request => {
    assertVisibleIssues(request, visible);
    assert.deepEqual(request.outputSchema.required, ["issues"]);
    return JSON.stringify({ issues: value });
  });
  const signal = new AbortController().signal;
  const boundOnly = selectorFor([first], [bound.number]);
  const selected = await boundOnly(flow, "首版", issues, signal);
  assert.ok(Array.isArray(selected));
  assert.deepEqual(selected.map(issue => issue.number), [bound.number]);
  for (const value of [[alternate], [first, alternate]]) {
    await assert.rejects(selectorFor(value, [bound.number])(flow, "首版", issues, signal), /不在本轮候选资料/);
  }
  assert.deepEqual(await selectorFor([], [])(flow, "首版", [distractor], signal), []);
  await assert.rejects(selectorFor([first], [])(flow, "首版", [distractor], signal), /不在本轮候选资料/);
  const run = existingBatchDelivery(boundOnly, [bound]);
  try {
    assert.equal(run.service.begin(flow, "首版"), true);
    const proposal = await run.settled;
    assert.equal(proposal.status, "pending");
    assert.deepEqual(proposal.items.map(issue => issue.number), [bound.number]);
    assert.equal(run.service.cards([flow], "member").length, 1);
    assert.deepEqual(run.counts(), { claims: 0, assignments: 0, starts: 0, reviews: 1 });
  } finally { await run.close(); }
});

test("授权卡仅由发起者回答，固定计划并阻止双击重复派发", async () => {
  const flow = await readyQualityFlow("继续推进首版开发");
  flow.project = { repository: { revision: "f".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const saved = new Map<string, IssueProposal>();
  const approvals: unknown[] = [];
  const item = makeIssue(1);
  const service = (fail = false) => createConversationDelivery({
    permits: () => true, suggest: async () => [item],
    async claimApproved(_id, actor, specs, approval) {
      approvals.push({ actor, specs, approval });
      if (fail) throw Error("批量认领中断。");
    },
  }, { load: () => [...saved.values()], save(id, p) { saved.set(id, structuredClone(p)); return true; } },
  async () => readGitHubSelection(JSON.stringify({ issues: [up] }), [item], available, ["AC-1"], readable),
  passingQualityReview, async (_revision, paths) => {
    assert.deepEqual(paths, ["src/main.mts", route]);
    return { [route]: "export const path = '/api/state';", "src/main.mts": "export const feature = true;" };
  });
  const initial = service();
  initial.begin(flow, "首版");
  await setImmediate();
  assert.equal(approvals.length, 0);
  assert.equal(initial.cards([flow], "other").length, 0);
  const card = initial.cards([flow], "member")[0];
  assert.ok(card);
  await initial.close();
  const pending = saved.get(card.id);
  assert.ok(pending);
  assert.ok(pending.quality);
  assert.deepEqual(initial.statuses([flow], "member")[0]?.quality, pending.quality);
  assert.deepEqual(initial.statuses([flow], "other"), []);
  assert.equal(Object.hasOwn(card, "quality"), false);
  const response = { authorization: "授权执行并开草稿 PR" };
  const failed = service(true);
  assert.equal(await failed.answer(card.id, "member", response, [flow]), 409);
  await failed.close();
  const recovered = service();
  assert.ok(recovered.locks(flow.id));
  assert.equal(recovered.statuses([flow], "member")[0]?.approved, true);
  assert.equal(recovered.begin(flow, "首版", true), false);
  await recovered.close();

  saved.set(card.id, pending);
  approvals.length = 0;
  const resumed = service();
  assert.equal(await resumed.answer(card.id, "other", response, [flow]), 404);
  const revised = structuredClone(flow);
  const plan = currentDevelopmentPlan(revised);
  assert.ok(plan);
  const revise = (change: Partial<typeof plan>) => {
    revised.outputs = flow.outputs.map(output => ({ ...output, artifacts: output.artifacts.map(artifact =>
      artifact.id === plan.id ? { ...artifact, ...change } : artifact) }));
  };
  revise({ version: 2 });
  assert.deepEqual(resumed.statuses([revised], "member"), []);
  assert.equal(await resumed.answer(card.id, "member", response, [revised]), 409);
  revise({ sections: [{ title: "开发计划", text: "相同版本号、不同正文" }] });
  assert.equal(await resumed.answer(card.id, "member", response, [revised]), 409);
  revised.outputs = flow.outputs.map(output => ({ ...output, artifacts: output.artifacts.map(artifact =>
    artifact.kind === "prd" ? { ...artifact, version: artifact.version + 1 } : artifact) }));
  assert.equal(resumed.cards([revised], "member").length, 0);
  assert.equal(await resumed.answer(card.id, "member", response, [revised]), 409);
  assert.equal(approvals.length, 0);
  assert.equal(await resumed.answer(card.id, "member", { ...response, issue: 99 }, [flow]), 422);
  assert.deepEqual((await Promise.all([
    resumed.answer(card.id, "member", response, [flow]), resumed.answer(card.id, "member", response, [flow]),
  ])).sort(), [200, 409]);
  const { policy, flowDigest, batchDigest } = pending.quality;
  assert.deepEqual(approvals, [{ actor: "member", approval: { flowId: flow.id, planId: plan.id, version: 1,
    quality: { policy, flowDigest, batchDigest } },
    specs: new Map([[1, { instructions: `${up.instructions}\nAC-1：按确认指引操作后检查产物 → 产物符合验收要求`,
      files: up.files, sourcePaths: [route], dependsOn: [], baseRevision: "f".repeat(40), issueRevision: issueRevision(item) }]]) }]);
  assert.ok(resumed.locks(flow.id));
  await resumed.close();
});
