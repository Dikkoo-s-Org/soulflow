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
import { contentDigest } from "../../src/execution/code-worker/protocol.mts";
import { createDispatchMonitor } from "../../src/execution/dispatch-monitor.mts";
import { createIssueDeveloper } from "../../src/execution/issue/deliver.mts";
import { createCodeWorkerPool } from "../../src/execution/code-worker/pool.mts";
import { prepareCodeProposal, readEditableFiles } from "../../src/execution/local-code-changes.mts";
import { sha256Hex } from "../../src/integrity/sha256.mts";
import { createLocalDispatchPlanner } from "../../src/local-dispatch/plan.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { approveCreation } from "../../src/workbench/conversation/publication.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { createIssueDevelopment } from "../../src/workbench/issue/development.mts";
import { stillAssignee } from "../../src/workbench/issue/claims.mts";
import { candidateAuthorization } from "../../src/workbench/issue/recovery/issue-candidate.mts";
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

test("本机候选的增量修正与重启恢复", async t => {
  await exerciseCreation(t, "resume");
});

test("历史待发布记录沿用原有恢复行为", async t => {
  await t.test("[AC-2] [Issue #457] 旧首轮提交重启后继续发布", child => exerciseCreation(child, "publish", true));
  await t.test("[AC-2] [Issue #457] 旧续修核对候选和提交后继续发布", child => exerciseCreation(child, "resume", true));
});

test("[AC-1] [Issue #457] 设备候选通过检查后不生成普通工单运行凭据", t => exerciseCreation(t, "device-execution"));
test("[AC-1] [Issue #457] 无普通候选的 PR 续修通过检查后不生成运行凭据", t => exerciseCreation(t, "review-fix"));

