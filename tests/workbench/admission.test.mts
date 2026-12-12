import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { start } from "../fixtures/workbench/demo.mts";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { openActivityStore } from "../../src/audit/store.mts";
import type { Run } from "../../src/local-dispatch/state.mts";
import type { StoredFlow } from "../../src/planning/conversation/state.mts";
import { qualitySourceFileBytes } from "../../src/config/runtime.mts";
import type { IntakeBatch } from "../../src/local-dispatch/intake.mts";

const replayManifest = {
  repository: "example/souflow", repoCommit: "a".repeat(40), acceptanceVersion: "v1", inputDigest: "b".repeat(64),
  model: "fixture-model", budget: 100, strategy: "baseline",
  settings: { retries: 2, stages: [{ name: "review", enabled: true }] },
};

const replayChanges = {
  repository: "example/fork", repoCommit: "c".repeat(40), acceptanceVersion: "v2", inputDigest: "d".repeat(64),
  model: "other-model", budget: 101,
};

// 在导入 CLI 前安装探针，检查模式下任何启动、监听或外连尝试都使子进程失败。
const replayProbe = `
  import { createServer } from "node:http";
  import { Server, Socket } from "node:net";
  import dns from "node:dns";
  import dgram from "node:dgram";
  import { syncBuiltinESMExports } from "node:module";
  const checking = process.argv.includes("--check-replay");
  const forbidden = action => () => {
    process.stderr.write("unexpected: " + action + "\\n");
    process.exit(91);
  };
  if (checking) {
    Server.prototype.listen = forbidden("listen");
    Socket.prototype.connect = forbidden("connect");
    globalThis.fetch = forbidden("fetch");
    dns.lookup = forbidden("dns.lookup");
    dns.promises.lookup = forbidden("dns.promises.lookup");
    dgram.createSocket = forbidden("dgram.createSocket");
    syncBuiltinESMExports();
  }
  const { runWorkbenchCli } = await import(process.argv[1]);
  const start = checking ? forbidden("start") : (unused, roots, auditPath) => {
    if (roots !== undefined || auditPath !== ":memory:") throw Error("unexpected demo configuration");
    const server = createServer();
    server.once("listening", () => setImmediate(() => process.emit("SIGTERM")));
    return server;
  };
  await runWorkbenchCli(start, "127.0.0.1");
`;

async function replayRunner(t: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), "souflow-replay-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = new URL("../../src/workbench/cli.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning",
    "--input-type=module", "--eval", replayProbe, "--", cli];
  function run(input?: string, options: string[] = []) {
    const checking = input !== undefined;
    const flags = checking ? ["--check-replay", ...options] : [];
    const child = spawnSync(process.execPath, [...args, ...flags], {
      cwd, input: input ?? "", encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
      env: { SOULFLOW_AUDIT_DB: ":memory:", SOULFLOW_DEMO_PORT: checking ? "invalid" : "0" },
    });
    t.diagnostic(JSON.stringify({ cli, flags, status: child.status, signal: child.signal,
      stdout: child.stdout, stderr: child.stderr }));
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "");
    return child.stdout;
  }
  function check(input: unknown, expected: { code: string; path: string }[] = [], options?: string[]) {
    const stdout = run(typeof input === "string" ? input : JSON.stringify(input), options);
    assert.deepEqual(JSON.parse(stdout), { comparable: expected.length === 0, reasons: expected });
  }
  return { run, check };
}

test("AC-1 回放检查读取标准输入后离线退出，默认入口仍启动本地演示并响应关闭信号", async t => {
  const { run, check } = await replayRunner(t);
  check({ a: replayManifest, b: replayManifest, candidate: "strategy" });
  check("{", [{ code: "invalid-json", path: "" }]);
  check(null, [{ code: "invalid-input", path: "" }]);
  check({ a: [], b: null, candidate: "strategy" }, [
    { code: "invalid-manifest", path: "/a" }, { code: "invalid-manifest", path: "/b" },
  ]);
  assert.match(run(), /^souflow 决策收件箱 http:\/\/127\.0\.0\.1:[1-9]\d*（本地演示）\n$/);
});

test("AC-2 回放清单相同、对象换序或仅候选值变化时可比", async t => {
  const { check } = await replayRunner(t);
  const a = replayManifest;
  const reordered = Object.fromEntries(Object.entries(a).reverse());
  reordered.settings = { stages: [{ enabled: true, name: "review" }], retries: 2 };
  for (const b of [a, reordered, { ...a, strategy: "candidate" }]) {
    check({ a, b, candidate: "strategy" });
  }
});

test("要求候选变化时拒绝相同值和只换对象顺序，仍核对固定条件", async t => {
  const { check } = await replayRunner(t);
  const options = ["--require-candidate-change"];
  const a = { ...replayManifest, strategy: { checklist: ["first", "second"], retries: 1 } };
  const equal = { ...a, strategy: { retries: 1, checklist: ["first", "second"] } };
  const changed = { ...a, strategy: { ...a.strategy, retries: 2 } };
  const checkPair = (b: typeof a, expected: { code: string; path: string }[] = []) =>
    check({ a, b, candidate: "strategy" }, expected, options);
  checkPair(a, [{ code: "unchanged-candidate", path: "/strategy" }]);
  checkPair(equal, [{ code: "unchanged-candidate", path: "/strategy" }]);
  checkPair(changed);
  checkPair({ ...changed, budget: a.budget + 1 }, [{ code: "different", path: "/budget" }]);
  check({ a, b: changed, candidate: "budget" }, [
    { code: "invalid-candidate", path: "/candidate" }, { code: "out-of-scope", path: "/strategy/retries" },
  ], options);
});

