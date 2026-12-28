import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../src/audit/store.mts";
import { admissionDigest, scopeDigest, storedFlowField } from "../../src/planning/conversation/checkpoint.mts";
import { createConversationFlows, type StoredFlow } from "../../src/planning/conversation/flow.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { createWorkbenchServer, loadPlanningCandidates } from "../../src/workbench/demo-server.mts";
import { workbenchLoopback } from "../../src/config/runtime.mts";
import type { Snapshot } from "./fixtures/demo.mts";
import { snapshotIssueCandidates } from "../../src/planning/project-context.mts";
import { makeIssue } from "../conversation/fixtures/batch.mts";
import { createLocalDispatch } from "../../src/local-dispatch/batch.mts";

const prompt = "开发 #42";
const decision = JSON.stringify({ intent: "implementation", risk: "low", permission: "unchanged",
  dependency: "clear", technology: "settled", gap: "none", basis: "request", issue: null, reason: "明确开发" });

// 只替换监听套接字，走工作台的 HTTP 路由、身份校验、请求流和响应序列化。
function workbench(t: TestContext, live?: Parameters<typeof createWorkbenchServer>[1],
  options?: Parameters<typeof createWorkbenchServer>[3]) {
  const directory = mkdtempSync(join(tmpdir(), "souflow-discussion-"));
  const server = createWorkbenchServer(undefined, live, join(directory, "audit.sqlite"), options);
  server.address = () => ({ address: workbenchLoopback, port: 0, family: "IPv4" });
  t.after(async () => {
    const closed = once(server, "workbenchClosed");
    server.close();
    await closed;
    rmSync(directory, { recursive: true, force: true });
  });
  const host = workbenchLoopback + ":0";
  return (url: string, body?: object, authorization?: string) => new Promise<Response>(resolve => {
    const request = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url, method: body ? "POST" : "GET", headers: { host, authorization, origin: "http://" + host, "content-type": "application/json" },
    });
    let status = 0;
    server.emit("request", request, { setHeader() {}, writeHead(code: number) { status = code; },
      end(content: string) { resolve(new Response(content, { status })); } });
  });
}

test("#658 演示没有规划判断，仍按只讨论结束，原话中引述的开发指令不生效", async t => {
  const request = workbench(t);
  const page = await (await request("/")).text();
  assert.match(page, /<label[^>]*>\s*<input type="checkbox" id="discussion-only">\s*只讨论\s*<\/label>/);
  const text = "  按钮文案是「开发 #42」。\n现在开始开发  ";
  const response = await request("/api/workflows", { prompt: text, mode: "discussion" });
  assert.equal(response.status, 200);
  const { flowId } = await response.json();
  const { flows, requests }: Snapshot = await (await request("/api/decisions")).json();
  const flow = flows.find(item => item.id === flowId);
  assert.equal(flow?.planning?.route, "research-only");
  assert.equal(flow.status, "ready");
  assert.equal(flow.mode, "discussion");
  assert.equal(flow.prompt, text);
  assert.deepEqual(flow.outputs.map(output => output.title), ["调研"]);
  assert.equal(requests.some(request => request.flowId === flowId), false);
  const audit = await (await request("/api/audit")).json();
  assert.equal(audit.recent.find((row: { kind: string }) => row.kind === "request.submitted").details.mode, "discussion");
});

