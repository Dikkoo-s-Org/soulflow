import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import postgres from "postgres";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import type { WorkbenchOptions } from "../../src/workbench/server-options.mts";
import { openKnowledge, planningPathQuery } from "../../src/knowledge/store.mts";
import { projectExperienceDraft } from "../../src/planning/delivery-review.mts";
import { code, packet, requirements, runReviews } from "../delivery/review/fixtures.mts";

const database = process.env.SOULFLOW_TEST_KNOWLEDGE_DATABASE;
const integration = { skip: !database && "需提供已初始化的隔离 PostgreSQL 项目经验库" };

test("[AC-1] [Issue #497] HTTP 独立授权、并发撤销和重启只读取确切版本的许可", integration, async t => {
  assert.ok(database);
  const repo = `fixture/${randomUUID()}`;
  const options = { knowledgeDatabase: database, project: { githubRepo: repo } };
  const id = randomUUID();
  const path = "AGENTS.md";
  const source = "Use the checked-in verifications.\n";
  const app = await start(options);
  const git = (...args: string[]) => execFileSync("git", ["-C", app.workspace, ...args], { encoding: "utf8" });
  try {
    writeFileSync(join(app.workspace, path), source);
    git("add", path);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    const revision = git("rev-parse", "HEAD").trim();
    const realFetch = globalThis.fetch;
    let publicRepository = true;
    t.mock.method(globalThis, "fetch", (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === `https://api.github.com/repos/${repo}`) return Promise.resolve(Response.json({
        id: 497, full_name: repo, default_branch: "main", private: !publicRepository, visibility: publicRepository ? "public" : "private",
      }));
      if (href === `https://api.github.com/repos/${repo}/git/ref/heads/main`) {
        assert.equal(init?.credentials, "omit");
        return Promise.resolve(Response.json({ object: { type: "commit", sha: revision } }));
      }
      return realFetch(url, init);
    });
    const content = { title: "引用", category: "调研", body: "核对固定版本的入口。" };
    const config = await (await app.read()).json();
    assert.equal((await app.post({ action: "create", id, version: 0, reason: "试用", content })).status, 200);
    assert.equal((await app.post({ action: "approve", id, version: 1 })).status, 200);
    const read = async (workbench = app) => (await workbench.read(`/${id}`)).json();
    assert.deepEqual((await read()).permissions, []);
    const grant = { action: "authorize", id, version: 2, confirmed: true, revision, path };
    if (!config.researchPathAvailable) {
      assert.equal((await app.post(grant)).status, 409);
      assert.equal((await read()).history[0].status, "approved");
      t.diagnostic("已验证缺许可表时的原审核和历史。预建表环境用于后续授权断言。");
      return;
    }
    assert.equal((await app.post(grant, "https://example.invalid")).status, 403);
    assert.equal((await app.post({ ...grant, confirmed: false })).status, 422);
    publicRepository = false;
    assert.equal((await app.post(grant)).status, 409);
    publicRepository = true;
    const granted = await Promise.all([app.post(grant), app.post(grant)]);
    assert.deepEqual(granted.map(response => response.status).sort(), [200, 409]);
    assert.deepEqual((await read()).permissions, [{ id, version: 3, revision, path, repositoryId: "497" }]);
    const readStore = openKnowledge(database, repo, () => []);
    const probe = postgres(database, { max: 1 });
    try {
      assert.equal((await readStore.currentResearchPaths(revision))[0]?.version, 3);
      const observe = async () => {
        const versions: number[][] = [];
        await readStore.sendCurrent(revision, async current => {
          // 用独立连接在模拟的仓库核对期间探测撤销所需的锁，不靠延时猜测并发顺序。
          const [row] = await probe`SELECT pg_try_advisory_xact_lock(hashtextextended(${repo}, 0)) AS acquired`;
          assert.equal(row?.acquired, false);
          versions.push(current().map(row => row.version));
        });
        return versions;
      };
      assert.deepEqual(await observe(), [[3]]);
      const revoke = { action: "revoke", id, version: 3 };
      const revoked = await Promise.all([app.post(revoke), app.post(revoke)]);
      assert.deepEqual(revoked.map(response => response.status).sort(), [200, 409]);
      assert.deepEqual(await observe(), [[]]);
      assert.deepEqual(await readStore.currentResearchPaths(revision), []);
      assert.equal((await read()).history[0].status, "approved");
      assert.equal((await app.post({ ...grant, version: 4 })).status, 200);
      assert.equal((await app.post({ action: "revise", id, version: 5, reason: "更正", content })).status, 200);
      assert.deepEqual(await readStore.currentResearchPaths(revision), []);
      assert.equal((await app.post({ action: "approve", id, version: 6 })).status, 200);
      assert.equal((await app.post({ ...grant, version: 7 })).status, 200);
      assert.equal((await app.post({ action: "withdraw", id, version: 8 })).status, 200);
      assert.deepEqual(await readStore.currentResearchPaths(revision), []);
    } finally {
      await Promise.all([readStore.close(), probe.end()]);
    }
  } finally { await app.close(); }
  const restarted = await start(options);
  try {
    const { history, permissions } = await (await restarted.read(`/${id}`)).json();
    assert.equal(history[0].status, "withdrawn");
    assert.deepEqual(permissions.map((item: { version: number }) => item.version), [8, 5, 3]);
  } finally { await restarted.close(); }
});