test("AC-3 回放固定条件的实际差异不可豁免，预算保留原始类型和结构", async t => {
  const { check } = await replayRunner(t);
  const a = replayManifest;
  for (const [field, value] of Object.entries(replayChanges)) {
    const b = { ...a, [field]: value };
    const difference = { code: "different", path: `/${field}` };
    check({ a, b, candidate: "strategy" }, [difference]);
    check({ a, b, candidate: field }, [{ code: "invalid-candidate", path: "/candidate" }, difference]);
  }
  check({ a, b: { ...a, budget: "100" }, candidate: "strategy" }, [
    { code: "invalid-value", path: "/b/budget" }, { code: "different", path: "/budget" },
  ]);
  const movingBranch = { ...a, repoCommit: "main" };
  check({ a: movingBranch, b: movingBranch, candidate: "strategy" }, [
    { code: "invalid-value", path: "/a/repoCommit" }, { code: "invalid-value", path: "/b/repoCommit" },
  ]);
  const budgetA = { ...a, budget: { amount: 1, unit: "minute" } };
  check({ a: budgetA, b: { ...a, budget: { unit: "minute", amount: 1 } }, candidate: "strategy" });
  check({ a: budgetA, b: { ...a, budget: { amount: 60, unit: "second" } }, candidate: "strategy" }, [
    { code: "different", path: "/budget/amount" }, { code: "different", path: "/budget/unit" },
  ]);
});

test("AC-4 回放固定条件分别报告 A、B 和双方同时缺失", async t => {
  const { check } = await replayRunner(t);
  for (const field of Object.keys(replayChanges)) {
    const incomplete: Record<string, unknown> = { ...replayManifest };
    delete incomplete[field];
    const missingA = { code: "missing", path: `/a/${field}` };
    const missingB = { code: "missing", path: `/b/${field}` };
    check({ a: incomplete, b: replayManifest, candidate: "strategy" }, [missingA]);
    check({ a: replayManifest, b: incomplete, candidate: "strategy" }, [missingB]);
    check({ a: incomplete, b: incomplete, candidate: "strategy" }, [missingA, missingB]);
  }
  check({ a: { ...replayManifest, model: " " }, b: { ...replayManifest, model: null }, candidate: "strategy" }, [
    { code: "invalid-value", path: "/a/model" }, { code: "invalid-value", path: "/b/model" },
    { code: "different", path: "/model" },
  ]);
});

test("AC-5 回放逐项报告越界路径并拒绝多个、缺失或无效候选声明", async t => {
  const { check } = await replayRunner(t);
  const a = replayManifest;
  const changed = { ...a, settings: { ...a.settings, retries: 3 } };
  const retries = { code: "out-of-scope", path: "/settings/retries" };
  check({ a, b: changed, candidate: "strategy" }, [retries]);
  check({ a, b: { ...changed, strategy: "candidate" }, candidate: "strategy" }, [retries]);
  const extra = { ...a, extra: null };
  const outside = { code: "out-of-scope", path: "/extra" };
  check({ a, b: extra, candidate: "strategy" }, [outside]);
  check({ a: extra, b: a, candidate: "strategy" }, [outside]);
  const b = { ...changed, settings: { retries: 3, stages: [{ name: "review", enabled: false }] }, "a/b~c": 1 };
  check({ a, b, candidate: "strategy" }, [retries,
    { code: "out-of-scope", path: "/settings/stages/0/enabled" },
    { code: "out-of-scope", path: "/a~1b~0c" },
  ]);
  const invalid = { code: "invalid-candidate", path: "/candidate" };
  for (const candidate of [["strategy", "settings"], "strategy,settings", "", null, undefined, "unknown", "model"]) {
    check({ a, b: a, candidate }, [invalid]);
  }
  check({ a, b: changed, candidate: ["strategy", "settings"] }, [invalid, retries]);
});

const draftRoute = "/api/ticket-drafts";
const draftFile = "src/example.mts";
const draftOtherFile = "src/other.mts";

function draftTicket(id: string, dependsOn: string[] = []) {
  return { id, files: [draftFile, draftOtherFile], criteria: [`  验收 ${id}\n保留原文  `], dependsOn };
}

async function draftWorkbench(t: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-ticket-drafts-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const repository = join(workspace, "repo");
  mkdirSync(join(repository, "src", "directory.mts"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repository, draftFile), "export {};\n");
  writeFileSync(join(repository, draftOtherFile), "export {};\n");
  writeFileSync(join(repository, "src", "directory.mts", "file.mts"), "export {};\n");
  writeFileSync(join(repository, "src", "large.mts"), "x".repeat(qualitySourceFileBytes() + 1));
  writeFileSync(join(repository, "outside.txt"), "outside\n");
  symlinkSync("example.mts", join(repository, "src", "link.mts"));
  git("add", ".");
  git("commit", "-qm", "draft sources");
  const revision = git("rev-parse", "HEAD");
  const blob = git("rev-parse", `HEAD:${draftFile}`);
  git("commit", "--allow-empty", "-qm", "other revision");
  const otherRevision = git("rev-parse", "HEAD");
  writeFileSync(join(repository, "src", "untracked.mts"), "export {};\n");

  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32), additionalImplementers: { second: "c".repeat(32) } };
  const login = (name: string, fixtureValue: string) => `Basic ${Buffer.from(`${name}:${fixtureValue}`).toString("base64")}`;
  const owner = login("implementer", members.implementer);
  const second = login("second", members.additionalImplementers.second);
  const reviewer = login("reviewer", members.reviewer);
  const database = join(workspace, "drafts.sqlite");
  type Run = NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]>;
  const run: Run = () => ({ finished: Promise.resolve("interrupted"), close() {}, answerQuestions: () => false, output: () => undefined });
  const open = () => start(t, [repository, run], { members }, database);
  const count = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return db.prepare("SELECT count(*) AS total FROM workbench_checkpoints WHERE area = ?").get("ticket-drafts")?.total;
    } finally {
      db.close();
    }
  };
  return { revision, blob, otherRevision, owner, second, reviewer, database, repository, members, open, count };
}

type DraftServer = Awaited<ReturnType<typeof start>>;

function queryDraft(server: DraftServer, revision: string, id: string, actor: string) {
  return fetch(new URL(`${draftRoute}/${revision}/${id}`, server.url), { headers: new Headers([["authorization", actor]]) });
}