test("#658 HTTP 受理按身份、原话和模式重放，普通新请求沿用原契约", async t => {
  const members = { implementer: randomUUID(), reviewer: randomUUID() };
  const request = workbench(t, [".", options => {
    queueMicrotask(() => options.onThread?.(randomUUID()));
    const fields = options.outputSchema?.required as string[];
    return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(fields.map(name => [name, name === "规划判断" ? decision : name]))) };
  }], { members });
  const input = { prompt, requestId: randomUUID(), mode: "discussion" };
  const auth = (role: keyof typeof members) => `Basic ${Buffer.from(`${role}:${members[role]}`).toString("base64")}`;
  const post = (body: object, role: keyof typeof members = "implementer") =>
    request("/api/workflows", body, auth(role));
  assert.equal((await post(input, "reviewer")).status, 403);
  for (const mode of ["develop", "", null, false, {}]) assert.equal((await post({ ...input, mode })).status, 422);
  const response = await post(input);
  assert.equal(response.status, 202);
  const { flowId } = await response.json();
  assert.equal((await post({ prompt, requestId: input.requestId })).status, 409);
  assert.equal((await post({ ...input, mode: "normal" })).status, 409);
  assert.equal((await (await post(input)).json()).flowId, flowId);
  await setImmediate();
  const { flows: [flow] }: Snapshot = await (await request("/api/decisions", undefined, auth("implementer"))).json();
  assert.equal(flow?.planning?.route, "research-only");
  const history = await request(`/api/workflows/${flowId}/history`, undefined, auth("implementer"));
  const [first] = (await history.json()).events;
  assert.equal(first.details.mode, "discussion");
  assert.equal(first.details.requestVersion, flow.source.version);
  const requestId = randomUUID();
  const fresh = await post({ prompt, requestId });
  assert.equal(fresh.status, 202);
  const normal = await fresh.json();
  assert.notEqual(normal.flowId, flowId);
  assert.equal((await (await post({ prompt, requestId, mode: "normal" })).json()).flowId, normal.flowId);
  assert.equal((await post({ ...input, requestId })).status, 409);
});