async function exerciseCreation(t: TestContext,
  scenario: "publish" | "retry" | "tamper" | "device" | "switch" | "checkpoint" | "resume" | "device-execution" | "review-fix",
  legacy = false) {
  const root = await mkdtemp(join(tmpdir(), "souflow-local-creation-"));
  const audit = openActivityStore(":memory:");
  const priorPath = process.env.PATH;
  const realIsolation = (scenario === "publish" || scenario === "resume") && smokeImage;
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
    const bin = join(root, "bin");
    const pushLog = join(root, "pushes");
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await mkdir(bin);
    await writeFile(pushLog, "");
    await writeFile(join(bin, "git"), `#!/bin/sh
set -eu
case "$*" in
  *"cat-file commit "*)
    if [ -f "$0.pause" ]; then
      touch "$0.entered"
      while [ -f "$0.pause" ]; do sleep 0.02; done
    fi ;;
esac
for argument do
  if [ "$argument" = push ]; then
    printf '%s\\n' push >> ${q(pushLog)}
    break
  fi
done
exec ${q(realGit)} "$@"
`, { mode: 0o700 });
    if (!realIsolation) {
      await writeFile(join(bin, "docker"), dockerFixture(treeFile, scenario, paths[0]), { mode: 0o700 });
    }
    process.env.PATH = `${bin}:${priorPath}`;

    const issueNumber = 10;
    const pullNumber = 30;
    const repo = "fixture/creation";
    let issue: IssueDetail | undefined;
    let headRef = "";
    let published = "";
    let draftCalls = 0;
    const prompts: { prompt: string; context: string }[] = [];
    let assigned = 0;
    let holdPublish = scenario === "publish" || scenario === "resume";
    let publishCalls = 0;
    const preparations: Parameters<ReturnType<typeof createIssueDeveloper>>[0][] = [];
    const workspaces: string[] = [];
    const adapter = createGitHubDelivery(repo, async args => {
      if (args[0] === `repos/${repo}`) return JSON.stringify({ default_branch: "main" });
      if (args[0] === "user") return JSON.stringify({ login: "fixture", id: 42 });
      if (args[0] === "graphql") return JSON.stringify({ data: { repository: { pullRequests: { nodes: published ? [{
        number: pullNumber, state: "OPEN", isDraft: true, headRefOid: published, baseRefName: "main", mergeCommit: null,
        headRepository: { nameWithOwner: repo }, commits: { nodes: [] },
      }] : [] } } } });
      assert.ok(args.includes("draft=true"));
      publishCalls++;
      const branch = args.find(arg => arg.startsWith("head="))?.slice(5);
      assert.ok(branch);
      headRef = `refs/heads/${branch}`;
      published = git(repository, "rev-parse", headRef);
      return JSON.stringify({ number: pullNumber });
    }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(repository)}.insteadOf`,
      GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
    const tracker: DeliveryTracker = { repo, account: async () => "fixture", candidates: async () => [],
      read: async () => {
        if (holdPublish && claims.load()[0]?.phase === "readyToPublish") throw Error("发布前回读暂时中断");
        assert.ok(issue);
        return structuredClone(issue);
      },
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
    const editOutput = JSON.stringify({ report: "修正样本", edits: [{ path: edit, before: "fixture = 1", after: "fixture = 2" }] });
    let deviceCalls = 0;
    let tested: { id: string; patch: string; revision: string } | undefined;
    const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
      root: join(root, "runs"), image: realIsolation || "fixture", timeoutMs: 20_000, createFilesAllowed: paths,
      ...(scenario === "device-execution" ? {
        workers: {
          ...createCodeWorkerPool(audit.checkpoint("fixture-workers"), new Set()),
          testedPatch: () => tested,
          async execute(input, signal, _timeout, _started, revalidate) {
            deviceCalls++;
            assert.equal(input.issue, issueNumber);
            assert.equal(input.revision, base);
            await revalidate(signal);
            const editable = await readEditableFiles(repository, [edit]);
            const scratch = await mkdtemp(join(root, "device-proposal-"));
            const proposed = await prepareCodeProposal(scratch, editable, async () => editOutput);
            tested = { id: "a2fcda05-5819-4d65-989a-cc222e367b23", patch: contentDigest(JSON.stringify(proposed.changes)), revision: base };
            return { phase: "tested" as const, id: tested.id, digest: sha256Hex(JSON.stringify(input)), at: Date.now(),
              output: editOutput, patch: tested.patch };
          },
        },
      } : {}),
      startTask(options) {
        draftCalls++;
        if (scenario === "device-execution") assert.fail("应由设备提供候选");
        if (scenario === "review-fix") return { finished: Promise.resolve("completed"), close() {}, output: () => editOutput };
        if (scenario === "resume") {
          prompts.push({ prompt: options.prompt, context: options.untrustedContext ?? "" });
          return { finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify({
            report: "修正样本",
            edits: draftCalls === 1 ? [
              { path: edit, before: "fixture = 1", after: "fixture = 2" },
              { path: paths[0], before: "", after: '{"name":"wrong-value"}\n' },
              { path: paths[1], before: "", after: contents[1] },
            ] : [{ path: paths[0], before: "wrong-value", after: "fixture" }],
          }) };
        }
        assert.match(options.prompt, /before 必须是空字符串/);
        return { finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify({
          report: "创建已授权的两个文件",
          edits: paths.map((path, index) => ({ path, before: "", after: contents[index] })),
        }) };
      },
    });
    if (scenario === "device-execution" || scenario === "review-fix") {
      const branch = "fix/fixture-review";
      const baselineTree = git(repository, "rev-parse", `${base}^{tree}`);
      let reviewTarget: { branch: string; head: string; base: string } | undefined;
      if (scenario === "review-fix") {
        const head = git(repository, "commit-tree", baselineTree, "-p", base, "-m", "review head");
        git(repository, "branch", branch, head);
        reviewTarget = { branch, head, base: "main" };
      }
      const input: Parameters<typeof prepare>[0] = {
        number: issueNumber, branch, upstream: [],
        spec: { instructions: "修正样本值。", files: [edit], dependsOn: [], baseRevision: base },
        publisher: { ...adapter,
          async checkoutPublished(workspace, target, signal) {
            signal.throwIfAborted();
            assert.deepEqual(target, reviewTarget);
            git(workspace, "fetch", repository, target.branch);
            git(workspace, "checkout", "--detach", target.head);
          },
        },
        ...(reviewTarget ? { reviewTarget } : { requireDevice: true as const }),
        workerProof: { repo, issueRevision: sha256Hex("fixture issue"), plan: {
          flowId: "fixture-flow", version: 1, flowDigest: sha256Hex("fixture flow"), batchDigest: sha256Hex("fixture batch"),
        } },
        candidateCheckpoint: { round: 1, authorization: sha256Hex("fixture approval"), save: () => assert.fail("不应保存普通工单候选") },
        async revalidateWorker(signal) { signal.throwIfAborted(); },
      };
      const prepared = await prepare(input, () => {}, new AbortController().signal);
      const parent = reviewTarget?.head ?? base;
      assert.equal(prepared.executionRevision, parent);
      assert.equal(git(prepared.workspace, "show", "-s", "--format=%P", prepared.head), parent);
      assert.equal(git(prepared.workspace, "show", `${prepared.head}:${edit}`), "export const fixture = 2;");
      const testedTree = (await readFile(treeFile, "utf8")).trim();
      assert.ok(prepared.checked);
      assert.equal(prepared.checked.head, prepared.head);
      assert.equal(Object.hasOwn(prepared.checked, "runReceipt"), false);
      assert.deepEqual([deviceCalls, draftCalls], reviewTarget ? [0, 1] : [1, 0]);
      if (reviewTarget) {
        assert.equal(testedTree, baselineTree);
        assert.equal(Object.hasOwn(prepared.checked, "deviceRunReceipt"), false);
      } else await t.test("[AC-1] [Issue #462] 主机固定设备改动树并将该尝试绑定至受检提交", async () => {
        const checked = prepared.checked;
        const receipt = checked?.deviceRunReceipt;
        assert.ok(checked && receipt && tested);
        assert.equal(receipt.version, 1);
        assert.equal(receipt.attemptId, tested.id);
        assert.equal(receipt.patchDigest, tested.patch);
        assert.equal(receipt.executionRevision, base);
        assert.equal(receipt.head, prepared.head);
        assert.notEqual(testedTree, baselineTree);
        assert.equal(receipt.tree, testedTree);
        assert.equal(git(prepared.workspace, "show", "-s", "--format=%P %T", prepared.head), `${base} ${testedTree}`);
        assert.equal(receipt.resultDigest, sha256Hex(JSON.stringify({ passingTests: checked.passingTests,
          ...(checked.validation === undefined ? {} : { validation: checked.validation }) })));
        const recovery = { ...input, recoverCheckedHead: prepared.head };
        const recovered = await prepare(recovery, () => assert.fail(), new AbortController().signal);
        assert.deepEqual(recovered.checked?.deviceRunReceipt, receipt);
        await assert.rejects(prepare({ ...recovery, revalidateWorker: async () => { tested = undefined; } },
          () => assert.fail(), new AbortController().signal));
        assert.deepEqual([deviceCalls, draftCalls], [1, 0]);
      });
      return;
    }
    const flow = await readyQualityFlow("在隔离环境生成两份样本文件。");
    flow.project = { repository: { revision: base, commits: [] }, plan: { path: "docs/plan.md", status: "read" },
      github: { status: "read", repo } };
    const proposals = audit.checkpoint<IssueProposal>("proposals");
    let claims = audit.checkpoint<Claim>("claims");
    if (scenario === "checkpoint") {
      const save = claims.save;
      claims.save = (id, item, event) => item.issueCandidates?.length ? false : save(id, item, event);
    }
    let workerStarted = false;
    const openDispatch = (executionMode: "device" | "local", maxActive: number, offered = false) =>
      createIssueDispatch(tracker, claims, async () => assert.fail("工单应进入代码派发"), () => true, maxActive, new Map(),
        { conversation: true, requireQuality: true, executionMode, specs: new Map(), hasAnyWorkerAttempt: () => offered || workerStarted,
          pollMs: 60_000,
          prepare(input, connected, signal, account) {
            preparations.push(input);
            return prepare(input, connected, signal, account);
          },
          reviewScopeCurrent: claim => !!delivery?.reviewScope(claim, flow) }, false, () => false);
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
    const signal = AbortSignal.timeout(realIsolation ? 60_000 : scenario === "resume" ? 36_000 : 12_000);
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
    async function verifyReadyPublication() {
      while (claims.load()[0]?.phase !== "readyToPublish") {
        assert.ok(!["uncertain", "deliveryFailed"].includes(claims.load()[0]?.phase ?? ""));
        await delay(20, undefined, { signal });
      }
      await dispatch?.close();
      holdPublish = false;
      const ready = claims.load()[0];
      const prepared = ready?.prepared;
      const checked = prepared?.checked;
      const receipt = checked?.runReceipt;
      const candidates = ready?.issueCandidates;
      const candidate = candidates?.at(-1);
      const input = preparations.at(-1);
      assert.ok(ready?.approval && prepared && checked && receipt && candidates && candidate && input?.workerProof);
      const { repo: proofRepo, issueRevision, plan } = input.workerProof;
      const { spec } = input;
      const round = scenario === "resume" ? 2 : 1;
      const refsBefore = git(repository, "for-each-ref", "refs/heads");
      const callsBefore = [assigned, draftCalls, workspaces.length, preparations.length];
      const replayPrepared = async (seed: Claim, expected: "submitted" | "uncertain" | "readyToPublish",
        change?: "assignee" | "body" | "worker") => {
        const path = join(root, "prepared.sqlite");
        const writer = openActivityStore(path);
        try { assert.ok(writer.checkpoint<Claim>("claims").save(String(issueNumber), seed)); }
        finally { writer.close(); }
        const reader = openActivityStore(path);
        const original = claims;
        claims = reader.checkpoint<Claim>("claims");
        const restored = openDispatch("local", 1);
        const originalIssue = issue;
        try {
          if (!legacy && round === 1 && (expected !== "uncertain" || change)) {
            await duringCommitRead(bin, signal, restored, async () => {
              if (expected === "readyToPublish") return restored.close();
              assert.ok(issue);
              if (change === "assignee") issue = { ...issue, assignees: [] };
              if (change === "worker") workerStarted = true;
              if (change === "body") issue = { ...issue, body: `${issue.body}\n修改验收范围` };
              await restored.refresh();
            });
          } else await restored.refresh();
          while (expected !== "readyToPublish" && !["uncertain", "submitted", "deliveryFailed"].includes(claims.load()[0]?.phase ?? "")) {
            await delay(20, undefined, { signal });
          }
          const result = claims.load()[0];
          assert.equal(result?.phase, expected);
          assert.deepEqual([assigned, draftCalls, workspaces.length, preparations.length], callsBefore);
          assert.deepEqual(result.issueCandidates, seed.issueCandidates);
          if (expected !== "submitted") {
            assert.equal(result.target, undefined);
            assert.equal(await readFile(pushLog, "utf8"), "");
            assert.equal(publishCalls, 0);
            assert.equal(git(repository, "for-each-ref", "refs/heads"), refsBefore);
          }
          return result;
        } finally {
          await restored.close();
          issue = originalIssue;
          workerStarted = false;
          claims = original;
          reader.close();
        }
      };
      const withChecked = (value: typeof checked): Claim => ({ ...ready, prepared: { ...prepared, checked: value } });
      const withoutReceipt = (seed: Claim) => {
        assert.ok(seed.prepared?.checked);
        const { runReceipt: _runReceipt, ...previousChecked } = seed.prepared.checked;
        return { ...seed, prepared: { ...seed.prepared, checked: previousChecked } };
      };
      const withHead = (head: string): Claim => ({ ...ready, prepared: { ...prepared, head,
        checked: { ...checked, head, runReceipt: { ...receipt, head } } } });
      const withCandidate = (changes: Partial<typeof candidate>): Claim => {
        const { digest: _digest, ...record } = { ...candidate, ...changes };
        const digest = sha256Hex(JSON.stringify(record));
        return { ...withChecked({ ...checked, runReceipt: { ...receipt, candidateDigest: digest } }),
          issueCandidates: [...candidates.slice(0, -1), { ...record, digest }] };
      };
      const bindingFor = (dependencies: readonly number[]) => sha256Hex(JSON.stringify([issueNumber, proofRepo, issueRevision,
        plan.flowId, plan.version, plan.flowDigest, plan.batchDigest, base, round, spec.baseRevision, spec.instructions,
        spec.files, spec.createFiles, dependencies, spec.sourcePaths, spec.sourceFrom, spec.basePlanPath]));
      if (!legacy) {
        await t.test(`[AC-1] [Issue #457] 第 ${round} 轮凭据对应实际候选、检查和提交`, () => {
          assert.equal(proofRepo, repo);
          assert.equal(issueRevision, ready.approval?.issueRevision);
          assert.equal(plan.flowId, ready.approval?.flowId);
          assert.equal(plan.version, ready.approval?.version);
          assert.deepEqual(spec, ready.delivery);
          assert.equal(candidate.round, round);
          assert.equal(candidate.parentDigest, round === 2 ? candidates[0]?.digest : undefined);
          assert.equal(candidate.authorization, candidateAuthorization(ready, input.upstream));
          assert.equal(candidate.binding, bindingFor(spec.dependsOn));
          const result = { passingTests: checked.passingTests,
            ...(checked.validation === undefined ? {} : { validation: checked.validation }) };
          assert.deepEqual(receipt, { version: 1, candidateDigest: candidate.digest, tree: candidate.tree,
            executionRevision: base, head: prepared.head, resultDigest: sha256Hex(JSON.stringify(result)) });
          assert.equal(checked.head, prepared.head);
          assert.equal(prepared.executionRevision, base);
          assert.equal(git(prepared.workspace, "show", "-s", "--format=%P %T", prepared.head), `${base} ${candidate.tree}`);
        });
        const otherParent = git(prepared.workspace, "commit-tree", candidate.tree, "-m", "other parent");
        const multipleParents = git(prepared.workspace, "commit-tree", candidate.tree, "-p", base, "-p", otherParent, "-m", "merge");
        const wrongParent = git(prepared.workspace, "commit-tree", candidate.tree, "-p", otherParent, "-m", "wrong parent");
        const wrongTree = git(prepared.workspace, "commit-tree", git(repository, "rev-parse", `${base}^{tree}`), "-p", base, "-m", "wrong tree");
        const invalidReceipt = (changes: object) => withChecked({ ...checked, runReceipt: { ...receipt, ...changes } });
        const { tree: _tree, ...missingTree } = receipt;
        const invalid: [string, Claim][] = [
          ["认领变化", { ...ready, requestId: "other-request" }],
          ["批准范围变化", { ...ready, delivery: { ...spec, instructions: `${spec.instructions}\n范围变化` } }],
          ["上游版本错配", withCandidate({ authorization: candidateAuthorization(ready, [otherParent]) })],
          ["候选缺失", { ...ready, issueCandidates: candidates.slice(0, -1) }],
          ["候选重复", { ...ready, issueCandidates: [...candidates, candidate] }],
          ["候选绑定错配", withCandidate({ binding: "0".repeat(64) })],
          ["候选摘要错配", { ...ready, issueCandidates: [...candidates.slice(0, -1), { ...candidate, digest: "0".repeat(64) }] }],
          ["检查结果变化", withChecked({ ...checked, passingTests: [...checked.passingTests, "其他运行的测试"] })],
          ["检查摘要变化", invalidReceipt({ resultDigest: "0".repeat(64) })],
          ["执行基线错配", { ...ready, prepared: { ...prepared, executionRevision: otherParent } }],
          ["检查头错配", withChecked({ ...checked, head: otherParent })],
          ["待发布头错配", { ...ready, prepared: { ...prepared, head: otherParent } }],
          ["Git 父提交不唯一", withHead(multipleParents)],
          ["Git 父提交错配", withHead(wrongParent)],
          ["Git 树错配", withHead(wrongTree)],
          ["凭据缺少字段", withChecked({ ...checked, runReceipt: missingTree as typeof receipt })],
          ["凭据损坏", withChecked({ ...checked, runReceipt: null as unknown as typeof receipt })],
          ["凭据版本未知", invalidReceipt({ version: 2 })],
        ];
        if (scenario === "resume") invalid.push(
          ["续修父子关系错配", withCandidate({ parentDigest: "0".repeat(64) })],
          ["旧续修提交错配", withoutReceipt(withHead(wrongTree))],
        );
        for (const [name, seed] of invalid) {
          await t.test(`[AC-2] [Issue #457] ${name}时不记录发布目标或推送`, async () => {
            await replayPrepared(seed, "uncertain");
          });
        }
      }
      let seed = legacy ? withoutReceipt(ready) : ready;
      if (!legacy && round === 1) {
        await t.test("[AC-2] [Issue #457] 回读时上游合并提交变化，原凭据不能发布", async () => {
          const upstream = issueNumber - 1;
          const bound = { ...spec, dependsOn: [upstream] };
          // 先固定一份以 base 为上游的有效候选，核验开始后只变更上游记录。
          const seed = { ...withCandidate({ binding: bindingFor(bound.dependsOn),
            authorization: candidateAuthorization(ready, [base]) }), delivery: bound };
          const state = new Map<number, Claim>([[issueNumber, seed]]);
          const setMerge = (mergeCommit: string) => state.set(upstream, { ...ready, number: upstream,
            pull: { number: pullNumber - 1, state: "MERGED", url: ready.url, mergeCommit } });
          setMerge(base);
          const other = git(repository, "commit-tree", git(repository, "rev-parse", `${base}^{tree}`), "-p", base, "-m", "new upstream");
          let reread = false;
          const develop = createIssueDevelopment({
            claims: state, abortSignal: signal, permits: () => true, stillAssignee,
            connectionFor: () => ({ ...tracker, async read(number) {
              reread = true;
              setMerge(other);
              return tracker.read(number);
            } }),
            delivery: { specs: new Map(), pollMs: 60_000, executionMode: "local", reviewScopeCurrent: () => true,
              prepare: async () => assert.fail("不可重复开发") },
            save: row => state.set(row.number, row),
            saveStoppedAndRetry: (_, row) => state.set(row.number, row),
            recordDeferredCleanup: () => assert.fail(),
          });
          await develop(seed, bound, [base]);
          assert.ok(reread);
          assert.equal(state.get(issueNumber)?.phase, "uncertain");
          assert.equal(state.get(issueNumber)?.target, undefined);
          assert.deepEqual(state.get(issueNumber)?.prepared, seed.prepared);
          assert.equal(await readFile(pushLog, "utf8"), "");
          assert.equal(publishCalls, 0);
        });
        await t.test("[AC-2] [Issue #457] Git 核验时出现设备派发记录则不发布", async () => {
          await replayPrepared(ready, "uncertain", "worker");
        });
        await t.test("[AC-2] [Issue #457] 核验中刷新发现认领被撤销时停止发布", async () => {
          const stopped = await replayPrepared(ready, "uncertain", "assignee");
          assert.deepEqual(stopped.assignees, []);
        });
        await t.test("[AC-2] [Issue #457] 核验中仅工单正文变化也停止发布", async () => {
          await replayPrepared(ready, "uncertain", "body");
        });
        await t.test("[AC-2] [Issue #457] 只读核验时关停保留待发布提交", async () => {
          seed = await replayPrepared(ready, "readyToPublish");
          assert.deepEqual(seed.prepared, prepared);
        });
      }
      const publish = async () => {
        const result = await replayPrepared(seed, "submitted");
        assert.deepEqual(result.target, { branch: prepared.branch, base: prepared.base, head: prepared.head });
        assert.deepEqual(result.checked, seed.prepared?.checked);
        assert.equal(Object.hasOwn(result.checked ?? {}, "runReceipt"), !legacy);
        assert.equal(await readFile(pushLog, "utf8"), "push\n");
        assert.equal(publishCalls, 1);
        assert.equal(git(repository, "rev-parse", headRef), prepared.head);
        assert.equal(git(repository, "show", "-s", "--format=%P %T", published), `${base} ${candidate.tree}`);
        assert.ok(claims.save(String(issueNumber), result));
      };
      if (legacy) await t.test(`[AC-2] [Issue #457] 第 ${round} 轮旧记录无凭据时核对后仅发布一次`, publish);
      else await t.test(`[AC-2] [Issue #457] 第 ${round} 轮重启后仅发布一次原受检提交`, publish);
    }
    const success = scenario === "publish" || scenario === "switch" || scenario === "resume";
    const phase = success ? "submitted" : "uncertain";
    if (scenario === "publish") await verifyReadyPublication();
    if (scenario === "resume") {
      while (claims.load()[0]?.phase !== "waiting" || claims.load()[0]?.retryCount !== 1) await delay(20, undefined, { signal });
      await github.close();
      const pending = claims.load()[0];
      assert.ok(pending?.issueCandidates?.[0] && pending.failure?.isolation && pending.approval && pending.delivery);
      if (!legacy) await t.test("[AC-1] [Issue #457] 首轮隔离检查失败时保存候选且无运行凭据", () => {
        assert.equal(pending.failure?.stage, "tests");
        assert.equal(pending.failure?.reason, "check-failed");
        assert.equal(pending.failure?.isolation?.step, "quality");
        assert.equal(pending.failure?.isolation?.outcome, "exit");
        assert.equal(pending.issueCandidates?.length, 1);
        assert.equal(pending.failure?.issueCandidateDigest, pending.issueCandidates?.[0]?.digest);
        assert.equal(pending.prepared, undefined);
        assert.equal(pending.checked, undefined);
        assert.equal(pending.target, undefined);
      });
      const replay = async (seed: Claim, expected: Claim["phase"], mode: "local" | "device" = "local", offered = false) => {
        const db = join(root, "replay.sqlite");
        const before = openActivityStore(db);
        try { assert.ok(before.checkpoint<Claim>("claims").save(String(issueNumber), seed)); }
        finally { before.close(); }
        const after = openActivityStore(db);
        const original = claims;
        claims = after.checkpoint<Claim>("claims");
        const restored = openDispatch(mode, 1, offered);
        try {
          await restored.refresh();
          await delay(20, undefined, { signal });
          await restored.close();
          assert.equal(claims.load()[0]?.phase, expected);
          assert.equal(publishCalls, 0);
        } finally {
          claims = original;
          after.close();
        }
      };
      await t.test("[AC-2] [Issue #447] 已认领的第二轮重启后不再调用模型", async () => {
        await replay({ ...pending, phase: "developing" }, "uncertain");
        assert.equal(draftCalls, 1);
      });
      await t.test("[AC-3] [Issue #447] 缺失、重复、换版和非明确检查失败都暂停", async () => {
        const [parent] = pending.issueCandidates ?? [];
        assert.ok(parent && pending.failure?.isolation && pending.approval);
        assert.equal(parent.authorization, candidateAuthorization(pending, []));
        for (const changes of [{ issueCandidates: [] }, { issueCandidates: [parent, parent] }, { account: "other" },
          { approval: { ...pending.approval, version: pending.approval.version + 1 } },
          { issueCandidates: [{ ...parent, authorization: candidateAuthorization(pending, ["c".repeat(40)]) }] },
          { failure: { ...pending.failure, issueCandidateDigest: "a".repeat(64) } },
          { failure: { ...pending.failure, isolation: { ...pending.failure.isolation, exitCode: 125 } } }]) {
          await replay({ ...pending, ...changes }, "uncertain");
        }
        assert.equal(workspaces.length, 1);
      });
      await t.test("[AC-4] [Issue #447] 设备模式保留本机队列，有过设备派发不得转回本机", async () => {
        await replay(pending, "waiting", "device");
        await replay(pending, "uncertain", "local", true);
        assert.equal(workspaces.length, 1);
      });
      const first = workspaces[0];
      assert.ok(first);
      await rm(first, { recursive: true });
      dispatch = openDispatch("local", 1);
      await dispatch.refresh();
      while (!["readyToPublish", "uncertain", "deliveryFailed"].includes(claims.load()[0]?.phase ?? "")) {
        await delay(20, undefined, { signal });
      }
      await dispatch.close();
      assert.equal(claims.load()[0]?.phase, "readyToPublish");
      assert.equal(publishCalls, 0);
      holdPublish = false;
      await t.test("[AC-3] [Issue #447] 已受检记录摘要或提交树错配时不发布", async () => {
        const ready = claims.load()[0];
        const [parent, child] = ready?.issueCandidates ?? [];
        assert.ok(ready && parent && child);
        await replay({ ...ready, issueCandidates: [parent, { ...child, digest: "0".repeat(64) }] }, "uncertain");
        await replay({ ...ready, localCandidateRecovery: { revision: base, sha256: parent.sha256 } }, "uncertain");
        const { digest: _digest, ...record } = child;
        const wrong = { ...record, tree: parent.tree };
        await replay({ ...ready, issueCandidates: [parent, { ...wrong, digest: sha256Hex(JSON.stringify(wrong)) }] }, "uncertain");
      });
      await verifyReadyPublication();
    }
    try {
      while (!claims.load().some(value => value.phase === phase && (scenario !== "retry" || value.retryCount === 1 && workspaces.length === 2))) {
        if (scenario === "resume" && claims.load().some(value => value.phase === "deliveryFailed" || value.phase === "uncertain")) break;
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
    assert.equal(draftCalls, scenario === "resume" ? 2 : 1);
    if (scenario === "resume") await t.test("[AC-1] [Issue #447] 只修正一个值，保留普通修改和另一份新文件，发布受检树", () => {
      const second = prompts[1];
      assert.ok(second);
      assert.doesNotMatch(second.prompt, /before 必须是空字符串/);
      assert.match(second.context, /wrong-value/);
      assert.match(second.context, /fixture = 2/);
      assert.match(second.context, /Sample manifest/);
      if (!realIsolation) assert.match(second.context, /TS2322/);
      else assert.equal(claim.failure?.isolation?.exitCode, 1);
      assert.equal(claim.phase, "submitted");
      assert.equal(claim.retryCount, 1);
      assert.equal(publishCalls, 1);
      assert.equal(workspaces.length, 2);
      assert.equal(git(repository, "show", `${published}:${edit}`), "export const fixture = 2;");
      const [parent, child] = claim.issueCandidates ?? [];
      assert.ok(parent && child);
      assert.equal(child.round, 2);
      assert.equal(child.parentDigest, parent.digest);
      assert.notEqual(child.tree, parent.tree);
      assert.equal(child.tree, git(repository, "rev-parse", `${published}^{tree}`));
      assert.equal(git(repository, "rev-parse", `${published}^`), base);
    });
    if (scenario === "resume") await t.test("[AC-2] [Issue #447] 重新打开队列和受检提交后不重复认领、开发和发布", () => {
      assert.deepEqual([assigned, workspaces.length, draftCalls, publishCalls], [1, 2, 2, 1]);
      assert.equal(claim.checked?.head, published);
    });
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

const q = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";

// 在 Git 回读时同步插入刷新或关停，避免依赖本机执行速度。
async function duringCommitRead(bin: string, signal: AbortSignal,
  dispatch: ReturnType<typeof createIssueDispatch>, interrupt: () => Promise<void>) {
  const entered = join(bin, "git.entered");
  const pause = join(bin, "git.pause");
  await rm(entered, { force: true });
  await writeFile(pause, "");
  try {
    await dispatch.refresh();
    while (!await readFile(entered).then(() => true, () => false)) {
      await delay(10, undefined, { signal });
    }
    await interrupt();
  } finally {
    await rm(pause, { force: true });
  }
}

function dockerFixture(treeFile: string, scenario: string, path: string) {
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
  resume)
    if grep -q wrong-value "$workspace"/${q(path)}; then
      echo "src/main.mts(1,1): error TS2322: fixture"
      exit 1
    fi ;;
  tamper)
    printf '%s\\n' tampered >> "$workspace"/${q(path)}
    git -C "$workspace" add -- ${q(path)} ;;
esac
`;
}
