import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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

const catalogCapacity = 240;

async function planningCatalogFixture(t: TestContext) {
  const { repo, flow, issues: [issue], rows: [row] } = await existingIssueBatch(t, 1);
  const project = flow.project;
  const repository = project?.repository;
  assert.ok(issue && row && project && repository);
  const leading = Array.from({ length: catalogCapacity }, (_, index) =>
    `src/catalog-${String(index).padStart(3, "0")}.mts`);
  const targets = ["src/zz-catalog.mts", "tests/zz-catalog.test.mts"] as const;
  await mkdir(join(repo, "tests"));
  await Promise.all([...leading, ...targets].map(path => writeFile(join(repo, path), "export {};\n")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const freeze = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "catalog fixture");
    const revision = git("rev-parse", "HEAD");
    flow.project = { ...project, repository: { ...repository, revision } };
    return revision;
  };
  const revision = freeze();
  return { repo, flow, issue, row, leading, targets, git, freeze, revision };
}

test("AC-1 既有 Issue 声明的尾部源码和测试可选，背景目录仍绑定冻结提交", { timeout: 10_000 }, async t => {
  const { repo, flow, issue, row, targets, git, revision } = await planningCatalogFixture(t);
  const tree = git("ls-tree", "-r", "--name-only", revision, "--", "src", "tests").split("\n");
  const background = tree.slice(0, catalogCapacity);
  assert.equal(tree.length, catalogCapacity + targets.length + 1);
  const positions = targets.map(path => ({ path, position: tree.indexOf(path) + 1, omitted: !background.includes(path) }));
  for (const { position, omitted } of positions) {
    assert.ok(position > catalogCapacity);
    assert.equal(omitted, true);
  }
  t.diagnostic(JSON.stringify({ revision, files: tree.length, positions }));

  const signal = new AbortController().signal;
  const readCatalog = createPlanningFileCatalog(repo);
  const select = async (priority: readonly string[], files: readonly string[]) => {
    const expected = [...priority, ...background].slice(0, catalogCapacity);
    const selector = createGitHubSelector(repo, { timeoutMs: 2000 }, readCatalog, async request => {
      assertVisibleIssues(request, [issue.number]);
      const context = JSON.parse(request.untrustedContext);
      assert.deepEqual(context.availablePaths, expected);
      assert.deepEqual(context.readOnlyPaths, expected);
      return JSON.stringify({ issues: [{ ...row, files }] });
    });
    const selected = await selector(flow, "首版", [issue], signal);
    assert.ok(Array.isArray(selected));
    assert.deepEqual(selected.map(item => item.files), [[...files]]);
  };

  issue.body = `修改源码：\`${targets[0]}\`。\n- ${targets[1]}`;
  await select(targets, targets);
  issue.body = `修改源码：**\`${targets[0]}\`**。\n- _\`${targets[1]}\`_`;
  await select(targets, targets);
  issue.body = `修改文件：**\`${targets[0]}\`**、**\`${targets[1]}\`**。`;
  await select(targets, targets);
  const reversed = [targets[1], targets[0]];
  issue.body = `修改文件：**\`${targets[1]}\`**、**\`${targets[0]}\`**。`;
  await select(reversed, reversed);
  issue.body = `Update ${targets[0]}.\n- ${targets[1]}`;
  await select(targets, targets);
  issue.body = `允许修改 ${targets[0]}、${targets[1]}。`;
  await select(targets, targets);
  issue.body = `- \`${targets[0]}\`: 修正校验\n- ${targets[1]}: 补充测试`;
  await select(targets, targets);
  issue.body = `修改\`${targets[0]}\`，并补充AC-1。\n|\`${targets[1]}\`|测试|`;
  await select(targets, targets);
  issue.body = `修改 ${targets[0]}、\`${targets[1]}\`。`;
  await select(targets, targets);
  issue.body = `修改 ${targets[0]}、[设计说明](https://example.invalid)\n- \`${targets[1]}\``;
  await select(targets, targets);
  issue.body = `修改（${targets[0]}）。另见 ${targets[1]}`;
  await select(targets, targets);
  issue.body = `修改 **${targets[0]}**、_${targets[1]}_。`;
  await select(targets, targets);
  await rm(join(repo, targets[0]));
  await writeFile(join(repo, "src/aaa-working-tree-only.mts"), "export {};\n");
  await select(targets, targets);
  issue.body = "核对现有结果。";
  await select([], row.files);
});