test("[AC-1] [Issue #533] HTTP 独立追加规划许可，连续调研版本可沿用，冲突与断链失效", integration, async t => {
  assert.ok(database);
  const repo = `fixture/${randomUUID()}`;
  const options = { knowledgeDatabase: database, project: { githubRepo: repo } };
  const sql = postgres(database, { max: 1 });
  const app = await start(options);
  const id = randomUUID();
  const path = "AGENTS.md";
  const source = "Use the checked-in verifications.\n";
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", app.workspace, ...args], { encoding: "utf8" }).trim();
    writeFileSync(join(app.workspace, path), source);
    git("add", path);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
    const revision = git("rev-parse", "HEAD");
    const realFetch = globalThis.fetch;
    const identity = 533;
    t.mock.method(globalThis, "fetch", (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === `https://api.github.com/repos/${repo}`) return Promise.resolve(Response.json({
        id: identity, full_name: repo, default_branch: "main", private: false, visibility: "public",
      }));
      if (href === `https://api.github.com/repos/${repo}/git/ref/heads/main`) {
        assert.equal(init?.credentials, "omit");
        return Promise.resolve(Response.json({ object: { type: "commit", sha: revision } }));
      }
      return realFetch(url, init);
    });
    const config = async () => (await app.read()).json();
    const read = async (workbench = app) => (await workbench.read(`/${id}`)).json();
    const initial = await config();
    const content = { title: "依据", category: "规划", body: "核对固定版本的入口。" };
    const grant = { action: "authorize-planning", id, version: 2, generation: 0, confirmed: true, revision, path };
    assert.equal((await app.post({ action: "create", id, version: 0, reason: "试用", content })).status, 200);
    assert.equal((await app.post({ action: "approve", id, version: 1 })).status, 200);
    if (!initial.planningAvailable) {
      assert.equal((await app.post(grant)).status, 409);
      assert.deepEqual((await read()).planning.history, []);
      t.diagnostic("旧库拒绝规划许可。应用 research.sql 和 planning.sql 后复跑许可及撤销断言。");
      return;
    }
    assert.equal(initial.researchPathAvailable, true);
    assert.equal((await app.post(grant, "https://example.invalid")).status, 403);
    assert.equal((await app.post({ ...grant, confirmed: false })).status, 422);
    assert.equal((await app.post({ ...grant, path: "missing.mts" })).status, 422);
    assert.equal((await app.post({ ...grant, path: "src/missing.mts" })).status, 409);
    const research = { action: "authorize", id, version: 2, confirmed: true, revision, path };
    assert.equal((await app.post(research)).status, 200);
    assert.equal((await read()).planning.active, undefined);
    const race = await Promise.all([app.post({ ...grant, version: 3 }), app.post({ ...grant, version: 3 })]);
    assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
    assert.equal((await read()).history[0].version, 3);
    assert.equal((await read()).planning.active.generation, 1);
    assert.equal((await app.post({ action: "revoke", id, version: 3 })).status, 200);
    assert.equal((await read()).planning.active.version, 3);
    assert.equal((await app.post({ ...research, version: 4 })).status, 200);
    assert.equal((await read()).planning.active.generation, 1);
    const plan = await sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${planningPathQuery(sql, repo, true, revision, id)}`;
    t.diagnostic(JSON.stringify(plan));
    const store = openKnowledge(database, repo, () => []);
    const probe = postgres(database, { max: 1 });
    try {
      const scope = { flowId: randomUUID(), attemptId: randomUUID(), artifactId: randomUUID(), artifactVersion: 2, phase: "开发文档" };
      await store.recordPlanningUsage(scope, [{ state: "matched", path, revision }]);
      await store.sendPlanning(revision, scope, async current => {
        const [lock] = await probe`SELECT pg_try_advisory_xact_lock(hashtextextended(${repo}, 0)) AS acquired`;
        assert.equal(lock?.acquired, false);
        assert.equal(current()[0]?.generation, 1);
        return [{ state: "sent", path, revision }];
      });
      const revoke = { action: "revoke-planning", id, version: 5, generation: 1 };
      const revoked = await Promise.all([app.post(revoke), app.post(revoke)]);
      assert.deepEqual(revoked.map(response => response.status).sort(), [200, 409]);
      await store.sendPlanning(revision, scope, async current => {
        assert.deepEqual(current(), []);
        return [{ state: "skipped", reason: "permission-changed", revision, path }];
      });
      const { events } = await (await app.read(`/planning-usage/${scope.flowId}`)).json();
      assert.deepEqual(events.map((event: { state: string }) => event.state), ["skipped", "sent", "matched"]);
      assert.ok(events.every((event: { attemptId: string; artifactVersion: number }) => event.attemptId === scope.attemptId && event.artifactVersion === 2));
      assert.equal((await store.currentResearchPaths(revision))[0]?.version, 5);
    } finally {
      await Promise.all([store.close(), probe.end()]);
    }
    assert.equal((await app.post({ ...grant, version: 5, generation: 2 })).status, 200);
    assert.equal((await app.post({ action: "revoke", id, version: 5 })).status, 200);
    assert.equal((await app.post({ ...research, version: 6 })).status, 200);
    assert.equal((await read()).planning.active.generation, 3);
    // 仅在本测试的新条目上模拟缺失版本，不删除历史。
    await sql`INSERT INTO public.souflow_experience (repo, id, version, title, category, body, source, status, author, reason)
      SELECT repo, id, 9, title, category, body, source, status, author, reason FROM public.souflow_experience
      WHERE repo = ${repo} AND id = ${id} AND version = 7`;
    assert.equal((await read()).planning.active, undefined);
    // 以断档后的当前版本重新授权，独立确认重审本身使许可失效。
    assert.equal((await app.post({ ...grant, version: 9, generation: 3 })).status, 200);
    assert.equal((await read()).planning.active.generation, 4);
    assert.equal((await app.post({ action: "revise", id, version: 9, content, reason: "复核" })).status, 200);
    assert.equal((await app.post({ action: "approve", id, version: 10 })).status, 200);
    assert.equal((await read()).planning.active, undefined);
    assert.equal((await app.post({ ...grant, version: 11, generation: 4 })).status, 200);
    const restarted = await start(options);
    try {
      assert.equal((await read(restarted)).planning.active.generation, 5);
      assert.deepEqual((await read(restarted)).planning.history.map((row: { generation: number }) => row.generation), [5, 4, 3, 2, 1]);
      assert.equal((await restarted.post({ action: "withdraw", id, version: 11 })).status, 200);
      assert.equal((await read(restarted)).planning.active, undefined);
    } finally { await restarted.close(); }
  } finally {
    await Promise.all([app.close(), sql.end()]);
  }
});

async function start(options: WorkbenchOptions, origin = options.project?.githubRepo) {
  const workspace = mkdtempSync(join(tmpdir(), "knowledge-"));
  execFileSync("git", ["init", "-q", workspace]);
  if (origin) execFileSync("git", ["-C", workspace, "remote", "add", "origin", `https://github.com/${origin}.git`]);
  const server = createWorkbenchServer(undefined, [workspace], undefined, options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const read = (path = "") => fetch(`${url}/api/knowledge${path}`);
  const post = (command: object, origin = url) => fetch(`${url}/api/knowledge`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ repo: options.project?.githubRepo, ...command }),
  });
  const close = async () => {
    const closed = once(server, "workbenchClosed");
    server.close();
    await closed;
    rmSync(workspace, { recursive: true });
  };
  return { read, post, close, url, workspace };
}

