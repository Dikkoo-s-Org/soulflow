import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { IssueDetail } from "../../../src/connections/issue-tracker.mts";
import { createPlanningFileCatalog } from "../../../src/connections/git/sources.mts";
import { createGitHubSelector } from "../../../src/planning/github-selection.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { makeIssue } from "../fixtures/batch.mts";
import { existingIssueBatch, existingBatchDelivery, assertVisibleIssues } from "./fixtures.mts";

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
    `请修改\`${source}\`.`,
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
    `https://example.invalid/a,${tailTest}`, `https://example.invalid/a;${tailTest}`,
    `https://example.invalid/a(${tailTest})`, `https://example.invalid/a:${tailTest}`,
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