test("AC-1 中文正文紧接 Markdown 链接时仍可选择独立声明的尾部文件", { timeout: 10_000 }, async t => {
  const { repo, flow, issue, row, targets: [source, urlPath], revision } = await planningCatalogFixture(t);
  const signal = new AbortController().signal;
  const readCatalog = createPlanningFileCatalog(repo);
  const background = (await readCatalog(revision, signal)).map(entry => entry.path);
  assert.equal(background.includes(source), false);
  assert.equal(background.includes(urlPath), false);

  const select = createGitHubSelector(repo, { timeoutMs: 2000 }, readCatalog, async request => {
    const context = JSON.parse(request.untrustedContext);
    assert.deepEqual(context.availablePaths, [source, ...background.slice(0, -1)]);
    assert.equal(context.readOnlyPaths.includes(urlPath), false);
    return JSON.stringify({ issues: [{ ...row, files: [source] }] });
  });
  const bodies = [
    `[参考](https://example.invalid)。请修改\`${source}\`。`,
    `[参考](https://example.invalid/version(v1)/\`${urlPath}\`)请修改\`${source}\`。`,
    `[参考](https://example.invalid/a(b(c)))请修改\`${source}\`。`,
    `[参考](https://example.invalid/a(b(c)/\`${urlPath}\`))请修改\`${source}\`。`,
    `[参考](https://example.invalid/a(b\\)c))请修改\`${source}\`。`,
    `[参考](https://example.invalid "参见 \`${urlPath}\` 示例")请修改\`${source}\`。`,
    `[参考](<https://example.invalid> '参见 \`${urlPath}\` 示例')请修改\`${source}\`。`,
    `修改\`${source}\`。[参考](https://example.invalid "参见 \`${urlPath}\` 示例")`,
    `修改[\`${source}\`](https://example.invalid/${urlPath})。`,
    `修改[${source}](../参考 "参见 \`${urlPath}\` 示例")。`,
    `[参考](https://example.invalid\n "参见 \`${urlPath}\` 示例")请修改\`${source}\`。`,
    `<https://example.invalid/${urlPath}>请修改\`${source}\`。`,
    `参考 https://example.invalid。请修改\`${source}\`。`,
    `修改 [\`${source}\`][设计]\n\n[设计]: https://example.invalid/${urlPath}\n "参见 \`${urlPath}\` 示例"`,
    `修改 [${source}][]\n\n[${source}]: ../sample "参见 \`${urlPath}\` 示例"`,
  ];
  for (const body of bodies) {
    issue.body = body;
    const selected = await select(flow, "首版", [issue], signal);
    assert.ok(Array.isArray(selected));
    assert.deepEqual(selected.map(item => item.files), [[source]]);
  }
});