test("AC-2/4/5/6 草稿保留原文和乱序共享依赖，按成员和提交隔离，重启后仍按原批次去重", async t => {
  const fixture = await draftWorkbench(t);
  const { revision, otherRevision, owner, second, database, count, open } = fixture;
  let server = await open();
  const save = (input: object, actor = owner) => server.post(draftRoute, input, server.url, actor);
  const tickets = [draftTicket("B", ["A", "C"]), draftTicket("D", ["A"]), draftTicket("C"), draftTicket("A")];
  const batch = { revision, tickets };
  const equivalent = {
    tickets: tickets.map(({ id, files, criteria, dependsOn }) => ({ dependsOn, criteria, files, id })), revision,
  };
  const saves = await Promise.all([save(batch), save(equivalent)]);
  assert.deepEqual(saves.map(response => response.status), [200, 200]);
  const first = await saves[0]?.json();
  assert.deepEqual(await saves[1]?.json(), first);
  const formatted = await fetch(new URL(draftRoute, server.url), {
    method: "POST", headers: new Headers([["authorization", owner], ["origin", server.url], ["content-type", "application/json"]]),
    body: JSON.stringify(equivalent, null, 2),
  });
  assert.equal(formatted.status, 200);
  assert.deepEqual(await formatted.json(), first);
  assert.equal(first.owner, "implementer");
  assert.equal(first.revision, revision);
  assert.equal(count(), 1);

  async function verifyOwner() {
    for (const [index, expected] of tickets.entries()) {
      const response = await queryDraft(server, revision, expected.id, owner);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.batchId, first.batchId);
      assert.equal(result.ticket.status, "pending-review");
      assert.deepEqual(result.ticket.files, expected.files);
      assert.deepEqual(result.ticket.dependsOn, expected.dependsOn);
      assert.deepEqual(result.ticket.criteria, [{ id: String(index + 1), text: expected.criteria[0] }]);
    }
  }
  await verifyOwner();
  assert.equal((await queryDraft(server, otherRevision, "B", owner)).status, 404);
  assert.equal((await queryDraft(server, revision, "B", second)).status, 404);
  const secondTicket = { ...draftTicket("B"), criteria: ["另一成员的验收条件"] };
  assert.equal((await save({ revision, tickets: [secondTicket] }, second)).status, 200);
  const readSecond = await queryDraft(server, revision, "B", second);
  assert.equal(readSecond.status, 200);
  assert.equal((await readSecond.json()).ticket.criteria[0].text, secondTicket.criteria[0]);

  assert.equal((await save({ revision, tickets: [draftTicket("B"), draftTicket("E")] })).status, 409);
  assert.equal((await save({ revision, tickets: [...tickets].reverse() })).status, 409);
  assert.equal((await queryDraft(server, revision, "E", owner)).status, 404);
  const competing = await Promise.all([
    save({ revision, tickets: [draftTicket("R"), draftTicket("R1")] }),
    save({ revision, tickets: [draftTicket("R"), draftTicket("R2")] }),
  ]);
  assert.deepEqual(competing.map(response => response.status).sort(), [200, 409]);
  const winner = competing[0]?.status === 200 ? "R1" : "R2";
  const loser = winner === "R1" ? "R2" : "R1";
  assert.equal((await queryDraft(server, revision, winner, owner)).status, 200);
  assert.equal((await queryDraft(server, revision, loser, owner)).status, 404);

  const retry = { revision, tickets: [draftTicket("RETRY")] };
  const lock = new DatabaseSync(database);
  try {
    lock.exec("BEGIN IMMEDIATE");
    assert.equal((await save(retry)).status, 503);
    assert.equal(count(), 3);
    assert.equal((await queryDraft(server, revision, "RETRY", owner)).status, 404);
  } finally {
    lock.close();
  }
  assert.equal((await save(retry)).status, 200);
  assert.equal(count(), 4);
  await server.close();
  server = await open();
  await verifyOwner();
  assert.equal((await queryDraft(server, otherRevision, "B", owner)).status, 404);
  assert.deepEqual(await (await save(equivalent)).json(), first);
  assert.equal((await save({ revision, tickets: [draftTicket("B"), draftTicket("E")] })).status, 409);
  assert.equal((await queryDraft(server, revision, "E", owner)).status, 404);
  assert.equal((await queryDraft(server, revision, "RETRY", owner)).status, 200);
  assert.equal(count(), 4);
});

test("AC-3/4/5 草稿 HTTP 入口拒绝非法源码、依赖、成员和请求且不留下部分记录", async t => {
  const { revision, blob, owner, reviewer, open, count } = await draftWorkbench(t);
  const server = await open();
  const valid = draftTicket("VALID");
  const invalid = draftTicket("INVALID");
  const batch = { revision, tickets: [valid] };
  const save = (input: object) => server.post(draftRoute, input, server.url, owner);
  async function reject(input: object, expected: RegExp, path?: string) {
    const response = await save(input);
    assert.equal(response.status, 422);
    const result = await response.json();
    assert.match(result.error, expected);
    if (path !== undefined) assert.ok(result.error.includes(JSON.stringify(path)));
    assert.equal((await queryDraft(server, revision, valid.id, owner)).status, 404);
    assert.equal(count(), 0);
  }
  for (const path of ["/src/example.mts", "src/../src/example.mts", "src/missing.mts", "src/link.mts",
    "src/directory.mts", "src/large.mts", "src/untracked.mts", "outside.txt"]) {
    await reject({ revision, tickets: [valid, { ...invalid, files: [path] }] }, /INVALID.*files/, path);
  }
  for (const wrong of [revision.slice(0, 12), blob, "f".repeat(40)]) await reject({ ...batch, revision: wrong }, /revision/);
  await reject({ revision, tickets: [] }, /tickets/);
  await reject({ revision, tickets: [valid, valid] }, /invalid-ticket-ids/);
  for (const field of ["files", "criteria"] as const) {
    const incomplete: Partial<typeof invalid> = { ...invalid };
    delete incomplete[field];
    await reject({ revision, tickets: [valid, incomplete] }, new RegExp(field));
    await reject({ revision, tickets: [valid, { ...invalid, [field]: [] }] }, new RegExp(field));
  }
  await reject({ revision, tickets: [valid, draftTicket("INVALID", ["MISSING"])] }, /unknown-dependency/);
  await reject({ revision, tickets: [valid, draftTicket("INVALID", [valid.id, valid.id])] }, /duplicate-dependency/);
  await reject({ revision, tickets: [draftTicket("VALID", [invalid.id]), draftTicket("INVALID", [valid.id])] }, /blocked-by-cycle/);
  for (const field of ["owner", "approved", "dispatch", "status"]) {
    await reject({ ...batch, [field]: "approved" }, /revision.*tickets/);
    await reject({ revision, tickets: [valid, { ...invalid, [field]: "approved" }] }, /tickets\[1\]/);
  }
  assert.equal((await server.post(draftRoute, batch, server.url, reviewer)).status, 403);
  assert.equal((await queryDraft(server, revision, valid.id, reviewer)).status, 403);
  assert.equal((await server.post(draftRoute, batch, "http://unbound.invalid", owner)).status, 403);
  const badHost = await new Promise<number | undefined>((resolve, reject) => {
    const probe = request(new URL(`${draftRoute}/${revision}/${valid.id}`, server.url),
      { headers: { authorization: owner, host: "unbound.invalid" } }, response => {
        response.resume();
        resolve(response.statusCode);
      });
    probe.on("error", reject);
    probe.end();
  });
  assert.equal(badHost, 403);
  const headers = new Headers([["authorization", owner], ["origin", server.url], ["content-type", "application/json"]]);
  for (const [body, expected] of [["{", 400], [" ".repeat(1024 * 1024), 413]] as const) {
    assert.equal((await fetch(new URL(draftRoute, server.url), { method: "POST", headers, body })).status, expected);
  }
  assert.equal(count(), 0);
  const personal = await start(t, undefined, {}, ":memory:");
  assert.equal((await personal.post(draftRoute, batch, personal.url)).status, 403);
  assert.equal((await fetch(new URL(`${draftRoute}/${revision}/${valid.id}`, personal.url))).status, 403);
});

