import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createGitHubDelivery } from "../../../src/connections/github/delivery.mts";
import type { CheckedIssue } from "../../../src/delivery/execution-contracts.mts";
import { describeIssuePull } from "../../../src/workbench/issue/pull-description.mts";
import { checkoutApprovedRefresh, proveRefreshedSources } from "../../../src/execution/issue/source-handoff.mts";
import { createDispatchMonitor } from "../../../src/execution/dispatch-monitor.mts";
import { createIssueDeveloper, IssueDeliverySourcesChanged } from "../../../src/execution/issue/deliver.mts";

test("[AC-1] 固定授权提交发布安全中文草稿，目标回退且重复发布保留已有内容", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-approved-refresh-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "remote"), workspace = join(root, "source");
  await mkdir(repository);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(repository, "init", "-q", "--initial-branch=main");
  await mkdir(join(repository, "src"));
  await writeFile(join(repository, "src/main.mts"), "export const value = 1;\n");
  await writeFile(join(repository, "src/upstream.mts"), "export const upstream = 1;\n");
  git(repository, "add", ".");
  git(repository, "commit", "-qm", "original");
  const original = git(repository, "rev-parse", "HEAD");
  git(repository, "switch", "-c", "feat/upstream");
  await writeFile(join(repository, "src/upstream.mts"), "export const upstream = 2;\n");
  git(repository, "commit", "-am", "upstream");
  const side = git(repository, "rev-parse", "HEAD");
  git(repository, "switch", "main");
  git(repository, "merge", "--no-ff", "--no-edit", "feat/upstream");
  const approved = git(repository, "rev-parse", "HEAD");
  await writeFile(join(repository, "src/main.mts"), "export const value = 9;\n");
  git(repository, "commit", "-am", "later main");
  const latest = git(repository, "rev-parse", "HEAD");
  git(root, "clone", "-q", "--", repository, workspace);
  const runGit = async (args: string[]) => git(workspace, ...args);
  const producer = { issue: 1, pull: 10, head: side, merge: approved, baseName: "main", files: ["src/upstream.mts"], sources: ["src/upstream.mts"] };
  await assert.rejects(checkoutApprovedRefresh(runGit, side), IssueDeliverySourcesChanged);
  await assert.rejects(checkoutApprovedRefresh(runGit, "f".repeat(40)), IssueDeliverySourcesChanged);
  assert.equal(git(workspace, "rev-parse", "HEAD"), latest);
  await assert.rejects(proveRefreshedSources(runGit, original, approved, ["src/main.mts", "src/upstream.mts"], undefined,
    [approved], [producer]), IssueDeliverySourcesChanged, "普通复核仍必须使用当前主干");
  await checkoutApprovedRefresh(runGit, approved);
  const proof = await proveRefreshedSources(runGit, original, approved, ["src/main.mts", "src/upstream.mts"], undefined, [approved], [producer]);
  assert.equal(proof.execution, approved);
  assert.equal(await readFile(join(workspace, "src/main.mts"), "utf8"), "export const value = 1;\n");

  let reviewed = false, started = false;
  const stoppedAtModel = new Error("固定源码已交给模型夹具");
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), { root: join(root, "artifacts"), image: "unused", timeoutMs: 5000,
    startTask: options => {
      started = true;
      assert.equal(git(options.workspace, "rev-parse", "HEAD"), approved);
      assert.ok(options.untrustedContext);
      assert.match(options.untrustedContext, /export const value = 1/);
      throw stoppedAtModel;
    } });
  await assert.rejects(prepare({ number: 2, branch: "feat/2-123456789abc", upstream: [approved],
    spec: { files: ["src/main.mts"], instructions: "固定授权", dependsOn: [1], baseRevision: original,
      sourcePaths: ["src/upstream.mts"], sourceFrom: [{ issue: 1, path: "src/upstream.mts" }] },
    publisher: { checkout: async target => { git(root, "clone", "-q", "--", repository, target);
      return { base: "main", author: "Fixture", email: "fixture@example.invalid" }; },
      find: async () => undefined, publish: async () => assert.fail("模型夹具停止，不能发布") },
    sourceHandoff: { refreshRevision: approved, reuseApprovedRevision: true, current: async () => [producer],
      review: async (proof, sources) => { reviewed = true; assert.equal(proof.execution, approved);
        assert.equal(sources["src/main.mts"], "export const value = 1;\n"); },
      ready: () => assert.equal(reviewed, true) },
  }, () => {}, new AbortController().signal));
  assert.equal(started, true);

  // 发布适配器使用真实本地 Git push；只模拟 GitHub 的 PR API，不调用远端服务。
  await writeFile(join(workspace, "src/main.mts"), "export const value = 2;\n");
  git(workspace, "commit", "-am", "fixed-source change");
  const head = git(workspace, "rev-parse", "HEAD");
  const branch = "feat/2-123456789abc";
  let created = false;
  let queries = 0, creations = 0, updates = 0;
  let expectedBranch = branch;
  const requests: { title: string; body: string; draft: string }[] = [];
  const checked: CheckedIssue = { head, passingTests: [], validation: {
    commands: [{ step: "focused", exitCode: 0 }, { step: "check", exitCode: 0 }],
    testFiles: [], passed: [], skipped: [],
  } };
  let description = describeIssuePull({ title: "完善草稿 PR 说明", body:
    "工单 CODE · 开发计划 v2\n\n> 可演示结果：读者能看懂改动目标和检查结果\n> 后续干扰文字 password=synthetic-secret\n\n> 可演示结果：不得采用这个目标" },
    checked, head);
  const publisher = createGitHubDelivery("fixture/recovery", async args => {
    if (args[0] === "graphql") queries++;
    if (args[0] === "--method" && args[1] !== "POST") updates++;
    if (args[0] === "graphql") return JSON.stringify({ data: { repository: { pullRequests: { nodes: created ? [{ number: 11,
      state: "OPEN", isDraft: true, headRefOid: head, baseRefName: "main", mergeCommit: null,
      headRepository: { nameWithOwner: "fixture/recovery" }, commits: { nodes: [] } }] : [] } } } });
    assert.ok(args.includes("repos/fixture/recovery/pulls"));
    assert.ok(args.includes("base=main"));
    assert.ok(args.includes(`head=${expectedBranch}`));
    assert.equal(args[0], "--method");
    assert.equal(args[1], "POST");
    const field = (name: string) => {
      const value = args.find(arg => arg.startsWith(`${name}=`));
      assert.ok(value);
      return value.slice(name.length + 1);
    };
    const request = { title: field("title"), body: field("body"), draft: field("draft") };
    assert.equal(request.title, description.title);
    assert.equal(request.body, `${description.body}\n\nCloses #2`);
    assert.equal(request.draft, "true");
    assert.equal(request.body.match(/Closes #2/g)?.length, 1);
    assert.doesNotMatch(request.body, /synthetic-secret|后续干扰|不得采用|@|https?:\/\//i);
    requests.push(request);
    creations++;
    created = true;
    return JSON.stringify({ number: 11 });
  }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(repository)}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/fixture/recovery.git", GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
  const publish = (targetBranch: string, input: { title: string; body: string }) => publisher.publish({
    workspace, branch: targetBranch, head, base: "main", issue: 2, ...input,
  }, new AbortController().signal);
  assert.equal((await publish(branch, description)).number, 11);
  assert.equal(requests[0]?.title, "完善草稿 PR 说明");
  assert.match(requests[0]?.body ?? "", /预期变化[\s\S]+读者能看懂改动目标和检查结果[\s\S]+已成功运行[\s\S]+相关测试、仓库全量检查[\s\S]+GitHub CI[\s\S]+Closes #2$/);
  const originalContent = structuredClone(requests);
  await assert.rejects(publish("feat/3-123456789abc", description), /工单分支/);
  assert.equal((await publish(branch, { title: "后来的标题", body: "后来的正文" })).number, 11);
  assert.deepEqual({ queries, creations, updates }, { queries: 3, creations: 1, updates: 0 });
  assert.deepEqual(requests, originalContent, "复用已有 PR 时不得重写标题或正文");

  const fallbackCases = [
    { title: "安全工单标题", body: "> 普通工单说明\n\n> 可演示结果：后面的目标不得采用", expected: "安全工单标题" },
    { title: "安全工单标题", body: "> 可演示结果：@someone https://example.invalid Closes #99", expected: "安全工单标题" },
    { title: "@someone Closes #99", body: "> 可演示结果：", expected: "工单改动说明" },
  ];
  for (const [index, item] of fallbackCases.entries()) {
    created = false;
    expectedBranch = `feat/2-${String(index + 1).padStart(12, "0")}`;
    description = describeIssuePull(item, undefined, head);
    const previousCreations = creations;
    const previousQueries = queries;
    await publish(expectedBranch, description);
    const saved = structuredClone(requests);
    const published = requests.at(-1);
    assert.equal(published?.title, item.expected);
    assert.ok(published?.body.includes(item.expected));
    assert.match(published.body, /待核实/);
    assert.doesNotMatch(published.body, /已成功运行/);
    await publish(expectedBranch, { title: "重复请求", body: "不得覆盖原说明" });
    assert.equal(creations - previousCreations, 1);
    assert.equal(queries - previousQueries, 3);
    assert.equal(updates, 0);
    assert.deepEqual(requests, saved);
    assert.equal(git(repository, "rev-parse", `refs/heads/${expectedBranch}`), head);
  }
  assert.equal(git(repository, "rev-parse", `refs/heads/${branch}`), head);
  assert.equal(git(repository, "rev-parse", "main"), latest);
  assert.equal(git(repository, "rev-parse", `${head}^`), approved);
});

test("续修只允许发布固定目标分支的干净合并及其后的一次修订", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-review-integration-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = join(root, "remote");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  await mkdir(remote);
  git(remote, "init", "-q", "--initial-branch=main");
  git(remote, "commit", "--allow-empty", "-qm", "original");
  const original = git(remote, "rev-parse", "HEAD"), branch = "feat/2-123456789abc";
  git(remote, "switch", "-qc", branch);
  await mkdir(join(remote, "tests"));
  await writeFile(join(remote, "tests/feature.test.mts"), "export const scenario = 1;\n");
  git(remote, "add", ".");
  git(remote, "commit", "-qm", "first delivery");
  const from = git(remote, "rev-parse", "HEAD");
  git(remote, "switch", "-q", "main");
  await writeFile(join(remote, "dependency.mjs"), "export const dependency = true;\n");
  await mkdir(join(remote, "src"));
  await writeFile(join(remote, "src/context.mts"), `// ${"a".repeat(70_000)}\nexport const integrated = true;\n`);
  git(remote, "add", ".");
  git(remote, "commit", "-qm", "dependency");
  const integrationRevision = git(remote, "rev-parse", "HEAD");
  const repo = "fixture/integration";
  const publisher = createGitHubDelivery(repo, async (args) => {
    if (args[0] === `repos/${repo}`) return JSON.stringify({ default_branch: "main" });
    if (args[0] === "user") return JSON.stringify({ login: "fixture", id: 42 });
    assert.equal(args[0], "graphql");
    const headRefOid = git(remote, "rev-parse", branch);
    return JSON.stringify({ data: { repository: { pullRequests: { nodes: [{ number: 11, state: "OPEN", isDraft: true,
      headRefOid, baseRefName: "main", mergeCommit: null, headRepository: { nameWithOwner: repo }, commits: { nodes: [] } }] } } } });
  }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(remote)}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
  // 每次检出或发布都是独立请求，前面故意失败的尝试不应耗掉下一次的期限。
  const deadline = () => AbortSignal.timeout(10_000);
  assert.ok(publisher.updatePublished);
  let merged: string | undefined;
  let sourceMaterial: string | undefined;
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), { root: join(root, "runs"), image: "unused",
    timeoutMs: 5000, startTask: options => {
      merged = options.workspace;
      const integration = git(options.workspace, "rev-parse", "HEAD");
      assert.equal(git(options.workspace, "rev-list", "--parents", "-n", "1", integration),
        `${integration} ${from} ${integrationRevision}`);
      sourceMaterial = options.untrustedContext;
      throw Error("固定集成源码已交给模型");
    } });
  const prepareInput = { number: 2, branch, upstream: [], publisher, reviewTarget: { branch, head: from, base: "main", integrationRevision },
    spec: { files: ["tests/feature.test.mts"], instructions: "纠正测试", dependsOn: [], baseRevision: original,
      sourcePaths: ["src/context.mts"] } };
  await assert.rejects(prepare({ ...prepareInput, reviewTarget: { ...prepareInput.reviewTarget, integrationRevision: original } }, () => {}, deadline()),
    IssueDeliverySourcesChanged);
  assert.equal(merged, undefined);
  await assert.rejects(prepare({ ...prepareInput,
    reviewTarget: { ...prepareInput.reviewTarget, integrationTree: "0".repeat(40) } }, () => {}, deadline()), IssueDeliverySourcesChanged);
  assert.equal(merged, undefined, "集成树不匹配时不能进入模型");
  await assert.rejects(prepare(prepareInput, () => {}, deadline()));
  assert.ok(merged);
  const integrationTree = git(merged, "rev-parse", "HEAD^{tree}");
  merged = undefined;
  await assert.rejects(prepare({ ...prepareInput,
    reviewTarget: { ...prepareInput.reviewTarget, integrationTree } }, () => {}, deadline()));
  assert.ok(merged, "相同集成树可以再次交给模型");
  assert.match(sourceMaterial ?? "", /export const integrated = true/);
  await writeFile(join(merged, "tests/feature.test.mts"), "export const scenario = 2;\n");
  git(merged, "commit", "-qam", "correct approved test");
  const head = git(merged, "rev-parse", "HEAD");
  const update = { workspace: merged, branch, from, head, pull: 11, base: "main", integrationRevision };
  await assert.rejects(publisher.updatePublished({ ...update, integrationRevision: original }, deadline()), /集成树/);
  assert.equal(git(remote, "rev-parse", branch), from);
  assert.equal((await publisher.updatePublished(update, deadline())).head, head);
  assert.equal(git(remote, "rev-parse", "main"), integrationRevision);

  await t.test("续修发布时核对受检树和 Git 远端版本", async subtest => {
    const checkout = merged as string;
    const bound = (baseRevision: string | undefined) => createGitHubDelivery(repo, async args => {
      assert.match(args[2] ?? "", /\bbaseRefOid\b/);
      const headRefOid = git(remote, "rev-parse", branch);
      return JSON.stringify({ data: { repository: { pullRequests: { nodes: [{ number: 11, state: "OPEN", isDraft: true,
        headRefOid, baseRefName: "main", baseRefOid: baseRevision, mergeCommit: null,
        headRepository: { nameWithOwner: repo }, commits: { nodes: [] } }] } } } });
    }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(remote)}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
    await writeFile(join(checkout, "tests/feature.test.mts"), "export const scenario = 3;\n");
    git(checkout, "commit", "-qam", "ordinary revision");
    const ordinary = git(checkout, "rev-parse", "HEAD");
    const tree = git(checkout, "rev-parse", "HEAD^{tree}");
    const verified = bound(integrationRevision);
    assert.equal((await verified.find(branch, head))?.baseRevision, integrationRevision);
    assert.equal((await bound(undefined).find(branch, head))?.baseRevision, undefined);
    assert.equal((await bound("invalid").find(branch, head))?.baseRevision, undefined);
    const input = { workspace: checkout, branch, from: head, head: ordinary, pull: 11, base: "main",
      tested: { baseRevision: integrationRevision, tree } };
    await subtest.test("[AC-2] [Issue #464] 接口仍返回旧目标时，Git 远端已前进则不推送", async () => {
      assert.ok(verified.updatePublished);
      await assert.rejects(verified.updatePublished({ ...input, tested: { ...input.tested, tree: "0".repeat(40) } }, deadline()), /受检树/);
      const stale = bound(head);
      assert.ok(stale.updatePublished);
      await assert.rejects(stale.updatePublished({ ...input, tested: { baseRevision: head, tree } }, deadline()), /目标分支已变化/);
      assert.equal(git(remote, "rev-parse", branch), head);
    });
    await subtest.test("[AC-1] [Issue #464] 普通和集成续修发布头的唯一父提交与受检树保持一致", async () => {
      assert.ok(verified.updatePublished);
      assert.equal((await verified.updatePublished(input, deadline())).head, ordinary);
      assert.equal(git(remote, "rev-list", "--parents", "-n", "1", ordinary), `${ordinary} ${head}`);
      assert.equal(git(remote, "rev-parse", `${ordinary}^{tree}`), tree);
      assert.equal(git(remote, "rev-list", "--parents", "-n", "1", `${head}^`), `${git(remote, "rev-parse", `${head}^`)} ${from} ${integrationRevision}`);
      assert.equal(git(remote, "rev-parse", `${head}^^{tree}`), integrationTree);
    });
  });
});
