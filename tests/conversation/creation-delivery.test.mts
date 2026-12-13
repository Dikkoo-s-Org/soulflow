import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import { assertGitPathMissing, qualitySources } from "../../src/connections/git/sources.mts";
import { createGitHubDelivery } from "../../src/connections/github/delivery.mts";
import type { DeliveryTracker, IssueDetail } from "../../src/connections/issue-tracker.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { createIssueDeveloper } from "../../src/execution/issue/deliver.mts";
import { createLocalDispatchPlanner } from "../../src/local-dispatch/plan.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { approveCreation } from "../../src/workbench/conversation/publication.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { createPlannedIssuePublication } from "../../src/workbench/issue/publication.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { makeIssue } from "./fixtures/batch.mts";

const edit = "src/main.mts";
const paths = ["config/research/sources/skill.json", "docs/acceptance/research/sample-manifest.md"] as const;
const contents = ['{"name":"fixture"}\n', "# Sample manifest\n"];
const smokeImage = process.env.SOULFLOW_TEST_REAL_CREATION_IMAGE;

test("本机授权新增经隔离检查随草稿 PR 发布，远端回读精确内容、模式和受检树", async t => {
  await exerciseCreation(t, "publish");
});

test("[AC-1] [Issue #440] 首轮候选已保存，隔离检查失败仅重试原工单，第二次检出发现占用即停止并保留冲突文件", async t => {
  await exerciseCreation(t, "retry");
});

test("[AC-3] [Issue #440] 候选引用写入中断时不执行专项检查或发布", async t => {
  await exerciseCreation(t, "checkpoint");
});

test("隔离检查后改动暂存内容会阻止推送和草稿 PR", async t => {
  await exerciseCreation(t, "tamper");
});

test("设备模式只保留预览，直接提交批准也不会建单或认领", async t => {
  await exerciseCreation(t, "device");
});

test("已获本机授权的工单在切换到设备模式后保留排队，恢复本机模式可完成", async t => {
  await exerciseCreation(t, "switch");
});