test("AC-5 放行接口拒绝越权和无效请求时不返回批次状态", async t => {
  const { revision, owner, second, reviewer, open } = await draftWorkbench(t);
  const server = await open();
  const tickets = [draftTicket("BASE"), draftTicket("REVIEW", ["BASE"])];
  const saved = await server.post(draftRoute, { revision, tickets }, server.url, owner);
  assert.equal(saved.status, 200);
  const { batchId }: IntakeBatch = await saved.json();
  const intake = `${draftRoute}/${batchId}/intake`;
  const review = { ticket: "REVIEW", action: "review", evidence: [] };
  const post = (body: object, actor = owner) => server.post(intake, body, server.url, actor);
  const queried = await fetch(new URL(intake, server.url), { headers: { authorization: owner } });
  assert.equal(queried.status, 200);
  assert.deepEqual(await queried.json(), { owner: "implementer", batchId, tickets: [
    { id: "BASE", status: "needs-evidence", waitingOn: [] },
    { id: "REVIEW", status: "needs-evidence", waitingOn: ["BASE"] },
  ] });

  async function assertNoBatchState(response: Response, status: number) {
    assert.equal(response.status, status);
    assert.doesNotMatch(await response.text(), /"(?:owner|batchId|tickets)"\s*:/);
  }
  const headers = { origin: server.url, "content-type": "application/json" };
  await assertNoBatchState(await fetch(new URL(intake, server.url), {
    method: "POST", headers, body: JSON.stringify(review),
  }), 401);
  await assertNoBatchState(await post(review, reviewer), 403);
  await assertNoBatchState(await post(review, second), 404);
  await assertNoBatchState(await server.post(`${draftRoute}/${randomUUID()}/intake`, review, server.url, owner), 404);

  const invalidTicket = await post({ ...review, ticket: "UNKNOWN" });
  assert.equal(invalidTicket.status, 422);
  assert.deepEqual(await invalidTicket.json(), { error: "请选择本批次工单。" });
  const invalidAction = await post({ ...review, action: "invalid" });
  assert.equal(invalidAction.status, 422);
  assert.deepEqual(await invalidAction.json(), { error: "请选择有效操作。" });
  await assertNoBatchState(await fetch(new URL(intake, server.url), {
    method: "POST", headers: { ...headers, authorization: owner }, body: "{",
  }), 400);
  const denied = await post({ ticket: "REVIEW", action: "approve" });
  assert.equal(denied.status, 409);
  assert.deepEqual(await denied.json(), { error: "该工单当前无法授权放行。" });
});

