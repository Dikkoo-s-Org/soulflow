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
  | "hold" | "reject" | "retry" | "unclaimed" | "claimed" | "unsaved";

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
  const starts: string[] = [];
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
      assert.equal(service.planningStarted(flow.id), false);
      if (mode !== "claimed") assert.ok(service.confirmAdmissionStart(flow.id, attempt));
      assert.equal(service.planningStarted(flow.id), mode !== "claimed");
    }
    return "interrupted";
  }, 1, audit.record, async flow => {
    starts.push(flow.id);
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
      if ((mode === "claimed" || mode === "unsaved") && value.flow.status === "interrupted") return false;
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
  async function request(path: string, body?: object, login: keyof typeof keys | null = "implementer") {
    const headers = new Headers({ origin, "content-type": "application/json" });
    if (member && login !== null) headers.set("Authorization", `Basic ${Buffer.from(`${login}:${keys[login]}`).toString("base64")}`);
    const response = await fetch(`${origin}${path}`, {
      headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  }
  const post = (body: object, login?: keyof typeof keys | null) => request("/api/workflows", body, login);
  const snapshot = () => request("/api/decisions");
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
  return { post, snapshot, service, calls, events, order, starts, close, release,
    setAvailable(value: boolean) { available = value; service.wakeQueued(); },
    rows: () => stored.load(storedFlowField), proposals: () => proposals.load() };
}

async function database592(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "souflow-admission-592-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "audit.sqlite");
}

for (const member of [false, true]) for (const explicit of [false, true]) {
  test(`[AC-1] [Issue #594] ${member ? "实施成员" : "个人"}${explicit ? "显式标识" : "仅提交原文"}满载排队后复用冻结工单并保留交付记录`, async t => {
    const database = await database592(t);
    const server = await admission592(t, database, member);
    const requestId = randomUUID();
    server.setAvailable(false);
    const input = { prompt: "开发 #42", ...(explicit ? { requestId } : {}) };
    const response = await server.post(input);
    assert.equal(response.status, explicit ? 202 : 200);
    assert.equal(server.rows().length, 1);
    assert.equal(server.rows()[0]?.flow.status, "queued");
    assert.deepEqual(server.starts, []);
    assert.deepEqual(server.events, ["request.submitted"]);
    assert.deepEqual(server.proposals(), []);
    const { flowId } = response.body;
    assert.equal(typeof flowId, "string");
    if (explicit) {
      assert.deepEqual(response.body, { flowId, status: "queued" });
      assert.deepEqual(await server.post(input), response);
      assert.equal((await server.post({ prompt: "开发 #43", requestId })).status, 409);
    } else {
      assert.equal(response.body.workflowAdmission, true);
      assert.deepEqual(response.body.flows.map((flow: { id: string }) => flow.id), [flowId]);
      assert.equal(Object.hasOwn(response.body, "requestId"), false);
      assert.equal(Object.hasOwn(response.body.flows[0], "admission"), false);
    }
    assert.equal(server.rows().length, 1);
    server.setAvailable(true);
    await wait592(() => server.calls.ready === 1);
    await server.service.settled();
    assert.deepEqual(server.starts, [flowId]);
    assert.equal(server.calls.planning, 0, "旧 begin 路径会错误启动模型规划");
    const row = server.rows().find(item => item.flow.id === flowId);
    assert.ok(row?.admission);
    assert.equal(row.flow.status, "ready");
    assert.equal(row.flow.prompt, "开发 #42");
    assert.equal(row.flow.requestedBy, member ? "implementer" : "personal");
    assert.equal(row.admission.memberId, row.flow.requestedBy);
    assert.equal(row.admission.attempt, undefined);
    assert.equal(row.flow.discoveredIssue, undefined);
    if (explicit) assert.equal(row.admission.requestId, requestId);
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
    assert.deepEqual(saved[0]?.items[0]?.dependsOn, []);
    assert.deepEqual(saved[0]?.items[0]?.criteria, ["AC-1"]);
    if (explicit) {
      assert.deepEqual(await server.post(input), { status: 202, body: { flowId, status: "ready" } });
      assert.deepEqual(server.starts, [flowId]);
      assert.deepEqual(server.events, ["request.submitted", "flow.finished"]);
      assert.deepEqual(server.proposals(), saved);
    }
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
  test(`[AC-2] [Issue #594] ${mode} 保留原规划、阻断及兼容受理规则`, async t => {
    const server = await admission592(t, await database592(t), false, mode === "extra" ? "normal" : mode);
    const prompt = mode === "extra" ? "开发 #42，保留原按钮布局" : "开发 #42";
    const compatible = mode === "closed" || mode === "volatile";
    const snapshot = await server.snapshot();
    assert.equal(snapshot.status, 200);
    assert.equal(Object.hasOwn(snapshot.body, "workflowAdmission"), !compatible);
    if (compatible) {
      assert.equal((await server.post({ prompt, requestId: randomUUID() })).status, 403);
      assert.equal(server.rows().length, 0);
    } else assert.equal(snapshot.body.workflowAdmission, true);
    const response = await server.post({ prompt });
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response.body, "workflowAdmission"), !compatible);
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

test("[AC-2] [Issue #594] 非法标识和未授权身份不受理，登录名 personal 仍按实施成员处理", async t => {
  const personal = await admission592(t, await database592(t), false);
  assert.equal((await personal.post({ prompt: "开发 #42", requestId: "invalid" })).status, 422);
  assert.equal((await personal.post({ prompt: "\uD800" })).status, 422);
  for (const requestId of [null, "", 42, false, {}, []]) {
    assert.equal((await personal.post({ prompt: "普通需求", requestId })).status, 422);
  }
  assert.equal(personal.rows().length, 0);
  assert.deepEqual(personal.starts, []);
  for (const body of [{ prompt: "普通需求" }, { prompt: "开发 #42", extra: true }, { prompt: "    开发 #42" }]) {
    const response = await personal.post(body);
    assert.equal(response.status, 200);
    await personal.service.settled();
    const row = personal.rows().find(item => item.flow.id === response.body.flowId);
    assert.ok(row);
    assert.equal(row.admission?.memberId, "personal");
    assert.equal(row.flow.prompt, body.prompt);
    assert.equal(response.body.workflowAdmission, true);
  }
  const members = await admission592(t, await database592(t), true);
  assert.equal((await members.post({ prompt: "开发 #42" }, null)).status, 401);
  assert.equal((await members.post({ prompt: "普通需求", requestId: randomUUID() }, "reviewer")).status, 403);
  assert.equal((await members.post({ prompt: "普通需求", requestId: "invalid" }, "personal")).status, 422);
  assert.equal(members.rows().length, 0);
  assert.deepEqual(members.starts, []);
  const plain = await members.post({ prompt: "开发 #42" }, "personal");
  assert.equal(plain.status, 200);
  await members.service.settled();
  assert.equal(members.rows()[0]?.flow.requestedBy, "personal");
  assert.equal(members.rows()[0]?.admission?.memberId, "personal");
  assert.equal(members.rows()[0]?.flow.direct?.issue, 42);
  assert.equal(members.calls.planning, 0);
  assert.equal((await members.post({ prompt: "开发 #42" }, "reviewer")).status, 403);
  members.setAvailable(false);
  const requestId = randomUUID();
  const submit = (prompt: string) => members.post({ prompt, requestId });
  const queued = await submit("开发 #42");
  assert.equal(queued.status, 202);
  assert.equal(queued.body.status, "queued");
  assert.deepEqual(await submit("开发 #42"), queued);
  assert.equal((await submit("开发 #43")).status, 409);
  const other = await members.post({ prompt: "开发 #42", requestId }, "personal");
  assert.equal(other.status, 202);
  assert.notEqual(other.body.flowId, queued.body.flowId);
  assert.deepEqual(await members.post({ prompt: "开发 #42", requestId }, "personal"), other);
  assert.equal(members.rows().length, 3);
  assert.equal(members.rows().find(row => row.flow.id === other.body.flowId)?.admission?.memberId, "personal");
  assert.equal(members.rows().find(row => row.flow.id === queued.body.flowId)?.admission?.memberId, "implementer");
  assert.equal(members.calls.claim, 0);
});

for (const member of [false, true]) test(`[AC-1] [Issue #594] ${member ? "实施成员" : "个人"}普通需求满载受理、幂等重放及单槽顺序启动`, async t => {
  const server = await admission592(t, await database592(t), member, "hold");
  server.setAvailable(false);
  const prompt = "  普通需求\n保留原文  ";
  const requestId = randomUUID();
  const input = { prompt, requestId };
  const [first, replay] = await Promise.all([server.post(input), server.post(input)]);
  assert.equal(first.status, 202);
  assert.deepEqual(first.body, { flowId: first.body.flowId, status: "queued" });
  assert.deepEqual(replay, first);
  assert.equal((await server.post({ prompt: prompt.trim(), requestId })).status, 409);
  assert.equal(server.rows().length, 1);
  assert.equal(server.rows()[0]?.flow.prompt, prompt);
  assert.equal(server.rows()[0]?.admission?.requestId, requestId);
  assert.equal(server.rows()[0]?.admission?.memberId, member ? "implementer" : "personal");
  const legacy = await server.post({ prompt });
  const repeated = await server.post({ prompt });
  const ids = [first.body.flowId, legacy.body.flowId, repeated.body.flowId];
  assert.equal(new Set(ids).size, 3);
  const rows = server.rows();
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(row => row.admission?.requestId)).size, 3);
  for (const response of [legacy, repeated]) {
    assert.equal(response.status, 200);
    assert.equal(response.body.workflowAdmission, true);
    const row = rows.find(item => item.flow.id === response.body.flowId);
    assert.ok(row?.admission);
    assert.match(row.admission.requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.equal(row.flow.prompt, prompt);
    assert.equal(row.flow.status, "queued");
    assert.equal(JSON.stringify(response.body).includes(row.admission.requestId), false);
    assert.equal(Object.hasOwn(response.body, "requestId"), false);
  }
  assert.deepEqual(server.starts, []);
  assert.equal(server.calls.planning, 0);
  assert.equal((await server.snapshot()).body.workflowAdmission, true);
  server.setAvailable(true);
  await wait592(() => server.starts.length > 0);
  assert.deepEqual(server.starts, [first.body.flowId]);
  assert.deepEqual(await server.post(input), first);
  assert.deepEqual(server.starts, [first.body.flowId]);
  server.release();
  await wait592(() => server.service.list().every(flow => flow.status === "interrupted"));
  await server.service.settled();
  assert.deepEqual(server.starts, ids);
  assert.equal(server.calls.planning, 3);
  assert.equal(server.events.filter(kind => kind === "request.submitted").length, 3);
  assert.equal(server.events.filter(kind => kind === "phase.started").length, 3);
  assert.deepEqual(await server.post(input), {
    status: 202, body: { flowId: first.body.flowId, status: "interrupted" },
  });
  assert.equal(server.rows().length, 3);
  assert.deepEqual(server.starts, ids);
  assert.equal(server.calls.claim, 0);
});

test("[AC-2] [Issue #594] 快照动态反映队列开放状态，兼容入口的旧记录重启后不补造标识", async t => {
  const database = await database592(t);
  const server = await admission592(t, database, true);
  const { service } = server;
  const checkAdmission = async (enabled: boolean) => {
    const snapshot = await server.snapshot();
    assert.equal(snapshot.status, 200);
    assert.equal(Object.hasOwn(snapshot.body, "workflowAdmission"), enabled);
    if (enabled) assert.equal(snapshot.body.workflowAdmission, true);
  };
  await checkAdmission(true);
  server.setAvailable(false);
  await checkAdmission(true);
  service.closeQueue();
  await checkAdmission(false);
  assert.equal((await server.post({ prompt: "旧请求" })).status, 409);
  assert.equal(server.rows().length, 0);
  server.setAvailable(true);
  const legacy = await server.post({ prompt: "旧请求" });
  assert.equal(legacy.status, 200);
  assert.equal(Object.hasOwn(legacy.body, "workflowAdmission"), false);
  await service.settled();
  const row = server.rows()[0];
  assert.ok(row);
  assert.equal(row.flow.id, legacy.body.flowId);
  assert.equal(row.flow.status, "interrupted");
  assert.equal(row.admission, undefined);
  service.openQueue(() => true);
  await checkAdmission(true);
  await server.close();
  const restored = await admission592(t, database, true);
  await delay(0);
  assert.deepEqual(restored.rows(), [row]);
  assert.deepEqual(restored.starts, []);
  const flow = restored.service.list()[0];
  assert.ok(flow);
  assert.equal(restored.service.resume(flow, "implementer"), 200);
  await restored.service.settled();
  assert.equal(restored.rows()[0]?.admission, undefined);
  assert.equal(restored.calls.planning, 1);
});

for (const explicit of [false, true]) test(`[AC-2] [Issue #594] ${explicit ? "原键重试" : "缺省标识重试"}受理保存失败不回退启动`, async t => {
  const server = await admission592(t, await database592(t), false, "reject");
  const requestId = randomUUID();
  const input = { prompt: "开发 #42", ...(explicit ? { requestId } : {}) };
  assert.equal((await server.post(input)).status, 503);
  await delay(0);
  assert.deepEqual(server.rows(), []);
  assert.deepEqual(server.service.list(), []);
  assert.deepEqual(server.events, []);
  assert.deepEqual(server.order, []);
  assert.deepEqual(server.starts, []);
  assert.deepEqual(server.proposals(), []);
  assert.equal(server.calls.planning + server.calls.claim, 0);
  const retried = await server.post(input);
  assert.equal(retried.status, explicit ? 202 : 200);
  assert.equal(server.rows().length, 1);
  assert.equal(server.rows()[0]?.flow.id, retried.body.flowId);
  if (explicit) assert.equal(server.rows()[0]?.admission?.requestId, requestId);
  await server.service.settled();
  assert.equal(server.rows()[0]?.flow.status, "ready");
});

test("[AC-2] [Issue #594] 就绪保存失败先重试，成功前禁止交付", async t => {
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

for (const mode of ["normal", "unsaved"] as const) {
  test(`[AC-2] [Issue #594] ${mode} 开工后只允许原提交人继续已保存中断回执的阶段`, async t => {
    const database = await database592(t);
    const server = await admission592(t, database, true, mode);
    const input = { prompt: "普通需求", requestId: randomUUID() };
    const { body: { flowId } } = await server.post(input);
    await server.service.settled();
    assert.equal(server.calls.planning, 1);
    const saved = server.rows()[0];
    assert.equal(saved?.flow.status, mode === "normal" ? "interrupted" : "running");
    assert.equal(saved?.admission?.attempt?.started, mode === "normal" ? undefined : true);
    await server.close();
    const restored = await admission592(t, database, true);
    const [flow] = restored.service.list();
    assert.ok(flow);
    assert.deepEqual(await restored.post(input), { status: 202, body: { flowId, status: "interrupted" } });
    assert.equal(restored.calls.planning, 0);
    assert.equal(restored.service.resume(flow, "personal"), 409);
    assert.equal(restored.service.resume(flow, "implementer"), mode === "normal" ? 200 : 409);
    assert.equal(restored.service.resume(flow, "implementer"), 409);
    await restored.service.settled();
    assert.equal(restored.calls.planning, mode === "normal" ? 1 : 0);
    assert.equal(restored.rows()[0]?.admission?.requestId, input.requestId);
  });
}

for (const mode of ["unclaimed", "claimed"] as const) {
  test(`[AC-2] [Issue #594] ${mode} 重启只推进未领取请求，保留原尝试及中断回执`, async t => {
    const database = await database592(t);
    const server = await admission592(t, database, false, mode);
    const input = { prompt: "开发 #42", requestId: randomUUID() };
    const response = await server.post(input);
    assert.equal(response.status, 202);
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
    assert.equal(after.admission.requestId, input.requestId);
    assert.deepEqual(await restored.post(input), {
      status: 202, body: { flowId: after.flow.id, status: after.flow.status },
    });
    assert.equal(restored.rows().length, 1);
    if (mode === "claimed") {
      assert.deepEqual(restored.starts, []);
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
      const expected = ["research", "requirements", "technology", "prd", "development-plan"];
      if (mode === "no-create") expected.push("ticket-drafts");
      assert.deepEqual(flow.outputs.flatMap(step => step.artifacts.map(item => item.kind)), expected);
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

test("[AC-2] [Issue #594] 演示快照省略正式受理能力并保留原提交行为", async t => {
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
  assert.equal(Object.hasOwn(snapshot, "workflowAdmission"), false);
  assert.equal((await server.post("/api/workflows", { prompt: "演示需求", requestId: randomUUID() }, server.url)).status, 403);
  const legacy = await server.post("/api/workflows", { prompt: "演示需求" }, server.url);
  assert.equal(legacy.status, 200);
  assert.equal(Object.hasOwn(await legacy.json(), "workflowAdmission"), false);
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
  const legacy = await submit("旧请求");
  const legacyBody = await legacy.json();
  await t.test("[AC-1] [Issue #594] 三个真实会话占满执行位时旧请求仍进入正式队列", async () => {
    assert.equal(legacy.status, 200);
    assert.equal(legacyBody.workflowAdmission, true);
    assert.equal(typeof legacyBody.flowId, "string");
    assert.equal(Object.hasOwn(legacyBody, "requestId"), false);
    assert.equal(legacyBody.flows.find((flow: { id: string }) => flow.id === legacyBody.flowId)?.status, "queued");
    assert.equal(attempts.length, 3);
    assert.equal((await server.post("/api/sessions", { prompt: "仍然满载" }, server.url, owner)).status, 409);
  });
  assert.deepEqual(await (await submit("合成 A", key)).json(), a);
  assert.equal((await submit("改文", key)).status, 409);
  await t.test("[AC-2] [Issue #594] 正式受理沿用成员登录和历史读取权限", async () => {
    assert.equal((await history(a.flowId)).status, 401);
    for (const login of ["reviewer", "second"] as const) {
      assert.equal((await history(a.flowId, credential(login))).status, 200);
      assert.equal((await history(legacyBody.flowId, credential(login))).status, 200);
    }
    assert.equal((await history(randomUUID(), owner)).status, 404);
  });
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
  assert.equal(snapshot.workflowAdmission, true);
  assert.deepEqual(snapshot.flows.map((flow: { id: string }) => flow.id).sort(), [a.flowId, b.flowId, legacyBody.flowId].sort());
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
  await t.test("[AC-2] [Issue #594] 重启保留未确认启动的原领取标识且不重复领取", async () => {
    const { events: interrupted } = await (await history(a.flowId, owner)).json();
    assert.ok(interrupted.some((event: { attemptId: string; details?: { reconciliation?: string } }) =>
      event.attemptId === claim.attemptId && event.details?.reconciliation === "start-unconfirmed"));
    assert.deepEqual(await (await submit("合成 A", key)).json(), { flowId: a.flowId, status: "interrupted" });
    for (let index = 0; index < 2; index += 1) {
      assert.equal((await server.post(`/api/workflows/${a.flowId}/resume`, {}, server.url, owner)).status, 409);
    }
    assert.equal(attempts.filter(attempt => attempt.flow === a.flowId).length, 1);
    await waitFor(legacyBody.flowId);
    assert.equal(attempts.filter(attempt => attempt.flow === legacyBody.flowId).length, 1);
  });
  await t.test("[AC-1] [Issue #594] 不同实施成员的同键请求相互独立，重复旧请求各自受理", async () => {
    const responseOther = await server.post("/api/workflows", { prompt: "合成 A", requestId: key }, server.url, credential("second"));
    assert.equal(responseOther.status, 202);
    assert.notEqual((await responseOther.json()).flowId, a.flowId);
    const repeated = await submit("旧请求");
    assert.equal(repeated.status, 200);
    assert.notEqual((await repeated.json()).flowId, legacyBody.flowId);
  });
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
