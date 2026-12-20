import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { openActivityStore } from "../../src/audit/store.mts";
import { scrubAuditText } from "../../src/audit/redaction.mts";
import { storedFlowField } from "../../src/planning/conversation/checkpoint.mts";
import { createConversationFlows, type StoredFlow } from "../../src/planning/conversation/flow.mts";
import { snapshotIssueCandidates, type ProjectEvidence } from "../../src/planning/project-context.mts";
import { createConversationDelivery } from "../../src/workbench/conversation/delivery.mts";
import { makeIssue } from "../conversation/fixtures/batch.mts";
import { start } from "./fixtures/demo.mts";

test("[Issue #473] [AC-1] [AC-2] 冻结工单先校验证据，计划保存后才允许唯一一次正式选单", async t => {
  const manual: Record<string, string> = { wrong: "请只推进 #2", foreign: "推进 c/d#1", link: "推进 https://github.com/c/d/issues/1" };
  manual["[AC-1] [Issue #529] 验收对照不影响正式选单与重放"] = "请实际开发。维护端补真实只调研对照、截图和耗时。";
  for (const mode of ["frozen", "changed", "missing", "no-create", "risk", "dependency", "pending", ...Object.keys(manual)]) await t.test(mode, async () => {
    const body: Record<string, string> = { risk: "修改成员权限", dependency: "依赖：#777", pending: "验收条件待定" };
    const issue = makeIssue(1, body[mode] ?? "校正按钮文案。无依赖。AC-1 显示确认提交。");
    const candidates = snapshotIssueCandidates([issue]);
    if (mode === "changed") {
      assert.ok(candidates[0]);
      candidates[0].body = "变化后的正文";
      issue.body = "变化后的正文";
    }
    const evidence: ProjectEvidence = { plan: { status: "read" }, github: { status: "read", repo: "a/b" },
      repository: { revision: "a".repeat(40), commits: [] }, issueCandidates: mode === "missing" ? [] : candidates };
    const audit = openActivityStore();
    const store = audit.checkpoint<StoredFlow>("flows");
    const unexpected = async (): Promise<never> => assert.fail("不得建单、认领或派发");
    const statuses: string[] = [];
    let selections = 0;
    const delivery = createConversationDelivery({ permits: () => true, suggest: async () => [issue], claimApproved: unexpected },
      { load: () => [], save(_id, proposal) { statuses.push(proposal.status); return true; } },
      async flow => {
        selections++;
        assert.equal(store.load(storedFlowField).find(row => row.flow.id === flow.id)?.flow.status, "ready");
        return [];
      }, unexpected, unexpected, {
        connection: () => ({ repo: "a/b", read: unexpected, assign: unexpected, account: unexpected, candidates: unexpected,
          ...(mode !== "no-create" ? { creation: { create: unexpected, findCreated: unexpected } } : {}) }),
        publish: unexpected, draft: unexpected,
      });
    const service = createConversationFlows(async (flow, phase) => {
      const id = service.claimAdmission(flow.id);
      assert.ok(id && service.confirmAdmissionStart(flow.id, id));
      const result = phase.fields.map(key => `已验证 ${key}`);
      if (phase.title === "调研") result.push(JSON.stringify({ intent: "implementation", risk: "low", dependency: "clear",
        permission: "unchanged", gap: "none", technology: "settled", basis: "issue", issue: 1, reason: "工单范围明确。" }));
      return result;
    }, 1, audit.record, async () => ({ evidence, planText: "固定项目计划" }), store, delivery.begin);
    try {
      const request = randomUUID();
      const submit = () => service.admit(manual[mode] ?? "推进工单 #1", "owner", request,
        manual[mode] ? undefined : { repo: "a/b", number: 1 });
      assert.equal(submit().status, 202);
      service.openQueue(() => true);
      await delay(0);
      await service.settled();
      service.reopenReady();
      assert.equal(submit().status, 202);
      const flow = store.load(storedFlowField)[0]?.flow;
      assert.ok(flow && flow.status === "ready");
      assert.equal(flow.planning?.route, mode === "frozen" || mode === "no-create" ? "simple" : "full");
      assert.equal(flow.outputs.flatMap(step => step.artifacts).length, mode === "frozen" ? 5 : 6);
      const blocked = mode === "changed" || mode === "missing";
      assert.deepEqual(statuses, ["selecting", blocked ? "blocked" : "empty"]);
      assert.equal(selections, blocked ? 0 : 1);
      assert.deepEqual(delivery.cards([flow], "owner"), []);
    } finally {
      service.closeQueue();
      await delivery.close();
      audit.close();
    }
  });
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
  await t.test("[AC-2] [Issue #421] 非法代理项不能占用受理键，合法替换字符可重放", async () => {
    const id = randomUUID();
    for (const invalid of ["\uD800", "\uDC00"]) assert.equal((await submit(invalid, id)).status, 422);
    const accepted = await submit("🎯\uFFFD", id);
    assert.equal(accepted.status, 202);
    assert.equal((await submit("🎯\uD800", id)).status, 422);
    assert.deepEqual(await (await submit("🎯\uFFFD", id)).json(), await accepted.json());
  });
  await t.test("[AC-2] [Issue #421] 两份脱敏后相同的请求仍按原文判定冲突", async () => {
    const id = randomUUID();
    const first = "密码=synthetic-first", other = "密码=synthetic-second";
    assert.equal(scrubAuditText(first), scrubAuditText(other));
    assert.doesNotMatch(scrubAuditText(first), /synthetic/);
    const accepted = await submit(first, id);
    assert.equal(accepted.status, 202);
    assert.equal((await submit(other, id)).status, 409);
    assert.deepEqual(await (await submit(first, id)).json(), await accepted.json());
  });
});