test("[AC-1] [AC-2] [Issue #582] 本地委托绑定仓库和版本，代审保留作者、依据和原文", integration, async () => {
  assert.ok(database);
  const repo = `fixture/${randomUUID()}`;
  const options = { knowledgeDatabase: database, project: { githubRepo: repo } };
  const app = await start(options);
  const git = (...args: string[]) => execFileSync("git", ["-C", app.workspace, ...args]);
  const delegate = (target: string) => git("config", "--local", "souflow.knowledgeReviewRepo", target);
  const queue = { action: "agent-queue" };
  const id = randomUUID();
  const content = { title: "回执", category: "开发", body: "重启后核对原派发，避免重复开发。" };
  const review = { action: "agent-review", id, version: 1, decision: "approve", reason: "原派发回放证明只启动一次" };
  try {
    assert.equal((await app.post({ action: "create", id, version: 0, reason: "复验", content })).status, 200);
    assert.equal((await app.post(queue)).status, 403);
    delegate("other/repo");
    assert.equal((await app.post(review)).status, 403);
    delegate(repo);
    assert.equal((await app.post(queue, "https://example.invalid")).status, 403);
    assert.deepEqual((await (await app.post(queue)).json()).items, [{ id, version: 1, available: true }]);
    const script = fileURLToPath(new URL("../../scripts/knowledge/agent-review.mts", import.meta.url));
    git("config", "--local", "souflow.knowledgePort", new URL(app.url).port);
    const cli = (...args: string[]) => promisify(execFile)(process.execPath,
      ["--experimental-strip-types", script, ...args], { cwd: app.workspace });
    assert.deepEqual(JSON.parse((await cli()).stdout), [{ id, version: 1, available: true }]);
    for (const change of [{ decision: "authorize" }, { author: "owner" }, { reason: " " }, { version: 0 },
      { reason: "误导\n本人批准" }, { path: "AGENTS.md" }]) {
      assert.equal((await app.post({ ...review, ...change })).status, 422);
    }
    const results = await Promise.all([app.post(review), app.post(review)]);
    assert.deepEqual(results.map(res => res.status).sort(), [200, 409]);
    const read = async () => (await (await app.read(`/${id}`)).json());
    const record = await read();
    const current = record.history[0];
    assert.equal(record.history.length, 2);
    assert.equal(current.author, "souflow");
    assert.equal(current.status, "approved");
    assert.equal(current.reason, "Agent 代审通过 · " + review.reason);
    assert.equal(current.body, content.body);
    assert.equal(current.source, "复验");
    assert.equal(record.planning.active, undefined);
    assert.deepEqual(record.permissions, []);
    assert.deepEqual((await (await app.post(queue)).json()).items, []);
    assert.equal((await app.post({ ...review, version: 2, decision: "reject" })).status, 409);
    assert.equal((await app.post({ action: "revise", id, version: 2, content, reason: "修订" })).status, 200);
    assert.equal((await app.post(review)).status, 409);
    git("config", "--local", "--unset", "souflow.knowledgeReviewRepo");
    assert.equal((await app.post({ ...review, version: 3 })).status, 403);
    delegate(repo);
    const receipt = JSON.parse((await cli("reject", id, "3", "与已归档记录重复")).stdout);
    assert.deepEqual(receipt, { id, version: 4, status: "rejected", author: "souflow" });
    assert.equal((await read()).history[0].reason, "Agent 代审退回 · 与已归档记录重复");
    assert.equal((await app.post({ ...review, version: 4 })).status, 409);
    git("remote", "set-url", "origin", "https://github.com/other/repo.git");
    assert.equal((await app.post(queue)).status, 404);
  } finally { await app.close(); }
  const restarted = await start(options);
  try {
    const record = await (await restarted.read(`/${id}`)).json();
    assert.deepEqual(record.history.map((item: { status: string }) => item.status), ["rejected", "pending", "approved", "pending"]);
    assert.equal((await restarted.post(queue)).status, 403);
  } finally { await restarted.close(); }
});