for (const mode of ["discussion", "normal"] as const) {
  test(`#658 SQLite 恢复在启动队列前核对 ${mode} 的原提交，损坏不能释放原键`, async t => {
    const audit = openActivityStore(":memory:");
    t.after(() => audit.close());
    const store = audit.checkpoint<StoredFlow>("flows");
    const calls: string[] = [];
    const offer = Object.assign(() => { calls.push("offer"); return true; }, {
      handlesTickets() { calls.push("handlesTickets"); return true; },
      directTarget() { calls.push("directTarget"); return { issue: 42 }; },
    });
    const open = (db = audit) => createConversationFlows(async () => { calls.push("phase"); return "interrupted"; },
      1, db.record, async () => {
        calls.push("project");
        return { planText: "固定计划", evidence: { plan: { status: "read" }, github: { status: "read" } } };
      }, db.checkpoint<StoredFlow>("flows"), offer);
    const key = randomUUID();
    const receipt = open().admit(prompt, "owner", key, undefined, mode === "normal" ? undefined : mode);
    assert.equal(receipt.status, 202);
    const id = receipt.receipt.flowId;
    const [original] = store.load();
    assert.ok(original?.admission);
    const history = audit.readFlowHistory(id);
    assert.equal(history.length, 1);
    assert.equal(history[0]?.kind, "request.submitted");
    const other = mode === "discussion" ? "normal" : "discussion";
    const flow = { ...original.flow };
    const admission = { ...original.admission };
    delete flow.mode;
    delete admission.mode;
    const changedKey = { ...original.admission, requestId: randomUUID() };
    const changedPrompt = { ...original.flow, prompt: "开发 #43" };
    const changedVersion = { ...original.flow, source: { ...flow.source, version: 2 } };
    const changedUpstream = { ...original.flow, source: { ...flow.source, upstream: [{ id: "other/request", version: 99 }] } };
    const changedMode = { ...original.flow, mode: other } as const;
    const changedAdmission = { ...original.admission, mode: other } as const;
    const cases: Record<string, StoredFlow> = {
      stripped: { flow, admission },
      missingAdmission: { flow: { ...flow, status: "interrupted" } },
      prompt: { ...original, flow: changedPrompt },
      version: { ...original, flow: changedVersion },
      upstream: { ...original, flow: changedUpstream },
      key: { ...original, admission: changedKey },
      reboundPrompt: { ...original, flow: changedPrompt, scopeSha256: scopeDigest(changedPrompt, original.admission) },
      reboundVersion: { ...original, flow: changedVersion, scopeSha256: scopeDigest(changedVersion, original.admission) },
      reboundKey: { ...original, admission: changedKey, scopeSha256: scopeDigest(original.flow, changedKey) },
      reboundMode: { flow: changedMode, admission: changedAdmission, scopeSha256: scopeDigest(changedMode, changedAdmission) },
    };
    for (const [name, changed] of Object.entries(cases)) await t.test(name, () => {
      assert.ok(store.save(id, changed));
      assert.throws(open, /field=scopeSha256/);
      assert.deepEqual(store.load(), [changed]);
      assert.deepEqual(audit.readFlowHistory(id), history);
      assert.deepEqual(calls, []);
    });
    // 在独立数据库重建受损的原提交，避免追加第二条事件掩盖缺陷。
    const event = { kind: "request.submitted", flowId: id, subject: flow.source.id };
    const markers = { mode, requestVersion: 1, scopeSha256: original.scopeSha256 };
    const partial = { text: prompt, status: "queued", requestVersion: 1 };
    const damaged = [
      { name: "strippedBoth", item: { flow, admission }, details: partial },
      { name: "strippedBothChangedKey", item: { flow, admission: { ...admission, requestId: changedKey.requestId } }, details: partial },
      { name: "missingText", item: original, details: { ...markers, status: "queued" } },
      { name: "changedText", item: original, details: { ...markers, status: "queued", text: "开发 #43" } },
    ];
    for (const { name, item, details } of damaged) await t.test(name, t => {
      const db = openActivityStore();
      t.after(() => db.close());
      const saved = db.checkpoint<StoredFlow>("flows");
      assert.ok(saved.save(id, item, { ...event, details }));
      const before = db.readFlowHistory(id);
      assert.throws(() => open(db), /field=scopeSha256/);
      assert.deepEqual(saved.load(), [item]);
      assert.deepEqual(db.readFlowHistory(id), before);
      assert.deepEqual(calls, []);
    });
    for (const [name, details] of Object.entries({ mode: { mode }, version: { requestVersion: 1 },
      digest: { scopeSha256: original.scopeSha256 }, missingFlowId: markers })) await t.test(`orphan-${name}`, t => {
      const db = openActivityStore();
      t.after(() => db.close());
      assert.ok(db.record({ ...event, flowId: name === "missingFlowId" ? undefined : id, details: { text: prompt, ...details } }));
      assert.throws(() => open(db), /field=scopeSha256/);
      assert.deepEqual(db.checkpoint("flows").load(), []);
      assert.deepEqual(calls, []);
    });
    await t.test("sourceBinding", () => {
      assert.notEqual(scopeDigest(changedUpstream, original.admission), original.scopeSha256);
      const changedKind = structuredClone(original.flow);
      Object.assign(changedKind.source, { kind: "research" });
      assert.notEqual(scopeDigest(changedKind, original.admission), original.scopeSha256);
      assert.equal(storedFlowField({ ...original, flow: changedKind }, { area: "flows", id, version: 1 }), "flow.source");
    });
    for (const [name, source] of Object.entries({ upstream: changedUpstream.source, version: changedVersion.source,
      id: { ...flow.source, id: "other/request" }, extra: { ...flow.source, extra: true } })) await t.test(`source-${name}`, () => {
      const changed = { ...original.flow, source };
      const item = { ...original, flow: changed, scopeSha256: scopeDigest(changed, original.admission) };
      assert.ok(storedFlowField(item, { area: "flows", id, version: 1 }));
    });
    assert.ok(store.save(id, original));
    const restored = open();
    assert.deepEqual(restored.admit(prompt, "owner", key, undefined, mode), receipt);
    assert.equal(restored.admit(prompt, "owner", key, undefined, other).status, 409);
    assert.equal(restored.list().length, 1);
    assert.deepEqual(audit.readFlowHistory(id), history);
    assert.equal(original.flow.mode, mode);
    assert.equal(original.admission.mode, mode);
    assert.match(original.scopeSha256 ?? "", /^[a-f0-9]{64}$/);
    assert.deepEqual(history[0]?.details, { text: prompt, status: "queued", mode, requestVersion: 1,
      scopeSha256: original.scopeSha256 });
  });

  test(`#658 ${mode} 原提交按审计落库时的脱敏文本核对，重放仍区分原文`, t => {
    const db = openActivityStore();
    t.after(() => db.close());
    const store = db.checkpoint<StoredFlow>("flows");
    const open = () => createConversationFlows(async () => assert.fail("队列尚未开放"), 1, db.record, undefined, store);
    const input = '开发 #42 pin="demo"。继续讨论';
    const key = randomUUID();
    const receipt = open().admit(input, "owner", key, undefined, mode);
    assert.equal(receipt.status, 202);
    const { flowId } = receipt.receipt;
    const [saved] = store.load();
    assert.equal(saved?.flow.prompt, "开发 #42 pin=[已隐藏凭据]。继续讨论");
    const [event] = db.readFlowHistory(flowId);
    assert.deepEqual(event?.details, { text: "开发 #42 pin=[已隐藏凭据]", status: "queued", mode,
      requestVersion: 1, scopeSha256: saved.scopeSha256 });
    const restored = open();
    assert.deepEqual(restored.admit(input, "owner", key, undefined, mode), receipt);
    assert.equal(restored.admit(input.replace("demo", "other"), "owner", key, undefined, mode).status, 409);
    assert.equal(restored.list().length, 1);
  });
}

