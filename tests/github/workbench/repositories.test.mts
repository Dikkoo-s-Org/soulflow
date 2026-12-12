import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { defaultAuditThresholds, openActivityStore } from "../../../src/audit/store.mts";
import { issueRevision, type DeliveryTracker, type IssueDetail, type IssueTracker } from "../../../src/connections/issue-tracker.mts";
import type { Claim } from "../../../src/delivery/issue/state.mts";
import type { CodexOutcome } from "../../../src/execution/codex/attempt.mts";
import { currentDevelopmentPlan, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { qualityPacket, reviewQuality } from "../../../src/planning/tickets/quality.mts";
import type { IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { readRepositorySettings } from "../../../src/workbench/issue/repositories.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../../fixtures/planning-quality.mts";

const first = "example/first";
const second = "example/second";
const key = "a".repeat(32);
const reviewer = "b".repeat(32);
const implementer = `Basic ${Buffer.from(`implementer:${key}`).toString("base64")}`;
const reviewAuth = `Basic ${Buffer.from(`reviewer:${reviewer}`).toString("base64")}`;

async function repository(root: string, repo: string) {
  const workspace = join(root, repo.replace("/", "-"));
  await mkdir(join(workspace, "docs"), { recursive: true });
  await writeFile(join(workspace, "docs", "plan.md"), "# 计划\n");
  execFileSync("git", ["-C", workspace, "init", "-q"]);
  execFileSync("git", ["-C", workspace, "remote", "add", "origin", `https://github.com/${repo}.git`]);
  return realpath(workspace);
}

test("多仓工作台拒绝解析后看似合法的仓内路径别名", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-repo-plan-alias-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = await repository(root, first);
  await symlink("plan.md", join(workspace, "docs", "alias.md"));
  await symlink("docs", join(workspace, "linked-docs"));
  for (const planPath of [join(workspace, "docs", "plan.md"), "docs/../docs/plan.md", "docs/alias.md", "linked-docs/plan.md"]) {
    assert.throws(() => createWorkbenchServer(0, [workspace], join(root, "audit.sqlite"), {
      repositories: { [first]: { workspace, planPath, members: { personal: "fixture" } } },
    }), /仓内计划路径不匹配/, planPath);
  }
});

test("AC-1 AC-2 AC-3 工作台按仓库授权认领，同号工单进入各自的核验且可分别回读", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-multi-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [workspaceA, workspaceB] = await Promise.all([repository(root, first), repository(root, second)]);
  await mkdir(join(workspaceB, "document"));
  await writeFile(join(workspaceB, "document", "plan.md"), "# 第二仓计划\n");
  const rows = new Map<string, IssueDetail>();
  const assignments: string[] = [];
  const opened: string[] = [];
  let peak = 0;
  let active = 0;
  const planningStarted: string[] = [];
  let planningActive = 0;
  let planningPeak = 0;
  let failRepo: string | undefined;
  const tracker = (workspace: string, repo: string, login?: string): IssueTracker => {
    assert.equal(workspace, repo === first ? workspaceA : workspaceB);
    const account = login ?? "fixture";
    const row = rows.get(repo) ?? { number: 1, title: repo, body: "独立工单", assignees: [], pulls: [], state: "OPEN",
      url: `https://github.com/${repo}/issues/1` };
    rows.set(repo, row);
    return {
      repo,
      async account() { return account; },
      async candidates() {
        if (failRepo === repo) throw Error("模拟单个仓库读取失败");
        return row.assignees.length ? [] : [structuredClone(row)];
      },
      async read() { return structuredClone(row); },
      async assign(number, assignee) {
        assert.equal(number, 1);
        row.assignees = [assignee];
        assignments.push(`${repo}:${assignee}`);
      },
    };
  };
  const repositories = {
    [first]: { workspace: workspaceA, planPath: "docs/plan.md", members: { implementer: "alpha", reviewer: "reviewer" } },
    [second]: { workspace: workspaceB, planPath: "document/plan.md", members: { implementer: "beta" } },
  };
  const auditPath = join(root, "audit.sqlite");
  const old = openActivityStore(auditPath, Date.now, defaultAuditThresholds);
  try {
    assert.ok(old.checkpoint(`github-proposals:${first}`).save("proposal", { id: "proposal" }));
  } finally { old.close(); }
  let server: ReturnType<typeof createWorkbenchServer> | undefined;
  async function close() {
    if (!server) return;
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  t.after(close);
  async function start(defaultRepo: string) {
    server = createWorkbenchServer(0, [workspaceA, options => {
      planningStarted.push(options.workspace);
      planningPeak = Math.max(planningPeak, ++planningActive);
      let finish: (outcome: CodexOutcome) => void = () => {};
      const finished = new Promise<CodexOutcome>(resolve => { finish = resolve; });
      const timer = setTimeout(() => finish("failed"), 25);
      void finished.then(() => { planningActive--; });
      return { finished, close() { clearTimeout(timer); finish("interrupted"); },
        answerQuestions: () => false, output: () => undefined };
    }], auditPath, {
      members: { implementer: key, reviewer }, repositories, project: { githubRepo: defaultRepo }, repositoryTracker: tracker,
      dispatchConcurrency: 1,
      async verifyIssue(issue, connected) {
        opened.push(issue.title);
        connected(issue.title);
        active++;
        peak = Math.max(peak, active);
        await delay(25);
        active--;
        return issue.title;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
  }
  await assert.rejects(start(second), /旧工作台的 GitHub 工单与本次首次绑定的仓库不一致/);
  const history = openActivityStore(auditPath, Date.now, defaultAuditThresholds);
  try {
    const historical: Claim = { number: 9, title: "原工作台工单", url: `https://github.com/${first}/issues/9`,
      state: "CLOSED", assignees: ["alpha"], pulls: [], syncedAt: 0, requestId: randomUUID(),
      claimedBy: "implementer", account: "alpha", phase: "done", report: "原有回执" };
    assert.ok(history.checkpoint<Claim>(`github-issues:${first}`).save("9", historical));
  } finally { history.close(); }
  let origin = await start(first);
  const get = (route: string, authorization = implementer) => fetch(origin + route, { headers: { authorization } });
  const post = (action: string, repo?: string, body: object = {}, authorization = implementer) => {
    const selection = repo ? `?repo=${encodeURIComponent(repo)}` : "";
    return fetch(`${origin}/api/github/issues/${action}${selection}`, { method: "POST",
      headers: { authorization, origin, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  };
  assert.equal((await get(`/api/github/issues?repo=${second}`, reviewAuth)).status, 403);
  assert.equal((await post("claim", "example/unknown", { requestId: randomUUID() })).status, 403);
  assert.equal((await post("claim", second, { requestId: randomUUID(), repo: first })).status, 403);
  assert.deepEqual(assignments, []);
  const listed = await (await get("/api/github/repositories")).json() as { repositories: { repo: string }[] };
  assert.deepEqual(listed.repositories.map(row => row.repo), [first, second]);
  const requestId = randomUUID();
  const [claimA, claimB] = await Promise.all([
    post("claim", undefined, { requestId, repo: first }),
    post("claim", second, { requestId, repo: second }),
  ]);
  assert.equal(claimA.status, 200);
  assert.equal(claimB.status, 200);
  assert.deepEqual(assignments.sort(), [`${first}:alpha`, `${second}:beta`]);
  for (let attempt = 0; attempt < 50 && (opened.length < 2 || active); attempt++) await delay(10);
  assert.deepEqual(opened.sort(), [first, second]);
  assert.equal(peak, 1);
  const openWorkflow = (repo: string) => fetch(`${origin}/api/workflows?repo=${repo}`, { method: "POST",
    headers: { authorization: implementer, origin, "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "检查本仓库计划" }) });
  const planned = await Promise.all([openWorkflow(first), openWorkflow(second)]);
  assert.deepEqual(planned.map(response => response.status), [200, 200]);
  for (let attempt = 0; attempt < 50 && (planningStarted.length < 2 || planningActive); attempt++) await delay(10);
  assert.deepEqual(planningStarted.sort(), [workspaceA, workspaceB].sort());
  assert.equal(planningPeak, 1);
  const read = async (repo: string) => await (await get(`/api/github/issues?repo=${repo}`)).json() as
    { repo: string; items: { number: number; report: string }[] };
  assert.equal((await read(first)).items.find(row => row.number === 1)?.report, first);
  assert.equal((await read(second)).items.find(row => row.number === 1)?.report, second);
  assert.equal((await read(first)).items.find(row => row.number === 9)?.report, "原有回执");
  failRepo = first;
  assert.equal((await post("refresh", first)).status, 503);
  assert.equal((await post("refresh", second)).status, 200);
  failRepo = undefined;
  await close();
  origin = await start(second);
  const fallback = await (await get("/api/github/issues")).json() as { repo: string };
  assert.equal(fallback.repo, second);
  assert.equal((await post("claim", undefined, { requestId })).status, 422);
  assert.equal((await post("claim", undefined, { requestId, repo: first })).status, 403);
  assert.equal((await post("claim", first, { requestId, repo: first })).status, 200);
  assert.deepEqual(assignments, [`${first}:alpha`, `${second}:beta`]);
  assert.equal((await read(first)).items.find(row => row.number === 1)?.report, first);
  assert.equal((await read(second)).items.find(row => row.number === 1)?.report, second);
});

test("AC-2 多仓配置拒绝大小写别名和错配的工作区", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-multi-repo-mismatch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = await repository(root, first);
  const settings = { workspace, members: { personal: "fixture" } };
  for (const repeated of [first, first.toUpperCase()]) {
    assert.throws(() => readRepositorySettings(JSON.stringify([
      { repo: first, ...settings }, { repo: repeated, ...settings },
    ])), /仓库名不得重复/);
  }
  assert.throws(() => createWorkbenchServer(0, [workspace], join(root, "audit.sqlite"), {
    repositories: { [second]: settings },
  }), /工作区、origin 或仓内计划路径不匹配/);
  execFileSync("git", ["-C", workspace, "remote", "set-url", "--push", "origin", `https://github.com/${second}.git`]);
  assert.throws(() => createWorkbenchServer(0, [workspace], join(root, "audit.sqlite"), {
    repositories: { [first]: settings },
  }), /工作区、origin 或仓内计划路径不匹配/);
});

test("AC-1 真实代码队列从两仓恢复各自批准的同号工单并检出固定源码", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-multi-repo-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const auditPath = join(root, "audit.sqlite");
  const workspaces = new Map<string, string>();
  const trackers = new Map<string, DeliveryTracker>();
  const observed = new Map<string, string>();
  for (const repo of [first, second]) {
    const workspace = await repository(root, repo);
    workspaces.set(repo, workspace);
    await mkdir(join(workspace, "src"));
    const source = "src/fixture.mts";
    await writeFile(join(workspace, source), `export const repository = "${repo}";\n`);
    const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "user.name=fixture",
      "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
    git("add", ".");
    git("commit", "-qm", "固定仓库用例");
    const base = git("rev-parse", "HEAD");
    const issue = { number: 1, title: "继续已批准工单", body: "在固定仓库操作", state: "OPEN", assignees: ["fixture"],
      url: `https://github.com/${repo}/issues/1`, pulls: [] };
    const flow = await readyQualityFlow(`实施 ${repo} 的已批准工单`);
    const plan = currentDevelopmentPlan(flow);
    assert.ok(plan);
    const id = randomUUID();
    const revision = issueRevision(issue);
    const selection = { number: 1, revision, reason: "已批准", title: issue.title, issueText: issue.body,
      instructions: "固定源码核对", files: [source], dependsOn: [], criteria: ["AC-1"], validation };
    const batch = { id, base, items: [selection] };
    const ticket = { id: String(selection.number), title: selection.title, instructions: selection.instructions,
      criteria: selection.criteria, dependsOn: [], paths: selection.files, validation,
      issue: { revision, text: selection.issueText } };
    const quality = await reviewQuality(qualityPacket(flow, base, id, [ticket]), batch, passingQualityReview, AbortSignal.timeout(1000));
    const approved = { flowId: flow.id, planId: plan.id, version: plan.version, quality, issueRevision: revision };
    const audit = openActivityStore(`${auditPath}.github-${encodeURIComponent(repo)}.sqlite`, Date.now, defaultAuditThresholds);
    try {
      assert.ok(audit.checkpoint<StoredFlow>("flows").save(flow.id, { flow }));
      assert.ok(audit.checkpoint<IssueProposal>(`github-proposals:${repo}`).save(id, {
        ...batch, ...approved, actor: "implementer", status: "submitted", createdAt: 1, approvedAt: 2,
      }));
      assert.ok(audit.checkpoint<Claim>(`github-issues:${repo}`).save("1", {
        ...issue, account: "fixture", claimedBy: "implementer", requestId: id, phase: "waiting", syncedAt: 0, approval: approved,
        delivery: { baseRevision: base, files: [source], dependsOn: [], instructions: selection.instructions },
      }));
    } finally { audit.close(); }
    trackers.set(repo, { repo, async account() { return "fixture"; }, async read() { return issue; },
      async candidates() { return []; }, async assign() { assert.fail("已认领工单无需重领"); },
      delivery: {
        async checkout(target) {
          execFileSync("git", ["clone", "-q", "--", workspace, target]);
          const revision = execFileSync("git", ["-C", target, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
          assert.equal(revision, base);
          observed.set(repo, await readFile(join(target, source), "utf8"));
          throw Error("已确认固定源码，本测试在模型运行前结束");
        },
        async find() { return undefined; },
        async publish() { return assert.fail("本测试只验证已批准的代码派发"); },
      },
    });
  }
  const initial = workspaces.get(first);
  assert.ok(initial);
  const server = createWorkbenchServer(0, [initial], auditPath, {
    members: { implementer: key, reviewer },
    repositories: Object.fromEntries([...workspaces].map(([repo, workspace]) =>
      [repo, { workspace, planPath: "docs/plan.md", members: { implementer: "fixture" } }])),
    repositoryTracker(workspace, repo) {
      assert.equal(workspace, workspaces.get(repo));
      const tracker = trackers.get(repo);
      assert.ok(tracker);
      return tracker;
    },
    issueDelivery: { specs: new Map(), image: "unused", timeoutMs: 1000, pollMs: 20, conversation: true },
  });
  t.after(async () => {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const deadline = Date.now() + 3000;
  while (observed.size < 2 && Date.now() < deadline) await delay(10);
  assert.equal(observed.get(first), `export const repository = "${first}";\n`);
  assert.equal(observed.get(second), `export const repository = "${second}";\n`);
});