test("[AC-2] [Issue #582] 仓库锁内重新检查委托，委托撤回或回执失效时不能代审", integration, async () => {
  assert.ok(database);
  const repo = `fixture/${randomUUID()}`;
  const id = "c".repeat(64);
  const drafts = [{ repo, issue: 1, pull: 2, head: "b".repeat(40), packetId: id, summary: "回执", criteria: [] }];
  let authorized = true;
  const db = postgres(database);
  const locked: boolean[] = [];
  const store = openKnowledge(database, repo, () => drafts, undefined, async () => {
    // 用独立连接探测，确保最终委托检查发生在已持有仓库锁的事务内。
    const [row] = await db`SELECT pg_try_advisory_xact_lock(hashtextextended(${repo}, 0)) AS acquired`;
    locked.push(row?.acquired === false);
    return authorized;
  });
  try {
    await store.refresh();
    assert.equal((await store.history(id))[0]?.reason, "根据当前双审摘要整理，待核对");
    const command = { action: "agent-review", decision: "approve", id, version: 1, reason: "对照复核结果" } as const;
    assert.equal(await store.canReview(), true);
    authorized = false;
    assert.equal(await store.change(command), undefined);
    assert.deepEqual(locked, [false, true]);
    authorized = true;
    drafts.pop();
    assert.equal(await store.change(command), undefined);
    assert.equal(await store.change({ ...command, decision: "reject" }), undefined);
    assert.equal((await store.history(id)).length, 1);
  } finally { await store.close(); await db.end(); }
});