test("AC-2 只有实际候选的有效声明优先，读取和编辑边界仍生效", { timeout: 10_000 }, async t => {
  const { repo, flow, issue, row, targets: [source, tailTest], freeze } = await planningCatalogFixture(t);
  const editLimit = 48;
  const reviewLimit = 128;
  const limits = { SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: editLimit, SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: reviewLimit };
  for (const [name, limit] of Object.entries(limits)) {
    const previous = process.env[name];
    process.env[name] = String(limit);
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  const readOnly = "tests/zz-read-only.test.mts";
  const tooLarge = "tests/zz-review-limit.test.mts";
  const link = "tests/zz-symlink.test.mts";
  const outside = "docs/zz-outside.mts";
  const wrongExtension = "tests/zz-extension.txt";
  await mkdir(join(repo, "docs"));
  await Promise.all([
    writeFile(join(repo, readOnly), " ".repeat(editLimit + 1)),
    writeFile(join(repo, tooLarge), " ".repeat(reviewLimit + 1)),
    symlink(`../${source}`, join(repo, link)),
    writeFile(join(repo, outside), "export {};\n"),
    writeFile(join(repo, wrongExtension), "fixture\n"),
  ]);
  const revision = freeze();
  const project = flow.project;
  assert.ok(project);
  const related = makeIssue(9, `核对 \`${tailTest}\`。`);
  Object.assign(project, { relatedIssues: [related], relatedPullRequests: [{ number: 10, body: related.body }] });
  issue.body = [
    `\`${readOnly}\``, wrongExtension, source, `\`${source}\``, tooLarge, link, outside, "tests/missing.test.mts",
    `/${tailTest}`, `../${tailTest}`, `./${tailTest}`, `tests/../${tailTest}`, `vendor/${tailTest}`,
    `prefix-${tailTest}`, `C:\\workspace\\${tailTest}`, `${tailTest}.bak`, `Update ${tailTest}.bak.`,
    `https://example.invalid/${tailTest}`, `\`https://example.invalid/${tailTest}\``,
    `https://example.invalid/?path=\`${tailTest}\``,
    `https://example.invalid/\`x\`/\`${tailTest}\``,
    `https://example.invalid/\`x\`.\`${tailTest}\``,
    `**https://example.invalid/?path=\`${tailTest}\`**`,
    `prefix**\`${tailTest}\`**`, `**\`${tailTest}\`_`,
  ].map(path => `- ${path}`).join("\n");
  const other = makeIssue(2, `- ${tailTest}`);
  const signal = new AbortController().signal;
  const readCatalog = createPlanningFileCatalog(repo);
  const background = (await readCatalog(revision, signal)).map(entry => entry.path);
  const select = async (candidates: IssueDetail[], visible: number[], priority: string[], files: string[]) => {
    const expected = [...priority, ...background].slice(0, catalogCapacity);
    const selector = createGitHubSelector(repo, { timeoutMs: 2000 }, readCatalog, async request => {
      assertVisibleIssues(request, visible);
      const context = JSON.parse(request.untrustedContext);
      assert.deepEqual(context.readOnlyPaths, expected);
      assert.deepEqual(context.availablePaths, expected.filter(path => path !== readOnly));
      assert.equal(context.relatedIssues[0].body, related.body);
      assert.equal(context.relatedPullRequests[0].body, related.body);
      return JSON.stringify({ issues: files.length ? [{ ...row, files, sourcePaths: [readOnly] }] : [] });
    });
    const selected = await selector(flow, "首版", candidates, signal);
    assert.ok(Array.isArray(selected));
    assert.deepEqual(selected.flatMap(item => item.files), files);
    assert.deepEqual(selected.flatMap(item => item.sourcePaths ?? []), files.length ? [readOnly] : []);
  };

  await select([issue], [issue.number], [readOnly, source], [source]);
  const bodyWithoutStandalonePath = issue.body;
  issue.body += `\n- \`${tailTest}\``;
  await select([issue], [issue.number], [readOnly, source, tailTest], [tailTest]);
  issue.body = bodyWithoutStandalonePath;
  await select([other, issue], [other.number, issue.number], [tailTest, readOnly, source], [source]);
  flow.discoveredIssue = { repo: "a/b", number: issue.number };
  await select([other, issue], [issue.number], [readOnly, source], [source]);
  await select([other], [], [], []);

  for (const path of [readOnly, outside, tailTest]) {
    let called = false;
    const invalid = createGitHubSelector(repo, { timeoutMs: 2000 }, readCatalog, async () => {
      called = true;
      return JSON.stringify({ issues: [{ ...row, files: [path] }] });
    });
    await assert.rejects(invalid(flow, "首版", [other, issue], signal));
    assert.equal(called, true);
  }
  t.diagnostic(JSON.stringify({ revision, editLimit, reviewLimit }));
});

test("AC-2 240 个有效声明保留原声明顺序，241 个在选单和开工前被拦截", { timeout: 10_000 }, async t => {
  const { repo, flow, issue, row, leading, targets, revision } = await planningCatalogFixture(t);
  const priority = [...leading].reverse();
  const [first] = priority;
  assert.ok(first);
  issue.body = [...priority, first, "tests/missing.test.mts"].map(path => `- \`${path}\``).join("\n");
  const signal = new AbortController().signal;
  const readCatalog = createPlanningFileCatalog(repo);
  const atCapacity = createGitHubSelector(repo, { timeoutMs: 2000 }, readCatalog, async request => {
    const context = JSON.parse(request.untrustedContext);
    assert.deepEqual(context.readOnlyPaths, priority);
    assert.deepEqual(context.availablePaths, priority);
    return JSON.stringify({ issues: [{ ...row, files: [first] }] });
  });
  const selected = await atCapacity(flow, "首版", [issue], signal);
  assert.ok(Array.isArray(selected));
  assert.deepEqual(selected.map(item => item.files), [[first]]);

  issue.body += `\n- ${targets[0]}`;
  assert.ok(flow.project);
  flow.project.issueCandidates = snapshotIssueCandidates([issue]);
  let modelCalls = 0;
  const overflow = createGitHubSelector(repo, { timeoutMs: 2000 }, readCatalog, async () => {
    modelCalls++;
    return JSON.stringify({ issues: [row] });
  });
  const capacityError = /正文声明了 241 个合规文件，选单目录上限为 240 个/;
  await assert.rejects(overflow(flow, "首版", [issue], signal), capacityError);
  const run = existingBatchDelivery(overflow, [issue]);
  try {
    assert.equal(run.service.begin(flow, "首版"), true);
    const proposal = await run.settled;
    assert.match(proposal.error ?? "", capacityError);
    assert.deepEqual(run.service.cards([flow], "member"), []);
    assert.equal(modelCalls, 0);
    assert.deepEqual(run.counts(), { claims: 0, assignments: 0, starts: 0, reviews: 0 });
    t.diagnostic(JSON.stringify({ revision, accepted: priority.length, rejected: priority.length + 1,
      error: proposal.error, modelCalls, ...run.counts() }));
  } finally { await run.close(); }
});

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
