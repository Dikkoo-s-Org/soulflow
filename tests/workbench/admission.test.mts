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
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { IncomingMessage, request } from "node:http";
import { Socket } from "node:net";
import { openActivityStore } from "../../src/audit/store.mts";
import type { Run } from "../../src/execution/local-dispatch/state.mts";
import type { StoredFlow } from "../../src/planning/conversation/state.mts";
import { readVerification } from "../../src/planning/tickets/quality/acceptance.mts";
import { qualitySourceFileBytes } from "../../src/config/runtime.mts";
import { createDirectIntake, type IntakeBatch } from "../../src/execution/local-dispatch/intake.mts";
import { routeTicketIntake } from "../../src/workbench/http/ticket-intake.mts";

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

const incompleteReviewEvidence: unknown[] = [];

function intakeWithReviewer(batch: IntakeBatch, workspace: string) {
  const path = `${draftRoute}/${batch.batchId}/intake`;
  const intake = createDirectIntake({
    workspace, runs: new Map<string, Run>(), signal: new AbortController().signal,
    reviewer: () => assert.fail("校验未通过的依据不应交给复核器"),
    save: () => assert.fail("校验未通过的依据不应创建派发状态"),
    launch: () => assert.fail("缺少复核结论的工单不应派发"),
  });
  const options = {
    ticketDrafts: { batch: (owner: string, id: string) => owner === batch.owner && id === batch.batchId ? batch : undefined },
    dispatch: { intake },
  } as Parameters<typeof routeTicketIntake>[1];

  return async (body?: object) => {
    const socket = new Socket();
    const request = new IncomingMessage(socket);
    request.method = body === undefined ? "GET" : "POST";
    request.url = path;
    if (body !== undefined) {
      request.headers = { "content-type": "application/json" };
      request.push(Buffer.from(JSON.stringify(body)));
    }
    request.push(null);
    let response: Response | undefined;
    const context = {
      request, path, member: { id: "implementer", label: batch.owner, login: batch.owner },
      githubActor: batch.owner, allowed: () => true,
      send(status: number, data: unknown) {
        response = Response.json(data, { status });
        return true as const;
      },
    } as unknown as Parameters<typeof routeTicketIntake>[0];
    try {
      await routeTicketIntake(context, options);
      assert.ok(response);
      return response;
    } finally {
      socket.destroy();
    }
  };
}

async function assertReviewRejected(response: Response, ticket: string, criterion: string) {
  assert.equal(response.status, 422);
  const result: { error: string; owner?: string; batchId?: string; tickets?: unknown } = await response.json();
  assert.ok(result.error);
  assert.throws(() => { readVerification(incompleteReviewEvidence, [criterion], ticket); }, { message: result.error });
  return result;
}