test("[AC-3] [Issue #576] 交付事实独立于经验表，换仓立即不可用", async () => {
  const app = await start({ knowledgeDatabase: `postgresql://fixture:${randomUUID()}@127.0.0.1:1/souflow_knowledge`,
    project: { githubRepo: "fixture/project" } });
  try {
    assert.deepEqual(await (await app.read("/deliveries")).json(), { repo: "fixture/project", items: [] });
    execFileSync("git", ["-C", app.workspace, "remote", "set-url", "origin", "https://github.com/fixture/other.git"]);
    assert.equal((await app.read("/deliveries")).status, 404);
  } finally { await app.close(); }
});

test("[AC-3] [Issue #490] 默认关闭，无绑定仓库及成员工作台不启用项目经验", async () => {
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  for (const options of [{ project: { githubRepo: "fixture/project" } }, { knowledgeDatabase: "unused" },
    { knowledgeDatabase: "unused", members, project: { githubRepo: "fixture/project" } }]) {
    const app = await start(options);
    try {
      assert.equal((await app.read()).status, "members" in options ? 401 : 404);
      assert.equal((await app.read("/deliveries")).status, "members" in options ? 401 : 404);
      if ("members" in options) {
        const headers = { authorization: `Basic ${Buffer.from(`reviewer:${members.reviewer}`).toString("base64")}` };
        assert.equal((await fetch(`${app.url}/api/knowledge`, { headers })).status, 404);
        assert.equal((await fetch(`${app.url}/api/knowledge/deliveries`, { headers })).status, 404);
      }
    } finally { await app.close(); }
  }
});

