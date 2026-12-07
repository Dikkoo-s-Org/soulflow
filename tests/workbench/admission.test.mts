import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { start } from "../fixtures/workbench/demo.mts";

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