test("AC-5 依据校验返回 422 和原始原因及同批状态，其他失败维持原响应边界", async t => {
  const { revision, repository, owner, second, reviewer, open } = await draftWorkbench(t);
  const server = await open();
  const tickets = [draftTicket("BASE"), draftTicket("REVIEW", ["BASE"])];
  const saved = await server.post(draftRoute, { revision, tickets }, server.url, owner);
  assert.equal(saved.status, 200);
  const batch: IntakeBatch = await saved.json();
  const { batchId } = batch;
  const requestIntake = intakeWithReviewer(batch, repository);
  const intake = `${draftRoute}/${batchId}/intake`;
  const review = { ticket: "REVIEW", action: "review", evidence: incompleteReviewEvidence };
  const post = (body: object, actor = owner) => server.post(intake, body, server.url, actor);

  const rejected = await assertReviewRejected(await requestIntake(review), "REVIEW", "2");
  assert.equal(rejected.owner, "implementer");
  assert.equal(rejected.batchId, batchId);
  assert.deepEqual(rejected.tickets, [
    { id: "BASE", status: "needs-evidence", waitingOn: [] },
    { id: "REVIEW", status: "needs-evidence", waitingOn: ["BASE"] },
  ]);
  const queried = await fetch(new URL(intake, server.url), { headers: { authorization: owner } });
  assert.equal(queried.status, 200);
  const expected = { owner: rejected.owner, batchId: rejected.batchId, tickets: rejected.tickets };
  assert.deepEqual(await queried.json(), expected);
  const reviewed = await requestIntake();
  assert.equal(reviewed.status, 200);
  assert.deepEqual(await reviewed.json(), expected);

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

test("AC-7 非法放行不触发执行或外部写入，已获准工单正常执行", async t => {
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
  }, dispatchAdapters: {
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
  const draft = { revision, tickets: [draftTicket("DRAFT")] };
  const saved = await post(draftRoute, draft);
  assert.equal(saved.status, 200);
  const savedDraft: IntakeBatch = await saved.json();
  const { batchId: draftId } = savedDraft;
  const intake = `${draftRoute}/${draftId}/intake`;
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

    const requestIntake = intakeWithReviewer(savedDraft, repository);
    await assertReviewRejected(await requestIntake({
      ticket: "DRAFT", action: "review", evidence: incompleteReviewEvidence,
    }), "DRAFT", "1");
    assertNoSideEffects();
    const denied = await requestIntake(approve);
    assert.equal(denied.status, 409);
    assert.deepEqual(await denied.json(), { error: "该工单当前无法授权放行。" });
    assertNoSideEffects();
    assert.equal((await post(intake, approve)).status, 409);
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

class DraftPageElement extends EventTarget {
  readonly style = {};
  readonly fields = new Map<string, string>();
  readonly attributes = new Map<string, string>();
  children: DraftPageElement[] = [];
  hidden = false;
  open = false;
  value = "";

  readonly tag: string;
  textContent: string;

  constructor(tag: string, textContent = "") {
    super();
    this.tag = tag;
    this.textContent = textContent;
  }
  append(...children: DraftPageElement[]) { this.children.push(...children); }
  replaceChildren(...children: DraftPageElement[]) { this.children = children; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  reset() { this.fields.clear(); }
}

function draftPageBatch(owner = "implementer") {
  return {
    owner, batchId: randomUUID(), revision: "a".repeat(40),
    tickets: [
      { ...draftTicket("BASE"), criteria: [{ id: "1", text: "验收前置工单" }] },
      { ...draftTicket("REVIEW", ["BASE"]), criteria: [{ id: "2", text: "核对输出" }, { id: "3", text: "核对记录" }] },
    ],
  };
}

const draftPageRows = [
  { id: "BASE", status: "awaiting-approval", waitingOn: [] },
  { id: "REVIEW", status: "needs-evidence", waitingOn: ["BASE"] },
];

function draftPageReceipt(batch: ReturnType<typeof draftPageBatch>, tickets: unknown = draftPageRows) {
  return { owner: batch.owner, batchId: batch.batchId, tickets };
}

async function draftPage(t: TestContext) {
  const panel = new DraftPageElement("details");
  const save = new DraftPageElement("form");
  const query = new DraftPageElement("form");
  const feedback = new DraftPageElement("p");
  const result = new DraftPageElement("div");
  const selectors = new Map([
    ["#ticket-drafts", panel], ["#save-ticket-drafts", save], ["#query-ticket-draft", query],
    ["#ticket-draft-feedback", feedback], ["#ticket-draft-result", result],
  ]);
  const globals = {
    document: { querySelector: (selector: string) => selectors.get(selector) },
    FormData: class {
      readonly form: DraftPageElement;

      constructor(form: DraftPageElement) {
        this.form = form;
      }
      get(name: string) { return this.form.fields.get(name) ?? null; }
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  let requestId = 0;
  const requests: {
    id: number; path: string; options: RequestInit | undefined; resolve: (response: Response) => void;
  }[] = [];
  t.mock.method(globalThis, "fetch", (path: Parameters<typeof fetch>[0], options?: RequestInit) =>
    new Promise<Response>(resolve => {
      requests.push({ id: requestId, path: String(path), options, resolve });
    }));
  const state = { member: undefined as { id: "implementer"; login: string } | undefined, memberReadState: "ready" };
  const rejections: number[] = [];
  let refreshes = 0;
  const { createTicketDraftView } = await import(new URL("../../src/workbench/public/ticket-drafts/view.mjs", import.meta.url).href);
  const view = createTicketDraftView((tag: string, _className?: string, text?: string) => new DraftPageElement(tag, text), {
    state,
    nextRequest: () => ++requestId,
    rejectAuthentication(id: number) {
      rejections.push(id);
      state.member = undefined;
      view.clear();
    },
    async refresh() {
      refreshes += 1;
      view.render();
    },
  });

  function selectMember(login: string) {
    state.member = { id: "implementer", login };
    view.update({ ticketDraftsEnabled: true });
    view.render();
  }

  function act(element: DraftPageElement, type = "click") {
    element.dispatchEvent(new Event(type, { cancelable: true }));
    const pending = requests.shift();
    assert.ok(pending);
    return {
      id: pending.id, path: pending.path, options: pending.options,
      async reply(data: unknown, status = 200) {
        pending.resolve(Response.json(data, { status }));
        await delay(0);
      },
    };
  }

  async function show(batch: ReturnType<typeof draftPageBatch>) {
    save.fields.set("batch", JSON.stringify({ revision: batch.revision, tickets: batch.tickets.map(ticket => ({
      ...ticket, criteria: ticket.criteria.map(criterion => criterion.text),
    })) }));
    const pending = act(save, "submit");
    assert.equal(pending.path, draftRoute);
    await pending.reply(batch);
    assert.equal(panel.hidden, false);
    assert.equal(result.children.length, 2);
  }

  function row(id: string) {
    const item = result.children[1]?.children.find(child => child.children[0]?.textContent === id);
    const controls = item?.children.find(child => child.tag === "section");
    assert.ok(controls);
    const [progress, details, approve, reload] = controls.children;
    const review = details?.children.at(-1);
    assert.ok(progress && details && approve && reload && review);
    const evidence = details.children.filter(child => child.tag === "fieldset").flatMap(group =>
      group.children.flatMap(child => child.children.filter(field => field.tag === "textarea")));
    return { progress, details, approve, reload, review, evidence };
  }

  function snapshot() {
    return ["BASE", "REVIEW"].map(id => {
      const { progress, details, approve, evidence } = row(id);
      return { text: progress.textContent, evidence: evidence.map(field => field.value),
        evidenceHidden: details.hidden, approveHidden: approve.hidden };
    });
  }
  selectMember("implementer");
  return { panel, feedback, result, rejections, refreshCount: () => refreshes, selectMember, act, show, row, snapshot };
}

test("AC-6 页面显示拒绝原因及目标工单状态，保留各项依据并可修正重试", async t => {
  const page = await draftPage(t);
  const batch = draftPageBatch();
  await page.show(batch);
  await page.act(page.row("BASE").reload).reply(draftPageReceipt(batch));
  const target = page.row("REVIEW");
  target.details.open = true;
  const values = ["运行核验", "输出相符", "查看记录", "记录完整"];
  target.evidence.forEach((field, index) => { field.value = values[index] ?? ""; });
  const [previousBase] = page.snapshot();
  assert.equal(previousBase?.text, "待授权");
  const reason = "第二项依据需要指明记录位置。";
  const rejected = page.act(target.review);
  assert.equal(rejected.path, `${draftRoute}/${batch.batchId}/intake`);
  assert.equal(rejected.options?.method, "POST");
  await rejected.reply({ ...draftPageReceipt(batch, [
    { id: "BASE", status: "ready", waitingOn: [] },
    { id: "REVIEW", status: "needs-evidence", waitingOn: ["BASE"], problem: reason },
  ]), error: reason }, 422);
  assert.equal(page.feedback.textContent, reason);
  assert.equal(target.progress.textContent, `待补证或复核 · 前置：BASE · ${reason}`);
  assert.deepEqual(page.snapshot()[0], previousBase);
  assert.deepEqual(page.row("REVIEW").evidence.map(field => field.value), values);
  assert.equal(target.details.open, true);
  assert.equal(target.review.hidden, false);
  assert.equal(target.approve.hidden, true);

  const procedure = page.row("REVIEW").evidence[2];
  assert.ok(procedure);
  procedure.value = "查看运行目录中的记录";
  const retry = page.act(target.review);
  assert.deepEqual(JSON.parse(String(retry.options?.body)), { action: "review", ticket: "REVIEW", evidence: [
    { criterion: "2", procedure: values[0], expected: values[1] },
    { criterion: "3", procedure: procedure.value, expected: values[3] },
  ] });
  await retry.reply(draftPageReceipt(batch, [
    { id: "BASE", status: "ready", waitingOn: [] },
    { id: "REVIEW", status: "awaiting-approval", waitingOn: [] },
  ]));
  assert.equal(page.feedback.textContent, "已更新工单复核。");
  assert.equal(page.row("BASE").progress.textContent, "产物已就绪");
  assert.equal(target.progress.textContent, "待授权");
  assert.equal(target.approve.hidden, false);
});

test("AC-6 页面收到不完整或无效的放行回执时保留各行状态和依据", async t => {
  const page = await draftPage(t);
  const batch = draftPageBatch();
  await page.show(batch);
  await page.act(page.row("BASE").reload).reply(draftPageReceipt(batch));
  const target = page.row("REVIEW");
  const evidence = target.evidence[0];
  assert.ok(evidence);
  evidence.value = "保留这段依据";
  const before = page.snapshot();
  const changedBase = { id: "BASE", status: "failed", waitingOn: [] };
  const changedTarget = { id: "REVIEW", status: "ready", waitingOn: [] };
  const complete = draftPageReceipt(batch, [changedBase, changedTarget]);
  for (const [status, payload] of [
    [422, { ...complete, tickets: [changedBase], error: "缺少目标工单" }],
    [422, { ...complete, tickets: [{ id: "BASE", status: "failed" }, changedTarget], error: "前置状态不完整" }],
    [200, { ...complete, batchId: randomUUID() }],
    [200, { batchId: batch.batchId, tickets: complete.tickets }],
  ] as const) {
    await page.act(status === 200 ? target.reload : target.review).reply(payload, status);
    assert.deepEqual(page.snapshot(), before);
    assert.equal(page.feedback.textContent, "暂时无法处理工单草稿，请重试。");
    assert.deepEqual(page.rejections, []);
    assert.equal(page.refreshCount(), 0);
  }
});

test("AC-6 页面忽略新请求及成员或批次切换前的旧回执，并清理身份失效的工单", async t => {
  const page = await draftPage(t);
  const first = draftPageBatch();
  await page.show(first);
  const replaced = page.act(page.row("REVIEW").reload);
  const current = page.act(page.row("BASE").reload);
  assert.equal(replaced.options?.signal?.aborted, true);
  await current.reply(draftPageReceipt(first));
  const firstSnapshot = page.snapshot();
  await replaced.reply({ ...draftPageReceipt(first), owner: "second" });
  assert.deepEqual(page.snapshot(), firstSnapshot);
  assert.deepEqual(page.rejections, []);

  const previousBatch = page.act(page.row("REVIEW").reload);
  const nextBatch = draftPageBatch();
  await page.show(nextBatch);
  const nextSnapshot = page.snapshot();
  await previousBatch.reply(draftPageReceipt(first));
  assert.deepEqual(page.snapshot(), nextSnapshot);
  assert.ok(page.result.children[0]?.textContent.includes(nextBatch.batchId));

  const previousMember = page.act(page.row("REVIEW").reload);
  page.selectMember("second");
  assert.equal(page.result.children.length, 0);
  const second = draftPageBatch("second");
  await page.show(second);
  const secondSnapshot = page.snapshot();
  await previousMember.reply({ error: "会话已失效" }, 401);
  assert.deepEqual(page.snapshot(), secondSnapshot);
  assert.deepEqual(page.rejections, []);
  assert.equal(page.refreshCount(), 0);

  const mismatch = page.act(page.row("REVIEW").reload);
  await mismatch.reply({ ...draftPageReceipt(second), owner: first.owner });
  assert.deepEqual(page.rejections, [mismatch.id]);
  assert.equal(page.refreshCount(), 1);
  assert.equal(page.panel.hidden, true);
  assert.equal(page.result.children.length, 0);

  for (const status of [401, 403]) {
    page.selectMember("second");
    await page.show(second);
    const expired = page.act(page.row("REVIEW").reload);
    await expired.reply({ error: "会话不可用" }, status);
    assert.equal(page.rejections.at(-1), expired.id);
    assert.equal(page.panel.hidden, true);
    assert.equal(page.result.children.length, 0);
  }
  assert.equal(page.refreshCount(), 3);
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