test("[AC-1] [Issue #490] 重复整理不覆盖退回或已批准的记录，当前来源失效就不再推荐", integration, async () => {
  assert.ok(database);
  const repo = `fixture/${randomUUID()}`;
  const snapshot = structuredClone(packet);
  snapshot.key.repo = repo;
  delete snapshot.key.verification;
  const draft = projectExperienceDraft(snapshot.key, await runReviews(code(), requirements(), snapshot));
  assert.ok(draft);
  const sources = [draft];
  const store = openKnowledge(database, repo, () => sources, async () => "17");
  try {
    await Promise.all([store.refresh(), store.refresh()]);
    assert.equal((await store.list(false)).length, 1);
    assert.equal((await store.list(true)).length, 0);
    const id = draft.packetId;
    assert.equal((await store.change({ action: "reject", version: 1, id }))?.status, "rejected");
    await store.refresh();
    assert.equal((await store.history(id)).length, 2);
    const content = { title: "复盘", category: "调度", body: "先核对执行位。" };
    await store.change({ action: "revise", version: 2, id, content, reason: "更正" });
    sources.pop();
    assert.equal(await store.change({ action: "approve", version: 3, id }), undefined);
    sources.push(draft);
    assert.equal((await store.change({ action: "approve", version: 3, id }))?.status, "approved");
    await store.refresh();
    assert.equal((await store.list(true))[0]?.version, 4);
    if (await store.planningAvailable()) {
      await store.change({ action: "authorize-planning", id, version: 4, generation: 0,
        reference: { path: "AGENTS.md", revision: "a".repeat(40) } });
      assert.equal((await store.planningPermissions(id)).active?.generation, 1);
    }
    sources.pop();
    assert.equal((await store.list(true)).length, 0);
    assert.equal((await store.planningPermissions(id)).active, undefined);
  } finally { await store.close(); }
});

test("[AC-2] [Issue #490] 真实 HTTP 并发仅接受一个版本，修订重审、重启、撤回和跨仓隔离", integration, async () => {
  assert.ok(database);
  const repo = `fixture/${randomUUID()}`;
  const options = { knowledgeDatabase: database, project: { githubRepo: repo } };
  const id = randomUUID();
  const create = { action: "create", id, version: 0, reason: "试用", content: { title: "结算", category: "测试", body: "仅一次" } };
  const app = await start(options);
  const approved = async (workbench: typeof app) => (await (await workbench.read("/approved")).json()).items;
  try {
    assert.equal((await app.post(create, "https://example.invalid")).status, 403);
    assert.equal((await app.post({ ...create, repo: "other/demo" })).status, 409);
    assert.equal((await app.post(create)).status, 200);
    assert.equal((await app.post(create)).status, 409);
    assert.deepEqual(await approved(app), []);
    const approve = { action: "approve", id, version: 1 };
    const race = await Promise.all([app.post(approve), app.post(approve)]);
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    assert.equal((await approved(app))[0].version, 2);
    const edit = { ...create, action: "revise", version: 2, content: { ...create.content, body: "核对外部单号" } };
    assert.equal((await app.post(edit)).status, 200);
    assert.deepEqual(await approved(app), []);
    assert.equal((await app.post(approve)).status, 409);
    assert.equal((await app.post({ ...approve, version: 3 })).status, 200);
  } finally { await app.close(); }
  const restarted = await start(options);
  try {
    assert.equal((await approved(restarted))[0].body, "核对外部单号");
    assert.equal((await restarted.post({ action: "withdraw", id, version: 4 })).status, 200);
    assert.deepEqual(await approved(restarted), []);
    const { history } = await (await restarted.read(`/${id}`)).json();
    assert.deepEqual(history.map((row: { status: string }) => row.status), ["withdrawn", "approved", "pending", "approved", "pending"]);
    execFileSync("git", ["-C", restarted.workspace, "remote", "remove", "origin"]);
    assert.equal((await restarted.read(`/${id}`)).status, 404);
    assert.equal((await restarted.post(create)).status, 404);
    assert.doesNotMatch(await (await fetch(restarted.url)).text(), /knowledge\/view\.mjs/);
  } finally { await restarted.close(); }
  const other = await start({ ...options, project: { githubRepo: `fixture/${randomUUID()}` } });
  try {
    assert.deepEqual((await (await other.read(`/${id}`)).json()).history, []);
    assert.equal((await other.post({ action: "approve", id, version: 1 })).status, 409);
  } finally { await other.close(); }
});