test("#658 旧版 SQLite 受理及原提交均无模式，恢复和重放不改写记录", t => {
  const audit = openActivityStore(":memory:");
  t.after(() => audit.close());
  const store = audit.checkpoint<StoredFlow>("flows");
  const id = randomUUID();
  const requestId = randomUUID();
  const legacy: StoredFlow = { flow: { id, title: prompt, prompt, requestedBy: "owner", status: "queued", outputs: [],
    source: { id: `${id}/request`, version: 1, kind: "request", upstream: [] } },
    admission: { memberId: "owner", requestId, promptSha256: admissionDigest(prompt) } };
  assert.ok(store.save(id, legacy, { kind: "request.submitted", flowId: id, subject: legacy.flow.source.id,
    details: { text: prompt, status: "queued" } }));
  const history = audit.readFlowHistory(id);
  const restored = createConversationFlows(async () => assert.fail("队列尚未开放"), 1, audit.record, undefined, store);
  assert.deepEqual(restored.admit(prompt, "owner", requestId), { status: 202, receipt: { flowId: id, status: "queued" } });
  assert.equal(restored.admit(prompt, "owner", requestId, undefined, "discussion").status, 409);
  assert.deepEqual(store.load(), [legacy]);
  assert.deepEqual(audit.readFlowHistory(id), history);
});

test("#658 持久化即时提交不能在重新规划时改写发起人，旧流程仍能接管", async t => {
  const audit = openActivityStore(":memory:");
  t.after(() => audit.close());
  const store = audit.checkpoint<StoredFlow>("flows");
  const open = () => createConversationFlows(async (_, phase) => phase.fields, 1, audit.record,
    async () => ({ evidence: { plan: { status: "unconfigured" }, github: { status: "unconfigured" } } }), store);
  const service = open();
  const flow = service.begin(prompt);
  assert.ok(flow);
  await service.settled();
  const before = store.load();
  const feedback = { batchId: "review", findings: "补充验收" };
  assert.equal(service.replan(flow, feedback, "owner"), 409);
  assert.deepEqual(store.load(), before);
  assert.deepEqual(open().list(), [flow]);

  const oldService = createConversationFlows(async (_, phase) => phase.fields, 1);
  const legacy = oldService.begin(prompt);
  assert.ok(legacy);
  await oldService.settled();
  const { id } = legacy;
  assert.ok(store.save(id, { flow: legacy }));
  const restored = open();
  const previous = restored.list().find(item => item.id === id);
  assert.ok(previous);
  assert.equal(restored.replan(previous, feedback, "owner"), 200);
  await restored.settled();
  assert.equal(open().list().find(item => item.id === id)?.requestedBy, "owner");
});

