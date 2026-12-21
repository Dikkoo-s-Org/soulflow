import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import { workbenchLoopback } from "../../src/config/runtime.mts";
import { createWorkbenchRequestHandler } from "../../src/workbench/http/router.mts";
import { createMembers } from "../../src/workbench/members.mts";
import { createGitHubSelector } from "../../src/planning/github-selection.mts";
import type { IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import type { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { openActivityStore } from "../../src/audit/store.mts";
import { scrubAuditText } from "../../src/audit/redaction.mts";
import { storedFlowField } from "../../src/planning/conversation/checkpoint.mts";
import { createConversationFlows, type StoredFlow } from "../../src/planning/conversation/flow.mts";
import { snapshotIssueCandidates, type ProjectEvidence } from "../../src/planning/project-context.mts";
import { createConversationDelivery } from "../../src/workbench/conversation/delivery.mts";
import { makeIssue } from "../conversation/fixtures/batch.mts";
import { start } from "./fixtures/demo.mts";

const issue592Body = [
  "开发目标：将提交按钮的文字改为确认提交。",
  "允许修改：src/button.mts",
  "依赖：无",
  "AC-1：打开提交页面并检查按钮文字 → 按钮显示确认提交",
].join("\n");
const issue592 = { ...makeIssue(42, issue592Body), title: "校正提交按钮文字", url: "https://github.com/a/b/issues/42" };
const revision592 = "a".repeat(40);

type Admission592Mode = "normal" | "missing" | "stale" | "risk" | "closed" | "volatile" | "busy"
  | "hold" | "reject" | "retry" | "unclaimed" | "claimed";

async function wait592(check: () => boolean) {
  for (let index = 0; index < 200; index += 1) {
    if (check()) return;
    await delay(10);
  }
  assert.fail("等待受理或交付状态超时");
}

async function admission592(t: TestContext, database: string, member: boolean, mode: Admission592Mode = "normal") {
  const audit = openActivityStore(database);
  const stored = audit.checkpoint<StoredFlow>("flows");
  const proposals = audit.checkpoint<IssueProposal>("github-proposals:a/b");
  const events: string[] = [];
  const order: string[] = [];
  const calls = { planning: 0, evaluation: 0, selection: 0, catalog: 0, sources: 0, review: 0, claim: 0, ready: 0 };
  const issue = mode === "risk" ? { ...issue592, body: issue592Body.replace("将提交按钮的文字改为确认提交", "修改成员权限") } : issue592;
  const candidates = snapshotIssueCandidates([issue]);
  if (mode === "stale") {
    assert.ok(candidates[0]);
    candidates[0].body = `${issue592Body}\n正文已经变化`;
  }
  const evidence: ProjectEvidence = {
    plan: { status: "read" }, github: { status: "read", repo: "a/b" },
    repository: { revision: revision592, commits: [] },
    issueCandidates: mode === "missing" || mode === "claimed" ? [] : candidates,
  };
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let available = mode !== "busy";
  let rejected = false;
  const selector = createGitHubSelector(".", { timeoutMs: 1000 }, async revision => {
    calls.catalog++;
    assert.equal(revision, revision592);
    return [{ path: "src/button.mts", size: 32 }];
  }, async () => {
    calls.selection++;
    assert.fail("完整冻结工单不应调用模型选单");
  });
  const delivery = createConversationDelivery({
    permits: () => true,
    async suggest(number) {
      order.push("suggest");
      assert.equal(number, 42);
      assert.equal(stored.load(storedFlowField)[0]?.flow.status, "ready");
      return [issue];
    },
    async claimApproved() {
      calls.claim++;
      assert.fail("未经批准不得认领或派发");
    },
  }, proposals, selector, async () => {
    calls.review++;
    order.push("review");
    // 用独立复核失败固定停止位置，不能用测试替身伪造批准回执。
    throw Error("测试复核未批准");
  }, async (revision, paths) => {
    calls.sources++;
    order.push("sources");
    assert.equal(revision, revision592);
    assert.deepEqual(paths, ["src/button.mts"]);
    return { "src/button.mts": "export const label = '提交';" };
  }, undefined, { repo: "a/b" });
  const service: ReturnType<typeof createConversationFlows> = createConversationFlows(async flow => {
    calls.planning++;
    if (service.managesAdmission(flow.id)) {
      const attempt = service.claimAdmission(flow.id);
      assert.ok(attempt);
      if (mode !== "claimed") assert.ok(service.confirmAdmissionStart(flow.id, attempt));
    }
    return "interrupted";
  }, 1, audit.record, async () => {
    if (mode === "hold") await gate;
    return { evidence: structuredClone(evidence), planText: "固定项目计划" };
  }, mode === "volatile" ? undefined : {
    load: stored.load,
    save(id, value, event) {
      if (mode === "reject" && !rejected && event?.kind === "request.submitted") {
        rejected = true;
        return false;
      }
      if (value.flow.status === "ready") {
        calls.ready++;
        if (mode === "unclaimed" || (mode === "retry" && calls.ready === 1)) return false;
      }
      // 模拟进程在领取落库之后、最终中断回执落库之前退出。
      if (mode === "claimed" && value.flow.status === "interrupted") return false;
      const saved = stored.save(id, value, event);
      if (saved && event) events.push(event.kind);
      if (saved && value.flow.status === "ready") order.push("ready");
      return saved;
    },
  }, delivery.begin, undefined, {
    async readSources() { calls.evaluation++; return {}; },
    async evaluate() { calls.evaluation++; assert.fail("直接整理不得调用调研评价"); },
  });
  service.reopenReady();
  const canBegin = () => available;
  if (mode !== "closed" && mode !== "volatile") service.openQueue(canBegin);
  const keys = { implementer: randomUUID(), reviewer: randomUUID(), personal: randomUUID() };
  const memberFor = member ? createMembers({ ...keys, additionalImplementers: { personal: keys.personal } }) : undefined;
  const server = createServer();
  // 只替换外围执行器和快照装配，HTTP 身份、输入、路由、受理、检查点及交付均使用正式实现。
  const options = {
    address: workbenchLoopback, getAddress: () => server.address(), memberFor, audit,
    inputLimits: { promptMaxLength: 4096, answerMaxLength: 4096 }, codexLimit: 1,
    codex: { canBegin }, flows: service, snapshot: () => ({ flows: service.list() }),
    issuePlanning: delivery,
  } as unknown as Parameters<typeof createWorkbenchRequestHandler>[0];
  server.on("request", createWorkbenchRequestHandler(options));
  await new Promise<void>(resolve => server.listen(0, workbenchLoopback, resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://${workbenchLoopback}:${address.port}`;
  async function post(body: object, login: keyof typeof keys = "implementer") {
    const headers = new Headers({ origin, "content-type": "application/json" });
    if (member) headers.set("Authorization", `Basic ${Buffer.from(`${login}:${keys[login]}`).toString("base64")}`);
    const response = await fetch(`${origin}/api/workflows`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    service.closeQueue();
    release();
    await service.settled();
    await delivery.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    audit.close();
  }
  t.after(close);
  return { post, service, calls, events, order, close, release,
    setAvailable(value: boolean) { available = value; service.wakeQueued(); },
    rows: () => stored.load(storedFlowField), proposals: () => proposals.load() };
}

async function database592(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "souflow-admission-592-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "audit.sqlite");
}

for (const member of [false, true]) {
  test(`[AC-1] [Issue #592] ${member ? "成员正式受理" : "个人仅提交原文"}直接复用冻结工单并在重启后保留交付记录`, async t => {
    const database = await database592(t);
    const server = await admission592(t, database, member);
    const requestId = randomUUID();
    const response = await server.post({ prompt: "开发 #42", ...(member ? { requestId } : {}) });
    assert.equal(response.status, member ? 202 : 200);
    const { flowId } = response.body;
    assert.equal(typeof flowId, "string");
    if (member) assert.deepEqual(response.body, { flowId, status: "queued" });
    else {
      assert.deepEqual(response.body.flows.map((flow: { id: string }) => flow.id), [flowId]);
      assert.equal(Object.hasOwn(response.body, "requestId"), false);
      assert.equal(Object.hasOwn(response.body.flows[0], "admission"), false);
    }
    await server.service.settled();
    assert.equal(server.calls.planning, 0, "旧 begin 路径会错误启动模型规划");
    const row = server.rows().find(item => item.flow.id === flowId);
    assert.ok(row?.admission);
    assert.equal(row.flow.status, "ready");
    assert.equal(row.flow.prompt, "开发 #42");
    assert.equal(row.flow.requestedBy, member ? "implementer" : "personal");
    assert.equal(row.admission.memberId, row.flow.requestedBy);
    assert.equal(row.admission.attempt, undefined);
    assert.equal(row.flow.discoveredIssue, undefined);
    if (member) assert.equal(row.admission.requestId, requestId);
    else {
      assert.match(row.admission.requestId, /^[a-f0-9-]{36}$/);
      assert.equal(JSON.stringify(response.body).includes(row.admission.requestId), false);
    }
    assert.equal(row.flow.direct?.issue, 42);
    assert.equal(row.flow.direct?.revision, revision592);
    assert.equal(row.flow.direct?.issueRevision, snapshotIssueCandidates([issue592])[0]?.revision);
    assert.deepEqual(row.flow.direct?.material?.paths, ["src/button.mts"]);
    assert.deepEqual(row.flow.direct?.material?.dependencies, []);
    const validation = [{ criterion: "AC-1", procedure: "打开提交页面并检查按钮文字", expected: "按钮显示确认提交" }];
    assert.deepEqual(row.flow.direct?.material?.validation, validation);
    const artifacts = row.flow.outputs.flatMap(output => output.artifacts);
    assert.deepEqual(artifacts.map(item => item.kind), ["requirements", "development-plan"]);
    assert.deepEqual(artifacts.map(item => item.acceptanceIds), [["AC-1"], ["AC-1"]]);
    assert.equal(artifacts[1]?.sections[0]?.text, issue592Body);
    assert.deepEqual(server.events, ["request.submitted", "flow.finished"]);
    await wait592(() => server.proposals().some(item => ["blocked", "uncertain"].includes(item.status)));
    assert.equal(server.calls.evaluation, 0);
    assert.equal(server.calls.selection, 0);
    assert.equal(server.calls.catalog, 1);
    assert.equal(server.calls.sources, 1);
    assert.ok(server.calls.review > 0);
    assert.equal(server.calls.claim, 0);
    assert.deepEqual(server.order.slice(0, 4), ["ready", "suggest", "sources", "review"]);
    const saved = server.proposals();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.flowId, flowId);
    assert.equal(saved[0]?.approvedAt, undefined);
    assert.equal(saved[0]?.items[0]?.number, 42);
    assert.equal(saved[0]?.items[0]?.issueText, issue592Body);
    assert.deepEqual(saved[0]?.items[0]?.files, ["src/button.mts"]);
    assert.deepEqual(saved[0]?.items[0]?.validation, validation);
    await server.close();
    const restored = await admission592(t, database, member);
    await delay(0);
    assert.deepEqual(restored.rows().find(item => item.flow.id === flowId), row);
    assert.deepEqual(restored.proposals(), saved);
    assert.deepEqual(restored.order, []);
    assert.equal(restored.calls.planning + restored.calls.evaluation + restored.calls.selection + restored.calls.claim, 0);
  });
}

for (const mode of ["missing", "stale", "risk", "extra", "closed", "volatile"] as const) {
  test(`[AC-2] [Issue #592] ${mode} 保留原规划或阻断规则`, async t => {
    const server = await admission592(t, await database592(t), false, mode === "extra" ? "normal" : mode);
    const prompt = mode === "extra" ? "开发 #42，保留原按钮布局" : "开发 #42";
    const response = await server.post({ prompt });
    assert.equal(response.status, 200);
    await server.service.settled();
    const flow = server.service.list().find(item => item.id === response.body.flowId);
    assert.ok(flow);
    assert.equal(flow.prompt, prompt);
    if (mode === "stale") {
      assert.ok(flow.direct?.blocked);
      assert.equal(server.calls.planning, 0);
      assert.equal(server.proposals()[0]?.status, "blocked");
    } else {
      assert.equal(flow.direct, undefined);
      assert.equal(server.calls.planning, 1);
      assert.equal(flow.status, "interrupted");
    }
    if (mode === "closed" || mode === "volatile") assert.equal(server.rows()[0]?.admission, undefined);
    else assert.ok(server.rows()[0]?.admission);
    assert.equal(server.calls.selection + server.calls.sources + server.calls.review + server.calls.claim, 0);
  });
}

test("[AC-2] [Issue #592] 显式标识、成员身份和普通请求保持原契约", async t => {
  const personal = await admission592(t, await database592(t), false);
  assert.equal((await personal.post({ prompt: "开发 #42", requestId: randomUUID() })).status, 403);
  assert.equal((await personal.post({ prompt: "开发 #42", requestId: "invalid" })).status, 422);
  assert.equal((await personal.post({ prompt: "\uD800" })).status, 422);
  assert.equal(personal.rows().length, 0);
  for (const body of [{ prompt: "普通需求" }, { prompt: "开发 #42", extra: true }, { prompt: "    开发 #42" }]) {
    const response = await personal.post(body);
    assert.equal(response.status, 200);
    await personal.service.settled();
    const row = personal.rows().find(item => item.flow.id === response.body.flowId);
    assert.ok(row);
    assert.equal(row.admission, undefined);
    assert.equal(row.flow.prompt, body.prompt);
  }
  const members = await admission592(t, await database592(t), true);
  const plain = await members.post({ prompt: "开发 #42" }, "personal");
  assert.equal(plain.status, 200);
  await members.service.settled();
  assert.equal(members.rows()[0]?.flow.requestedBy, "personal");
  assert.equal(members.rows()[0]?.admission, undefined);
  assert.equal(members.calls.planning, 1);
  assert.equal((await members.post({ prompt: "开发 #42" }, "reviewer")).status, 403);
  members.setAvailable(false);
  const requestId = randomUUID();
  const submit = (prompt: string) => members.post({ prompt, requestId });
  const queued = await submit("开发 #42");
  assert.equal(queued.status, 202);
  assert.equal(queued.body.status, "queued");
  assert.deepEqual(await submit("开发 #42"), queued);
  assert.equal((await submit("开发 #43")).status, 409);
  assert.equal(members.rows().length, 2);
  assert.equal(members.calls.claim, 0);
});

test("[AC-2] [Issue #592] 满载拒绝且并发请求只能取得最后一个名额，结束后释放", async t => {
  const server = await admission592(t, await database592(t), false, "hold");
  server.setAvailable(false);
  assert.equal((await server.post({ prompt: "开发 #42" })).status, 409);
  assert.equal(server.rows().length, 0);
  server.setAvailable(true);
  const submit = () => server.post({ prompt: "开发 #42" });
  const results = await Promise.all([submit(), submit(), submit()]);
  assert.deepEqual(results.map(item => item.status).sort(), [200, 409, 409]);
  assert.equal(server.rows().length, 1);
  assert.equal(server.rows()[0]?.flow.id, results.find(item => item.status === 200)?.body.flowId);
  assert.equal((await server.post({ prompt: "普通需求" })).status, 409);
  server.release();
  await server.service.settled();
  assert.equal((await submit()).status, 200);
  await server.service.settled();
  assert.equal(server.rows().length, 2);
  assert.equal(new Set(server.rows().map(row => row.admission?.requestId)).size, 2);
  assert.equal(server.calls.planning + server.calls.claim, 0);
});

test("[AC-2] [Issue #592] 同步预留先于队列微任务，启动不重复计数，关闭和重置释放预留", async t => {
  const server = await admission592(t, await database592(t), false, "hold");
  const { service } = server;
  const submit = () => service.admitPersonal("开发 #42", "personal");
  assert.equal(submit()?.status, 202);
  assert.equal(submit()?.status, 409);
  assert.equal(service.begin("普通需求", "personal"), undefined);
  assert.equal(service.list().length, 1);
  service.closeQueue();
  assert.equal(submit(), undefined);
  service.reset();
  service.openQueue(() => true);
  assert.equal(submit()?.status, 202);
  service.reset();
  assert.equal(submit()?.status, 202);
  await delay(0);
  const flow = service.list()[0];
  assert.ok(flow && service.managesAdmission(flow.id));
  assert.equal(submit()?.status, 409);
  server.release();
  await service.settled();
  assert.equal(flow.status, "ready");
  assert.equal(submit()?.status, 202);
});

test("[AC-2] [Issue #592] 受理保存失败返回 503，不回退启动且下一次可受理", async t => {
  const server = await admission592(t, await database592(t), false, "reject");
  assert.equal((await server.post({ prompt: "开发 #42" })).status, 503);
  await delay(0);
  assert.deepEqual(server.rows(), []);
  assert.deepEqual(server.service.list(), []);
  assert.deepEqual(server.events, []);
  assert.deepEqual(server.order, []);
  assert.equal(server.calls.planning + server.calls.claim, 0);
  assert.equal((await server.post({ prompt: "开发 #42" })).status, 200);
  await server.service.settled();
  assert.equal(server.rows()[0]?.flow.status, "ready");
});

test("[AC-2] [Issue #592] 就绪保存失败先重试，成功前禁止交付", async t => {
  const server = await admission592(t, await database592(t), false, "retry");
  const response = await server.post({ prompt: "开发 #42" });
  assert.equal(response.status, 200);
  await wait592(() => server.calls.ready >= 1);
  assert.equal(server.rows()[0]?.flow.status, "queued");
  assert.deepEqual(server.order, []);
  assert.deepEqual(server.proposals(), []);
  await wait592(() => server.calls.ready === 2 && server.calls.review > 0);
  assert.equal(server.rows()[0]?.flow.id, response.body.flowId);
  assert.equal(server.rows()[0]?.flow.status, "ready");
  assert.deepEqual(server.events, ["request.submitted", "flow.finished"]);
  assert.deepEqual(server.order.slice(0, 2), ["ready", "suggest"]);
  assert.equal(server.calls.planning + server.calls.claim, 0);
});

for (const mode of ["unclaimed", "claimed"] as const) {
  test(`[AC-2] [Issue #592] ${mode} 重启只推进未领取请求，保留原尝试及中断回执`, async t => {
    const database = await database592(t);
    const server = await admission592(t, database, false, mode);
    const response = await server.post({ prompt: "开发 #42" });
    assert.equal(response.status, 200);
    await server.service.settled();
    const before = server.rows()[0];
    assert.ok(before?.admission);
    assert.equal(before.flow.id, response.body.flowId);
    assert.equal(before.flow.status, mode === "claimed" ? "running" : "queued");
    assert.equal(!!before.admission.attempt, mode === "claimed");
    assert.deepEqual(server.order, []);
    await server.close();
    const restored = await admission592(t, database, false);
    await delay(0);
    await restored.service.settled();
    const after = restored.rows()[0];
    assert.ok(after?.admission);
    assert.equal(after.flow.id, before.flow.id);
    assert.equal(after.admission.requestId, before.admission.requestId);
    if (mode === "claimed") {
      assert.equal(after.flow.status, "interrupted");
      assert.deepEqual(after.admission.attempt, before.admission.attempt);
      assert.equal(after.admission.attempt?.started, false);
      assert.deepEqual(restored.events, ["flow.finished"]);
      const interrupted = restored.service.list()[0];
      assert.ok(interrupted);
      assert.equal(restored.service.resume(interrupted, "personal"), 409);
      assert.deepEqual(restored.proposals(), []);
    } else {
      assert.equal(after.flow.status, "ready");
      assert.equal(after.admission.attempt, undefined);
      assert.deepEqual(restored.order.slice(0, 2), ["ready", "suggest"]);
      assert.equal(restored.proposals().length, 1);
    }
    assert.equal(restored.calls.planning + restored.calls.selection + restored.calls.claim, 0);
  });
}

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