test("AC-5 AC-7 复核拒绝可回读且无法授权派发，已获准工单正常执行", async t => {
  const { revision, repository, owner, second, members, database } = await draftWorkbench(t);
  const flowId = randomUUID();
  const batchId = randomUUID();
  const plan = { id: `${flowId}/development-plan`, kind: "development-plan" as const, version: 1, upstream: [],
    sections: [{ title: "开发计划", text: "可正常启动的核验工单" }] };
  const store = openActivityStore(database);
  try {
    assert.ok(store.checkpoint<StoredFlow>("flows").save(flowId, { flow: {
      id: flowId, title: "合法核验", prompt: "核对已有资料", requestedBy: "implementer", status: "ready",
      source: { id: `${flowId}/request`, kind: "request", version: 1, upstream: [] },
      outputs: [
        { title: "需求澄清", artifacts: [{ id: `${flowId}/requirements`, kind: "requirements", version: 1, upstream: [],
          sections: [{ title: "验收条件", text: "AC-1 引用已有资料" }] }] },
        { title: "开发文档", artifacts: [plan] },
      ],
    } }));
    assert.ok(store.checkpoint<Run>("dispatch").save(batchId, {
      id: batchId, flowId, plan: { id: plan.id, version: plan.version }, revision, kind: "report", status: "ready",
      jobs: [{ id: "T1", title: "核验已有资料", criteria: ["AC-1"], instructions: "检查给定材料",
        sources: [draftFile], dependsOn: [], status: "queued" }],
    }));
  } finally { store.close(); }
  let reviews = 0;
  let executions = 0;
  let githubWrites = 0;
  const open = () => start(t, [repository, () => assert.fail("核验启动不应重新规划")], { members, issueTracker: {
    repo: "fixture/workbench",
    async candidates() { return []; },
    async account() { return "implementer"; },
    async read() { return assert.fail("草稿不应查询远端工单"); },
    async assign() { githubWrites += 1; },
    creation: {
      async create() { githubWrites += 1; return githubWrites; },
      async findCreated() { return []; },
    },
  },
  async ticketSourceReviewer() {
    reviews += 1;
    return JSON.stringify({ status: "pass", summary: "核对指定源码",
      evidence: [{ ref: `repo:${draftFile}`, quote: "此引文不存在于已提交的源码中" }],
    });
  },
  dispatchAdapters: {
    execute() {
      executions += 1;
      return { finished: Promise.resolve("completed" as const), close() {},
        output: () => JSON.stringify({ report: `已检查 ${draftFile}` }) };
    },
  } }, database);
  let server = await open();
  assert.equal((await fetch(new URL("/api/github/issues", server.url), { headers: { authorization: owner } })).status, 200);
  const post = (path: string, body: object) => server.post(path, body, server.url, owner);
  const dispatchRoute = (id: string) => `/api/workflows/${id}/local-dispatch/start`;
  const receiptDb = new DatabaseSync(database, { readOnly: true });
  t.after(() => receiptDb.close());
  const sideEffects = () => receiptDb.prepare(`SELECT kind, COUNT(*) AS total FROM activity_events
    WHERE kind IN ('dispatch.started', 'github.issue', 'github.selection', 'remote.code')
    GROUP BY kind ORDER BY kind`).all();
  const baseline = sideEffects();
  assert.equal(baseline.some(row => row.kind === "dispatch.started"), false);
  const draft = { revision, tickets: [draftTicket("BASE"), draftTicket("DRAFT", ["BASE"])] };
  const saved = await post(draftRoute, draft);
  assert.equal(saved.status, 200);
  const { batchId: draftId, tickets }: IntakeBatch = await saved.json();
  const criterion = tickets.find(ticket => ticket.id === "DRAFT")?.criteria[0];
  assert.ok(criterion);
  const intake = `${draftRoute}/${draftId}/intake`;
  const review = { ticket: "DRAFT", action: "review", evidence: [{
    criterion: criterion.id, procedure: `读取该提交中的 ${draftFile}，核对导出语句`, expected: "源码包含 export {};",
  }] };
  const approve = { ticket: "DRAFT", action: "approve" };

  function assertNoSideEffects() {
    assert.equal(executions, 0);
    assert.equal(githubWrites, 0);
    assert.deepEqual(sideEffects(), baseline);
  }

  async function assertDraftCannotDispatch() {
    assert.equal((await post(dispatchRoute(draftId), { id: draftId })).status, 404);
    assert.equal((await post(dispatchRoute(flowId), { id: draftId })).status, 409);
    assertNoSideEffects();

    const reviewsBefore = reviews;
    const rejected = await post(intake, review);
    assert.equal(rejected.status, 422);
    assert.equal(reviews, reviewsBefore + 2);
    const reason = "工单复核未取得有效结果，可以补齐材料后重试。";
    const receipt = {
      owner: "implementer", batchId: draftId, tickets: [
        { id: "BASE", status: "needs-evidence", waitingOn: [] },
        { id: "DRAFT", status: "needs-evidence", waitingOn: ["BASE"], problem: reason },
      ],
    };
    assert.deepEqual(await rejected.json(), { ...receipt, error: reason });
    const queried = await fetch(new URL(intake, server.url), { headers: new Headers([["authorization", owner]]) });
    assert.equal(queried.status, 200);
    assert.deepEqual(await queried.json(), receipt);
    assertNoSideEffects();

    const denied = await post(intake, approve);
    assert.equal(denied.status, 409);
    assert.deepEqual(await denied.json(), { error: "该工单当前无法授权放行。" });
    assert.equal(reviews, reviewsBefore + 2);
    assertNoSideEffects();

    for (const field of ["owner", "approved", "dispatch", "status"]) {
      assert.equal((await post(draftRoute, { ...draft, [field]: "approved" })).status, 422);
      assertNoSideEffects();
    }
    assert.equal((await server.post(intake, approve, server.url, second)).status, 404);
    assertNoSideEffects();

    const remaining = await queryDraft(server, revision, "DRAFT", owner);
    assert.equal(remaining.status, 200);
    assert.equal((await remaining.json()).ticket.status, "pending-review");
  }
  await assertDraftCannotDispatch();
  await server.close();
  server = await open();
  await assertDraftCannotDispatch();

  assert.equal((await post(dispatchRoute(flowId), { id: batchId })).status, 200);
  for (let attempt = 0; attempt < 100 && executions === 0; attempt++) await delay(15);
  assert.equal(executions, 1);
  assert.equal(githubWrites, 0);
  const recorded = sideEffects();
  assert.equal(recorded.find(row => row.kind === "dispatch.started")?.total, executions);
  assert.deepEqual(recorded.filter(row => row.kind !== "dispatch.started"), baseline);
});

test("AC-8 保存和查询草稿前后仍可提交原对话及重送同一请求标识", async t => {
  const { revision, owner, open } = await draftWorkbench(t);
  const server = await open();
  const workflow = (input: object) => server.post("/api/workflows", input, server.url, owner);
  async function legacy(prompt: string) {
    const response = await workflow({ prompt });
    assert.equal(response.status, 200);
    assert.match((await response.json()).flowId, /^[a-f0-9-]{36}$/);
  }
  await legacy("草稿操作前发送的需求");
  const save = await server.post(draftRoute, { revision, tickets: [draftTicket("ONE")] }, server.url, owner);
  assert.equal(save.status, 200);
  assert.equal((await queryDraft(server, revision, "ONE", owner)).status, 200);
  await legacy("草稿操作后发送的需求");
  const input = { prompt: "可以重送的需求", requestId: randomUUID() };
  const queued = await workflow(input);
  assert.equal(queued.status, 202);
  const receipt = await queued.json();
  assert.match(receipt.flowId, /^[a-f0-9-]{36}$/);
  const replay = await workflow(input);
  assert.equal(replay.status, 202);
  assert.equal((await replay.json()).flowId, receipt.flowId);
});

test("AC-2 演示决策快照返回配置的输入限制和空列表，省略成员身份", async t => {
  const inputLimits = { promptMaxLength: 512, answerMaxLength: 256 };
  const server = await start(t, undefined, { inputLimits }, ":memory:");
  const response = await fetch(new URL("/api/decisions", server.url));
  assert.equal(response.status, 200);
  const snapshot = await response.json();
  assert.deepEqual(snapshot.inputLimits, inputLimits);
  assert.equal(Object.hasOwn(snapshot, "member"), false);
  assert.ok(Array.isArray(snapshot.requests));
  assert.deepEqual(snapshot.flows, []);
  assert.deepEqual(snapshot.dispatches, []);
  assert.equal(Object.hasOwn(snapshot, "issuePlans"), false);
  assert.equal(Object.hasOwn(snapshot, "deliveryReviews"), false);
});

