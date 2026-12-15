import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import type { WorkbenchOptions } from "../../src/workbench/server-options.mts";
import { openKnowledge } from "../../src/knowledge/store.mts";
import { projectExperienceDraft } from "../../src/planning/delivery-review.mts";
import { code, packet, requirements, runReviews } from "../delivery/review/fixtures.mts";

const database = process.env.SOULFLOW_TEST_KNOWLEDGE_DATABASE;
const integration = { skip: !database && "需提供已初始化的隔离 PostgreSQL 项目经验库" };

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

test("[AC-3] [Issue #490] 默认关闭，无绑定仓库及成员工作台不启用项目经验", async () => {
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  for (const options of [{ project: { githubRepo: "fixture/project" } }, { knowledgeDatabase: "unused" },
    { knowledgeDatabase: "unused", members, project: { githubRepo: "fixture/project" } }]) {
    const app = await start(options);
    try {
      assert.equal((await app.read()).status, "members" in options ? 401 : 404);
      if ("members" in options) {
        const headers = { authorization: `Basic ${Buffer.from(`reviewer:${members.reviewer}`).toString("base64")}` };
        assert.equal((await fetch(`${app.url}/api/knowledge`, { headers })).status, 404);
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
  const store = openKnowledge(database, repo, () => sources);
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
    sources.pop();
    assert.equal((await store.list(true)).length, 0);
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