async function exerciseCreation(t: TestContext, scenario: "publish" | "retry" | "tamper" | "device" | "switch" | "checkpoint") {
  const root = await mkdtemp(join(tmpdir(), "souflow-local-creation-"));
  const audit = openActivityStore(":memory:");
  const priorPath = process.env.PATH;
  const realIsolation = scenario === "publish" && smokeImage;
  const repository = join(root, "remote");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trimEnd();
  async function put(workspace: string, path: string, content: string) {
    const file = join(workspace, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  let dispatch: ReturnType<typeof createIssueDispatch> | undefined;
  let delivery: ReturnType<typeof createConversationDelivery> | undefined;
  try {
    await mkdir(repository);
    git(repository, "init", "--quiet", "--initial-branch=main");
    await put(repository, edit, "export const fixture = 1;\n");
    await put(repository, "docs/plan.md", "样本清单计划\n");
    await put(repository, "package.json", JSON.stringify({
      name: "souflow-creation-fixture", version: "1.0.0", scripts: { check: "node --test tests/check.test.mjs" },
    }));
    await put(repository, "package-lock.json", JSON.stringify({
      name: "souflow-creation-fixture", version: "1.0.0", lockfileVersion: 3,
      packages: { "": { name: "souflow-creation-fixture", version: "1.0.0" } },
    }));
    await put(repository, "tests/check.test.mjs", `import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
test("AC-1 验证新建文件", () => {
  for (const [path, content] of ${JSON.stringify(paths.map((path, index) => [path, contents[index]]))}) {
    assert.equal(readFileSync(path, "utf8"), content);
  }
});`);
    git(repository, "add", ".");
    git(repository, "commit", "-qm", "freeze input");
    const base = git(repository, "rev-parse", "HEAD");
    const treeFile = join(root, "tested-tree");
    if (!realIsolation) {
      const bin = join(root, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "docker"), dockerFixture(treeFile, scenario, paths[0]), { mode: 0o700 });
      process.env.PATH = `${bin}:${priorPath}`;
    }

    const issueNumber = 10;
    const pullNumber = 30;
    const repo = "fixture/creation";
    let issue: IssueDetail | undefined;
    let headRef = "";
    let published = "";
    let draftCalls = 0;
    let assigned = 0;
    const workspaces: string[] = [];
    const adapter = createGitHubDelivery(repo, async args => {
      if (args[0] === `repos/${repo}`) return JSON.stringify({ default_branch: "main" });
      if (args[0] === "user") return JSON.stringify({ login: "fixture", id: 42 });
      if (args[0] === "graphql") return JSON.stringify({ data: { repository: { pullRequests: { nodes: published ? [{
        number: pullNumber, state: "OPEN", isDraft: true, headRefOid: published, baseRefName: "main", mergeCommit: null,
        headRepository: { nameWithOwner: repo }, commits: { nodes: [] },
      }] : [] } } } });
      assert.ok(args.includes("draft=true"));
      const branch = args.find(arg => arg.startsWith("head="))?.slice(5);
      assert.ok(branch);
      headRef = `refs/heads/${branch}`;
      published = git(repository, "rev-parse", headRef);
      return JSON.stringify({ number: pullNumber });
    }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(repository)}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
    const tracker: DeliveryTracker = { repo, account: async () => "fixture", candidates: async () => [],
      read: async () => { assert.ok(issue); return structuredClone(issue); },
      assign: async (_number, account) => {
        assigned++;
        assert.ok(issue);
        issue.assignees = [account];
      }, creation: {
        async create({ title, body }) { assert.equal(issue, undefined); issue = { ...makeIssue(issueNumber, body), title }; return issueNumber; },
        async findCreated() { return []; },
      }, delivery: { ...adapter,
        async checkout(path, signal) {
          const checkout = await adapter.checkout(path, signal);
          workspaces.push(path);
          if (scenario === "retry" && workspaces.length === 2) await put(path, paths[0], "占用文件原文");
          return checkout;
        },
      } };
    const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
      root: join(root, "runs"), image: realIsolation || "fixture", timeoutMs: 20_000, createFilesAllowed: paths,
      startTask(options) {
        draftCalls++;
        assert.match(options.prompt, /before 必须是空字符串/);
        return { finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify({
          report: "创建已授权的两个文件",
          edits: paths.map((path, index) => ({ path, before: "", after: contents[index] })),
        }) };
      },
    });
    const flow = await readyQualityFlow("在隔离环境生成两份样本文件。");
    flow.project = { repository: { revision: base, commits: [] }, plan: { path: "docs/plan.md", status: "read" },
      github: { status: "read", repo } };
    const proposals = audit.checkpoint<IssueProposal>("proposals");
    const claims = audit.checkpoint<Claim>("claims");
    if (scenario === "checkpoint") {
      const save = claims.save;
      claims.save = (id, item, event) => item.issueCandidates?.length ? false : save(id, item, event);
    }
    const openDispatch = (executionMode: "device" | "local", maxActive: number) =>
      createIssueDispatch(tracker, claims, async () => assert.fail("工单应进入代码派发"), () => true, maxActive, new Map(),
        { conversation: true, requireQuality: true, executionMode, specs: new Map(), hasAnyWorkerAttempt: () => false,
          pollMs: 60_000, prepare, reviewScopeCurrent: claim => !!delivery?.reviewScope(claim, flow) }, false, () => false);
    const github = openDispatch(scenario === "device" ? "device" : "local", scenario === "switch" ? 0 : 1);
    dispatch = github;
    const planner = createLocalDispatchPlanner({ workspace: repository, routing: undefined, monitor: undefined,
      qualityReviewer: passingQualityReview, signal: new AbortController().signal, ticketOutputMaxBytes: 60_000,
      sourceInputMaxBytes: 60_000,
      result: async start => start().output(),
      split(options) {
        assert.match(options.prompt, /availableCreatePaths/);
        assert.match(JSON.stringify(options.outputSchema), /createFiles/);
        return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
          output: () => JSON.stringify({ tickets: [{
            id: "T1", title: "feat(research): 新增研究样本清单",
            instructions: "问题：研究流程缺少可读取的样本清单。\n\n改动：写入两份已授权的研究样本文件。\n\n不做什么：仅新增指定样本文件，沿用现有执行入口。",
            editPaths: [edit], createFiles: paths, sources: [], criteria: ["AC-1"], dependsOn: [], validation,
            delivery: { outcome: "查看两份新文件", priorityReason: "满足样本验收要求", prerequisites: [] },
          }], batchAcceptance: [] }) };
      },
    });
    const service = createConversationDelivery(github, proposals, async () => "new", passingQualityReview,
      (revision, files, signal) => qualitySources(repository, revision, files, signal),
      { publish: createPlannedIssuePublication(audit.checkpoint("publications")), connection: () => tracker,
        draft: (flow, id, correction) => planner.planGitHub(flow, id, correction, paths),
        verifyCreatePath: (revision, path, signal) => assertGitPathMissing(repository, revision, path, signal),
        ...(scenario !== "device" ? { createFilesAllowed: paths } : {}) });
    delivery = service;
    assert.equal(service.begin(flow, "样本清单计划"), true);
    const signal = AbortSignal.timeout(realIsolation ? 60_000 : 12_000);
    while (!service.cards([flow], "member").length) {
      assert.notEqual(proposals.load()[0]?.status, "uncertain", proposals.load()[0]?.error);
      await delay(20, undefined, { signal });
    }
    const [card] = service.cards([flow], "member");
    assert.ok(card);
    assert.match(card.prompt, /拟新建：/);
    const answer = { authorization: approveCreation };
    assert.equal(await service.answer(card.id, "member", answer, [flow]), scenario === "device" ? 409 : 200);
    if (scenario === "device") {
      assert.equal(issue, undefined);
      assert.equal(assigned, 0);
      assert.equal(draftCalls, 0);
      return;
    }
    if (scenario === "switch") {
      await github.close();
      const [local] = claims.load();
      assert.equal(local?.phase, "waiting");
      dispatch = openDispatch("device", 1);
      await dispatch.refresh();
      const [held] = claims.load();
      assert.equal(held?.phase, "waiting");
      assert.equal(held?.deviceWait, undefined);
      assert.deepEqual(held?.approval, local?.approval);
      assert.equal(workspaces.length, 0);
      await dispatch.close();
      dispatch = openDispatch("local", 1);
      await dispatch.refresh();
    }
    const success = scenario === "publish" || scenario === "switch";
    const phase = success ? "submitted" : "uncertain";
    try {
      while (!claims.load().some(value => value.phase === phase && (scenario !== "retry" || value.retryCount === 1 && workspaces.length === 2))) {
        if (scenario === "retry" && claims.load().some(value => value.phase === "waiting" && value.retryCount === 1)) {
          await github.refresh();
        }
        await delay(30, undefined, { signal });
      }
    } catch (error) {
      t.diagnostic(JSON.stringify(claims.load().map(({ phase, failure, retryCount }) => ({ phase, failure, retryCount }))));
      throw error;
    }
    const [claim] = claims.load();
    assert.ok(claim);
    assert.equal(assigned, 1);
    assert.equal(draftCalls, 1);
    assert.deepEqual(claim.delivery?.createFiles, paths);
    assert.equal(claim.delivery?.baseRevision, base);
    assert.ok(issue);
    assert.match((issue as IssueDetail).body, /拟新建：/);
    if (success) {
      assert.equal(claim.pull?.draft, true);
      assert.equal(claim.checked?.head, published);
      assert.equal(git(repository, "rev-parse", "main"), base);
      assert.equal(git(repository, "rev-parse", headRef), published);
      if (!realIsolation) assert.equal(git(repository, "rev-parse", `${published}^{tree}`), (await readFile(treeFile, "utf8")).trim());
      for (const [index, path] of paths.entries()) {
        assert.match(git(repository, "ls-tree", published, "--", path), /^100644 blob /);
        assert.equal(git(repository, "show", `${published}:${path}`), contents[index]?.trimEnd());
      }
    } else {
      assert.equal(published, "");
      assert.equal(git(repository, "for-each-ref", "refs/heads/feat"), "");
      if (scenario === "checkpoint") {
        assert.equal(claim.issueCandidates, undefined);
        assert.equal(claim.retryCount, undefined);
        await assert.rejects(readFile(treeFile), { code: "ENOENT" });
      }
      if (scenario === "retry") {
        const candidate = claim.issueCandidates?.[0];
        assert.ok(candidate);
        assert.ok(!JSON.stringify(github.snapshot(false)).includes(candidate.artifact));
        assert.equal(candidate.round, 1);
        assert.equal(candidate.head, base);
        assert.equal(candidate.tree, (await readFile(treeFile, "utf8")).trim());
        assert.deepEqual(candidate.files.map(file => [file.path, file.before]), paths.map(path => [path, null]));
        assert.equal(JSON.stringify(candidate).includes("Sample manifest"), false);
        const retryWorkspace = workspaces[1];
        assert.ok(retryWorkspace);
        assert.equal(await readFile(join(retryWorkspace, paths[0]), "utf8"), "占用文件原文");
      }
    }
  } finally {
    await Promise.all([dispatch?.close(), delivery?.close()]);
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    audit.close();
    await rm(root, { recursive: true, force: true });
  }
}

function dockerFixture(treeFile: string, scenario: string, path: string) {
  const q = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  return `#!/bin/sh
set -eu
[ "$1" = run ] || exit 0
for argument do
  case "$argument" in
    type=bind,source=*,target=/workspace,readonly)
      workspace=\${argument#type=bind,source=}
      workspace=\${workspace%,target=/workspace,readonly}
      ;;
  esac
done
[ -n "\${workspace:-}" ] || exit 0
git -C "$workspace" write-tree > ${q(treeFile)}
case ${q(scenario)} in
  retry) exit 1 ;;
  tamper)
    printf '%s\\n' tampered >> "$workspace"/${q(path)}
    git -C "$workspace" add -- ${q(path)} ;;
esac
`;
}