// 仅模拟视图实际使用的 DOM 接口，事件处理和历史请求均由真实输入组件完成。
class HistoryElement extends EventTarget {
  tagName: string;
  className: string;
  children: HistoryElement[] = [];
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  hidden = false;
  open = false;
  value = "";
  dateTime = "";
  private text = "";

  constructor(tag: string, className = "", text = "") {
    super();
    this.tagName = tag;
    this.className = className;
    this.text = text;
  }

  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.text = value; this.children = []; }
  get lastElementChild() { return this.children.at(-1); }
  get childElementCount() { return this.children.filter(child => child.tagName !== "#text").length; }
  append(...children: HistoryElement[]) { this.children.push(...children); }
  replaceChildren(...children: HistoryElement[]) { this.text = ""; this.children = children; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  querySelector(selector: string) {
    return this.children.find(child => child.className.split(" ").includes(selector.slice(1)));
  }
  descendants(tag: string): HistoryElement[] {
    return this.children.flatMap(child => [
      ...(child.tagName === tag ? [child] : []), ...child.descendants(tag),
    ]);
  }
}

async function historyWorkbench(t: TestContext, loseFirstReceipt = false) {
  const { createWorkflowComposer } = await import(new URL("../../src/workbench/public/conversation/composer.mjs", import.meta.url).href);
  const node = (tag: string, className = "", text = "") => new HistoryElement(tag, className, text);
  const submissions = node("ol");
  const activity = node("details");
  activity.append(node("summary"), node("div"));
  const form = node("form");
  const prompt = node("textarea");
  const original = randomUUID();
  const sent = randomUUID();
  let selected: string = original;
  const histories = new Map<string, object[] | Promise<object[]>>();
  const requests: string[] = [];
  const posts: { prompt: string; requestId: string }[] = [];
  const historyPath = (id: string) => `/api/workflows/${encodeURIComponent(id)}/history`;

  function install(name: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  install("document", {
    activeElement: null,
    createTextNode: (text: string) => node("#text", "", text),
    querySelector(selector: string) {
      if (selector === "#workflow-submissions") return submissions;
      if (selector === "#conversation-activity") return activity;
      return assert.fail(`未预期的 DOM 查询 ${selector}`);
    },
  });
  install("fetch", async (path: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? "GET";
    requests.push(`${method} ${path}`);
    if (method === "POST" && path === "/api/workflows") {
      const input = JSON.parse(init.body ?? "null");
      posts.push(input);
      if (loseFirstReceipt && posts.length === 1) throw new TypeError("受控回执丢失");
      return Response.json({ flowId: sent, requestId: input.requestId }, { status: 202 });
    }
    const id = [...histories.keys()].find(key => historyPath(key) === path);
    if (method !== "GET" || !id) return new Response(null, { status: 404 });
    return Response.json({ flowId: id, events: await histories.get(id) }, {
      headers: { Date: new Date(20_000).toUTCString() },
    });
  });
  const actionButton = (label: string, className: string, action: () => void) => {
    const button = node("button", className, label);
    button.addEventListener("click", action);
    return button;
  };
  const composer = createWorkflowComposer(node, actionButton, form, prompt, {
    post: () => assert.fail("不应使用旧版提交入口"), refresh() {},
    rejectAuthentication: () => assert.fail("不应拒绝当前成员"), nextRequest: () => 1,
    currentMember: () => ({ id: "implementer", login: "implementer" }),
    canSubmit: () => true, visibleFlow: () => selected,
  });
  composer.updateHistory();
  async function send() {
    prompt.value = "受控历史需求";
    prompt.dispatchEvent(new Event("input"));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await delay(0);
    const row = submissions.children[0];
    assert.ok(row);
    const [status, retry, panel] = row.children;
    assert.ok(status && retry && panel);
    return { status, retry, panel };
  }
  async function expand(panel: HistoryElement) {
    assert.equal(panel.hidden, false);
    panel.open = true;
    panel.dispatchEvent(new Event("toggle"));
    await delay(0);
  }
  function select(id: string) { selected = id; composer.updateHistory(); }
  return { original, sent, histories, requests, posts, historyPath, activity, submissions, prompt, send, expand, select };
}

function historyRows(panel: HistoryElement) {
  const list = panel.descendants("ol")[0];
  assert.ok(list, "展开活动后应显示历史列表");
  return list.children;
}

test("AC-1 原对话和本页发送记录逐条解释已知阶段、启动未确认及四种兼容原因", async t => {
  const view = await historyWorkbench(t);
  // 这些是受控兼容样例，真实重启与恢复保护由下方持久化工作台用例覆盖。
  const cases = [
    { phase: "调研", status: "interrupted", reconciliation: "start-unconfirmed", expected: /启动尚未确认/ },
    { phase: "需求澄清", status: "interrupted", reconciliation: "start-unconfirmed", reason: "restart", expected: /启动尚未确认/ },
    { phase: "技术选型", status: "failed", reconciliation: "start-unconfirmed", reason: "execution-failed", expected: /启动尚未确认/ },
    { phase: "开发文档", status: "interrupted", reason: "before-claim-failed", expected: /领取前.*条件恢复后.*原提交者.*原需求继续/ },
    { phase: "拆单", status: "failed", reason: "execution-failed", expected: /执行失败.*核对执行记录/ },
    { phase: "调研", status: "failed", reason: "missing-output", expected: /未取得.*结果.*核对结果生成/ },
    { phase: "需求澄清", status: "failed", reason: "invalid-json", expected: /格式.*核对输出格式/ },
    { phase: "技术选型", status: "failed", reason: "output-too-long", expected: /超过.*长度限制.*核对长度限制/ },
    { phase: "开发文档", status: "interrupted", reason: "restart", expected: /工作台重启.*查看活动记录/ },
  ];
  const events = cases.map(({ expected, ...details }, index) => ({
    kind: "flow.finished", at: 1_000 + index * 1_000, attemptId: randomUUID(), details,
  }));
  view.histories.set(view.original, events);
  view.histories.set(view.sent, events);
  const { panel } = await view.send();
  for (const [entry, target, id] of [["原对话", view.activity, view.original], ["本页发送记录", panel, view.sent]] as const) {
    await view.expand(target);
    assert.equal(target.dataset["flow"], id, entry);
    const rows = historyRows(target);
    assert.equal(rows.length, cases.length, entry);
    for (const [index, sample] of cases.entries()) {
      const row = rows[index];
      const event = events[index];
      assert.ok(row && event);
      assert.ok(row.textContent.includes(`${sample.phase}阶段`), `${entry} ${sample.phase}`);
      assert.match(row.textContent, sample.expected);
      assert.ok(row.textContent.includes(event.attemptId));
      assert.equal(row.descendants("time")[0]?.dateTime, new Date(event.at).toISOString());
      assert.ok(row.textContent.includes(new Date(event.at).toLocaleString("zh-CN")));
      if (sample.reconciliation) {
        assert.match(row.textContent, /维护者.*核对原尝试编号和时间.*确认前不要重复启动/);
        assert.doesNotMatch(row.textContent, /工作台重启|执行失败|原需求继续/);
      } else if (sample.reason === "restart") {
        assert.doesNotMatch(row.textContent, /执行失败|启动尚未确认/);
      }
    }
  }
  assert.deepEqual(view.requests, ["POST /api/workflows", `GET ${view.historyPath(view.original)}`, `GET ${view.historyPath(view.sent)}`]);
});

test("AC-2 两个历史入口保留活动顺序和等待时间，未知阶段、旧记录及特殊文本安全降级", async t => {
  const view = await historyWorkbench(t);
  const secret = "PRIVATE_HISTORY_<img src=x onerror=alert(1)>";
  const events = [
    { kind: "request.submitted", at: 1_000, details: { status: "queued", text: secret } },
    { kind: "phase.started", at: 3_000, subject: "调研", details: { reason: "execution-failed" } },
    { kind: "decision.opened", at: 4_000, details: { decisionId: "card-1" } },
    { kind: "decision.updated", at: 7_000, details: { decisionId: "card-1", status: "closed" } },
    { kind: "flow.finished", at: 8_000, details: { status: "ready", phase: "拆单", reason: "execution-failed" } },
    { kind: "flow.finished", at: 9_000, details: { status: "failed", phase: `调研${secret}`, reason: secret, output: secret, result: secret } },
    { kind: "flow.finished", at: 10_000, details: { status: "interrupted" } },
    { kind: "flow.finished", at: 11_000, details: { status: "failed", phase: "调研 ", reason: "constructor", rawOutput: secret } },
    { kind: "flow.finished", at: 12_000 },
    { kind: "dispatch.finished", at: 13_000, details: { status: "failed", phase: "拆单", reason: "execution-failed" } },
    { kind: "decision.opened", at: 14_000, details: { decisionId: "card-2" } },
  ];
  view.histories.set(view.original, events);
  view.histories.set(view.sent, events);
  const { panel, retry } = await view.send();
  for (const target of [view.activity, panel]) {
    await view.expand(target);
    const rows = historyRows(target);
    assert.equal(rows.length, events.length);
    assert.deepEqual(rows.map(row => row.descendants("time")[0]?.dateTime), events.map(event => new Date(event.at).toISOString()));
    assert.match(target.textContent, /首次入队至实际开始：2 秒/);
    assert.match(target.textContent, /决策卡 card-1 发出至确认：3 秒/);
    assert.match(target.textContent, /决策卡 card-2 发出至确认：进行中 · 6 秒/);
    assert.match(rows[4]?.textContent ?? "", /规划完成/);
    for (const index of [5, 6, 7]) {
      const text = rows[index]?.textContent ?? "";
      assert.match(text, /查看活动记录.*联系维护者核对/);
      assert.doesNotMatch(text, /调研阶段|拆单阶段|执行失败/);
    }
    for (const index of [1, 4, 8, 9]) {
      assert.doesNotMatch(rows[index]?.textContent ?? "", /核对执行记录|查看活动记录|拆单阶段|调研阶段/);
    }
    assert.doesNotMatch(target.textContent, /PRIVATE_HISTORY/);
    assert.doesNotMatch(JSON.stringify(target), /PRIVATE_HISTORY/);
    assert.equal(target.descendants("button").length, 0);
    assert.equal(target.descendants("img").length, 0);
  }
  assert.equal(retry.hidden, true);
  assert.equal(view.submissions.descendants("button").length, 1);
  assert.deepEqual(view.requests, ["POST /api/workflows", `GET ${view.historyPath(view.original)}`, `GET ${view.historyPath(view.sent)}`]);
});

test("AC-2 切换对话后迟到的历史不能覆盖当前活动，丢失回执仍以原请求标识重试", async t => {
  const view = await historyWorkbench(t, true);
  let release!: (events: object[]) => void;
  view.histories.set(view.original, new Promise<object[]>(resolve => { release = resolve; }));
  const next = randomUUID();
  view.histories.set(next, [{ kind: "flow.finished", at: 2_000, details: { status: "failed", phase: "技术选型", reason: "invalid-json" } }]);
  view.histories.set(view.sent, [{ kind: "flow.finished", at: 3_000, details: { status: "failed", phase: "拆单", reason: "missing-output" } }]);
  await view.expand(view.activity);
  view.select(next);
  assert.equal(view.activity.open, false);
  await view.expand(view.activity);
  assert.match(view.activity.textContent, /技术选型阶段.*核对输出格式/);
  const current = view.activity.textContent;
  release([{ kind: "flow.finished", at: 1_000, details: { status: "failed", phase: "调研", reason: "execution-failed" } }]);
  await delay(0);
  assert.equal(view.activity.textContent, current);
  assert.equal(view.activity.dataset["flow"], next);
  const { status, retry, panel } = await view.send();
  assert.equal(retry.hidden, false);
  assert.match(status.textContent, /可重试原请求/);
  assert.equal(view.prompt.value, "受控历史需求");
  retry.dispatchEvent(new Event("click"));
  await delay(0);
  assert.equal(view.posts.length, 2);
  assert.match(view.posts[0]?.requestId ?? "", /^[a-f0-9-]{36}$/);
  assert.deepEqual(view.posts[1], view.posts[0]);
  assert.equal(retry.hidden, true);
  assert.equal(view.prompt.value, "");
  assert.ok(status.textContent.includes(view.sent));
  await view.expand(panel);
  assert.match(panel.textContent, /拆单阶段.*核对结果生成/);
  assert.doesNotMatch(panel.textContent, /技术选型阶段|调研阶段/);
  assert.equal(view.activity.textContent, current);
  assert.equal(view.submissions.descendants("button").length, 1);
  assert.deepEqual(view.requests, [`GET ${view.historyPath(view.original)}`, `GET ${view.historyPath(next)}`,
    "POST /api/workflows", "POST /api/workflows", `GET ${view.historyPath(view.sent)}`]);
});

test("AC-1/4/6 三槽满载仍可受理，重启只推进未领取需求", { timeout: 15_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-queue-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const keys = { implementer: "a".repeat(32), reviewer: "b".repeat(32), second: "c".repeat(32) };
  const credential = (login: keyof typeof keys) => `Basic ${Buffer.from(`${login}:${keys[login]}`).toString("base64")}`;
  const owner = credential("implementer");
  type Run = NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]>;
  const attempts: { flow: string | undefined; stop(): void; ack(): void }[] = [];
  const run: Run = options => {
    let stop = () => {};
    const promise = new Promise<"interrupted">(resolve => { stop = () => resolve("interrupted"); });
    attempts.push({ flow: options.admissionGroup, stop, ack: () => options.onThread?.("fixture-thread") });
    return { finished: promise, close: stop, answerQuestions: () => false, output: () => undefined };
  };
  const members = { ...keys, additionalImplementers: { second: keys.second } };
  const open = () => start(t, [workspace, run], { members, dispatchConcurrency: 3, limits: { codex: 3, demo: 3 } }, database);
  let server = await open();
  const submit = (prompt: string, requestId?: string) =>
    server.post("/api/workflows", { prompt, requestId }, server.url, owner);
  const history = (id: string, key?: string) => fetch(new URL(`/api/workflows/${id}/history`, server.url),
    key ? { headers: { authorization: key } } : undefined);
  async function waitFor(id: string) {
    for (let index = 0; index < 100; index += 1) {
      const active = attempts.find(attempt => attempt.flow === id);
      if (active) return active;
      await delay(10);
    }
    assert.fail(`未启动需求 ${id}`);
  }
  for (let index = 0; index < 4; index += 1) {
    const response = await server.post("/api/sessions", { prompt: "合成占位" }, server.url, owner);
    assert.equal(response.status, index < 3 ? 200 : 409);
  }
  assert.equal((await submit("旧请求")).status, 409);
  const key = randomUUID();
  const responseA = await submit("合成 A", key);
  const responseB = await submit("合成 B", randomUUID());
  assert.equal(responseA.status, 202);
  assert.equal(responseB.status, 202);
  const a = await responseA.json();
  const b = await responseB.json();
  assert.equal(a.status, "queued");
  assert.equal(b.status, "queued");
  assert.notEqual(a.flowId, b.flowId);
  assert.deepEqual(await (await submit("合成 A", key)).json(), a);
  assert.equal((await submit("改文", key)).status, 409);
  assert.equal((await history(a.flowId)).status, 401);
  for (const login of ["reviewer", "second"] as const) {
    assert.equal((await history(a.flowId, credential(login))).status, 200);
  }
  assert.equal((await history(randomUUID(), owner)).status, 404);
  const busy = new DatabaseSync(database);
  try {
    busy.exec("BEGIN IMMEDIATE");
    assert.equal((await submit("落库失败的需求", randomUUID())).status, 503);
  } finally {
    busy.close();
  }
  const decisions = await fetch(new URL("/api/decisions", server.url), {
    headers: { Authorization: credential("second") },
  });
  assert.equal(decisions.status, 200);
  const snapshot = await decisions.json();
  assert.deepEqual(snapshot.member, { id: "implementer", label: "second", login: "second" });
  assert.deepEqual(snapshot.flows.map((flow: { id: string }) => flow.id).sort(), [a.flowId, b.flowId].sort());
  assert.deepEqual(snapshot.dispatches, []);
  assert.equal(attempts.length, 3);

  attempts[0]?.stop();
  await waitFor(a.flowId);
  const { events } = await (await history(a.flowId, owner)).json();
  const claim = events[1];
  assert.equal(events[0].kind, "request.submitted");
  assert.equal(claim.details.action, "admission-claimed");
  assert.equal(claim.details.phaseOrdinal, 0);
  assert.equal(claim.details.targetVersion, 1);
  assert.match(claim.attemptId, /^[a-f0-9-]{36}$/);
  assert.ok(claim.at >= events[0].at);
  assert.ok(!events.some((event: { kind: string }) => event.kind === "phase.started"));

  await server.close();
  server = await open();
  const reopened = await waitFor(b.flowId);
  reopened.ack();
  reopened.ack();
  const { events: started } = await (await history(b.flowId, owner)).json();
  const startEvents = started.filter((event: { kind: string }) => event.kind === "phase.started");
  assert.equal(startEvents.length, 1);
  assert.equal(startEvents[0].attemptId, started[1].attemptId);
  assert.ok(startEvents[0].at >= started[1].at);
  const { events: interrupted } = await (await history(a.flowId, owner)).json();
  assert.ok(interrupted.some((event: { attemptId: string; details?: { reconciliation?: string } }) =>
    event.attemptId === claim.attemptId && event.details?.reconciliation === "start-unconfirmed"));
  for (let index = 0; index < 2; index += 1) {
    assert.equal((await server.post(`/api/workflows/${a.flowId}/resume`, {}, server.url, owner)).status, 409);
  }
  assert.equal(attempts.filter(attempt => attempt.flow === a.flowId).length, 1);
  const responseOther = await server.post("/api/workflows", { prompt: "合成 A", requestId: key }, server.url, credential("second"));
  assert.equal(responseOther.status, 202);
  assert.notEqual((await responseOther.json()).flowId, a.flowId);
  assert.equal((await submit("旧请求")).status, 200);
});