test("#658 排队、恢复、调研误判与选单重试均不调用交付，同文新委托可进入交付", async t => {
  const audit = openActivityStore();
  t.after(() => audit.close());
  const store = audit.checkpoint<StoredFlow>("flows");
  const calls: string[] = [];
  const phases: string[] = [];
  const offer = Object.assign(() => { calls.push("offer"); return true; }, {
    handlesTickets() { calls.push("handlesTickets"); return true; },
    directTarget() { calls.push("directTarget"); return { issue: 42 }; },
  });
  function open() {
    const service: ReturnType<typeof createConversationFlows> = createConversationFlows(async (flow, phase) => {
      const attempt = service.claimAdmission(flow.id);
      assert.ok(attempt && service.confirmAdmissionStart(flow.id, attempt));
      phases.push(phase.title);
      return phase.title === "调研" ? ["场景", "待核实", decision] : phase.fields;
    }, 1, audit.record, async () => ({ planText: "固定计划", evidence: {
      plan: { status: "read" }, github: { status: "read", repo: "a/b" },
      repository: { revision: "a".repeat(40), commits: [] },
      issueCandidates: snapshotIssueCandidates([makeIssue(42,
        "目标：将提交按钮的文字改为确认提交。\n允许修改：src/button.mts\n依赖：无\nAC-1：打开提交页面并检查按钮文字 → 按钮显示确认提交")]),
    } }), store, offer);
    t.after(() => service.closeQueue());
    return service;
  }
  const requestId = randomUUID();
  assert.equal(open().admit(prompt, "owner", requestId, undefined, "discussion").status, 202);
  const queued = open();
  queued.openQueue(() => true);
  await setImmediate();
  await queued.settled();
  const restored = open();
  restored.reopenReady();
  const [flow] = restored.list();
  assert.ok(flow);
  assert.equal(restored.retryIssueSelection(flow), false);
  assert.deepEqual(calls, []);
  assert.deepEqual(phases, ["调研"]);
  assert.equal(flow.planning?.route, "research-only");
  assert.equal(flow.direct, undefined);
  assert.equal(restored.admit(prompt, "owner", requestId).status, 409);
  assert.deepEqual(restored.admit(prompt, "owner", requestId, undefined, "discussion"),
    { status: 202, receipt: { flowId: flow.id, status: "ready" } });
  const [saved] = store.load(storedFlowField);
  assert.ok(saved?.admission);
  assert.equal(saved.admission.mode, "discussion");
  const row = { area: "flows", id: flow.id, version: 1 };
  assert.ok(storedFlowField({ ...saved, admission: undefined }, row));
  for (const change of [{ requestId: randomUUID() }, { mode: "normal" }, { mode: undefined }]) {
    assert.ok(storedFlowField({ ...saved, admission: { ...saved.admission, ...change } }, row));
  }
  for (const change of [{ mode: "normal" }, { mode: "unknown" }, { mode: undefined }, { prompt: "不同的原话" },
    { source: { ...flow.source, version: 2 } }, { planning: undefined }]) {
    assert.ok(storedFlowField({ ...saved, flow: { ...flow, ...change } }, row));
  }
  const normalKey = randomUUID();
  const receipt = restored.admit(prompt, "owner", normalKey);
  assert.equal(receipt.status, 202);
  const normalQueue = open();
  assert.deepEqual(normalQueue.admit(prompt, "owner", normalKey, undefined, "normal"), receipt);
  normalQueue.openQueue(() => true);
  await setImmediate();
  await normalQueue.settled();
  assert.deepEqual(calls, ["directTarget", "offer"]);
  const normal = normalQueue.list()[1];
  assert.ok(normal?.direct?.material);
  assert.equal(flow.mode, "discussion");
  assert.equal(flow.planning.route, "research-only");

  // 即使调用者直接传入一份具备交付依据的快照，也不能从另一入口建立提案。
  const restricted = { ...normal, mode: "discussion" as const };
  const fail = async () => assert.fail("不应进入选单、复核或认领");
  const proposals = audit.checkpoint<IssueProposal>("proposals");
  const delivery = createConversationDelivery({ permits: () => true, suggest: fail, claimApproved: fail },
    proposals, fail, fail, fail);
  t.after(() => delivery.close());
  assert.equal(delivery.begin(restricted, "固定计划"), false);
  assert.equal(delivery.begin.directTarget(restricted, "固定计划"), undefined);
  assert.equal(delivery.begin.handlesTickets(restricted, "固定计划"), false);
  await loadPlanningCandidates(restricted, { repo: "a/b" }, fail);
  assert.deepEqual(proposals.load(), []);
  const local = createLocalDispatch(".", 1, { split: () => assert.fail("不应拆单") });
  t.after(() => local.close());
  assert.equal(local.prepare(restricted, "code"), 409);
  assert.deepEqual(local.list(), []);
});
