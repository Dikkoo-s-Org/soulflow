import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openActivityStore } from "../../src/audit/store.mts";
import { createServer } from "node:http";
import { once } from "node:events";
import { workbenchLoopback as address } from "../../src/config/runtime.mts";
import { inputLimits } from "../../src/config/workbench.mts";
import type { WorkerAttempt } from "../../src/execution/code-worker/attempt.mts";
import { readTokenCounts } from "../../src/execution/codex/usage.mts";
import { createMembers } from "../../src/workbench/members.mts";
import { createWorkbenchSnapshot } from "../../src/workbench/snapshot/page.mts";
import { createWorkbenchRequestHandler } from "../../src/workbench/http/router.mts";
import type { WorkbenchHttpOptions, WorkbenchSnapshot } from "../../src/workbench/http/options.mts";
import type { Claim } from "../../src/delivery/issue/state.mts";
import type { CodexOutcome } from "../../src/execution/codex/attempt.mts";
import { reviewQuality } from "../../src/planning/tickets/quality.mts";
import { createIssueUsage } from "../../src/workbench/issue/usage.mts";
import { createLocalCodexRuntime } from "../../src/workbench/local-codex-runtime.mts";
import { createCodexQualityReviewer } from "../../src/workbench/review-adapters/quality.mts";
import { deviceTicketPlan } from "../fixtures/device-ticket-plan.mts";
import { qualityReviewOutput } from "../fixtures/planning-quality.mts";
import { start } from "./fixtures/demo.mts";

const counts = { inputTokens: 60, cachedInputTokens: 20, outputTokens: 10, reasoningOutputTokens: 4, totalTokens: 70 };
const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
const repo = "a/b";
const area = `github-issue-usage:${repo}`;
type UsageStore = Parameters<typeof createIssueUsage>[0];
type UsageReceipt = Parameters<UsageStore["save"]>[1];
type PageSources = Parameters<typeof createWorkbenchSnapshot>[0];

test("[AC-2] [Issue #620] 按回执标识汇总五类共享调用，排除最终草稿和单工单执行", () => {
  const stages = ["planning", "selection", "drafting", "source-review", "batch-review"] as const;
  const rows: UsageReceipt[] = stages.map((stage, index) => ({
    id: `turn-${index}`, stage, flowId: "one", startedAt: index + 1, outcome: "completed", usage: counts,
    ...(stage === "source-review" ? { draftKey: "old" } : {}),
  }));
  const first = rows[0];
  assert.ok(first);
  rows.push({ ...first }, { ...first, id: "replan" }, { ...first, id: "correction", stage: "batch-review" },
    { ...first, id: "retry", stage: "drafting", outcome: "failed" },
    { id: "final", flowId: "one", stage: "source-review", draftKey: "final-a", startedAt: 9, usage: counts },
    { id: "other", flowId: "two", stage: "planning", startedAt: 10, usage: counts },
    { id: "host", flowId: "one", issue: 1, stage: "development", startedAt: 11, usage: counts },
    { id: "handoff", flowId: "one", stage: "handoff-review", startedAt: 12, usage: counts });
  const published = new Set<string>();
  let deviceReads = 0;
  const usage = createIssueUsage({ load: () => rows, save: () => assert.fail() }, issue => {
    deviceReads++;
    return issue === 1 ? [{ id: "worker", assignedAt: 13, state: "tested",
      receipt: { tokenTurns: [{ stage: "development", usage: counts }] } } as WorkerAttempt] : [];
  }, (flowId, _request, issue) => ({ issue: issue === 1 ? "final-a" : undefined,
    published: flowId === "one" ? published : new Set<string>() }));
  try {
    assert.equal(usage.preparation("one").recorded, 9);
    published.add("final-a");
    const expected = { totalTokens: 560, cachedInputTokens: 160, recorded: 8, missing: 0, running: 0, saving: 0 };
    assert.deepEqual(usage.preparation("one"), expected);
    assert.deepEqual(usage.preparation("one"), expected);
    assert.equal(usage.preparation("two").totalTokens, 70);
    assert.equal(deviceReads, 0);
    const target = { number: 1, requestId: "request", flowId: "one" };
    const direct = usage.project(target).direct;
    assert.equal(direct.recorded, 3);
    assert.equal(direct.totals.totalTokens, 210);
    assert.equal(direct.attempts.filter(row => row.origin === "device").length, 1);
    assert.deepEqual(usage.project(target).shared, usage.project({ ...target, number: 2 }).shared);
    assert.deepEqual(usage.preparation("one"), expected);
  } finally { usage.close(); }
});

test("[AC-3] [Issue #620] 无回执、无效计数、运行中、待保存及真实零值分别投影", async () => {
  const data = new Map<string, UsageReceipt>();
  let writable = true;
  const usage = createIssueUsage({ load: () => [], save(id, row) {
    if (!writable && row.outcome) return false;
    data.set(id, structuredClone(row));
    return true;
  } }, () => []);
  const target = { flowId: "flow", stage: "planning" } as const;
  const read = () => usage.preparation(target.flowId);
  try {
    assert.deepEqual(read(), { recorded: 0, missing: 0, running: 0, saving: 0 });
    const { cachedInputTokens: _cached, ...incomplete } = counts;
    assert.equal(readTokenCounts(incomplete), undefined);
    await usage.track(target, observe => {
      observe({ ...counts, cachedInputTokens: Number.NaN });
      return { finished: Promise.resolve("completed"), close() {} };
    }).finished;
    assert.deepEqual(read(), { recorded: 0, missing: 1, running: 0, saving: 0 });
    await usage.track(target, observe => {
      observe(zero);
      return { finished: Promise.resolve("completed"), close() {} };
    }).finished;
    assert.deepEqual(read(), { recorded: 1, missing: 1, running: 0, saving: 0, totalTokens: 0, cachedInputTokens: 0 });
    let finish!: (outcome: CodexOutcome) => void;
    const active = usage.track(target, observe => {
      observe(counts);
      return { finished: new Promise<CodexOutcome>(resolve => { finish = resolve; }), close() {} };
    });
    assert.equal(read().running, 1);
    assert.equal(read().totalTokens, 0);
    writable = false;
    finish("completed");
    await active.finished;
    assert.equal(read().running, 0);
    assert.equal(read().saving, 1);
    assert.equal(read().totalTokens, 0);
    writable = true;
    for (let i = 0; i < 30 && read().saving; i++) await delay(100);
    assert.deepEqual(read(), { recorded: 2, missing: 1, running: 0, saving: 0, totalTokens: 70, cachedInputTokens: 20 });
    assert.equal(data.size, 3);
  } finally { usage.close(); }
});

test("原对话准备回执的 SQLite 与 HTTP 回放", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-preparation-"));
  const database = join(workspace, "audit.sqlite");
  const { flow } = await deviceTicketPlan();
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32), additionalImplementers: { other: "c".repeat(32) } };
  const keys = new Map([["implementer", members.implementer], ["reviewer", members.reviewer],
    ["other", members.additionalImplementers.other]]);
  const next = { inputTokens: 91, cachedInputTokens: 43, outputTokens: 19, reasoningOutputTokens: 7, totalTokens: 110 };
  const saved: UsageReceipt[] = [
    { id: "first-turn", flowId: "first", stage: "planning", startedAt: 1, outcome: "completed", usage: counts },
    { id: "second-turn", flowId: "first", stage: "batch-review", startedAt: 2, outcome: "failed", usage: next },
    { id: "other-turn", flowId: "second", stage: "selection", startedAt: 3, outcome: "completed", usage: counts },
    { id: "unknown-turn", flowId: "unknown", stage: "planning", startedAt: 4, usage: next },
    { id: "personal-turn", flowId: "personal", stage: "drafting", startedAt: 5, usage: next },
    { id: "wrong-repo-turn", flowId: "wrong-repo", stage: "planning", startedAt: 6, usage: counts },
    { id: "unfinished-turn", flowId: "unfinished", stage: "selection", startedAt: 7 },
    { id: "zero-turn", flowId: "zero", stage: "drafting", startedAt: 8, outcome: "completed", usage: zero },
  ];
  const seed = openActivityStore(database);
  try {
    const checkpoint = seed.checkpoint<UsageReceipt>(area);
    for (const row of saved) assert.equal(checkpoint.save(row.id, row), true);
  } finally { seed.close(); }
  let allowed = true;
  let phase: "none" | "draft-block" | "review-block" | "submitted" = "none";
  async function open(personal = false) {
    const store = openActivityStore(database);
    const usage = createIssueUsage(store.checkpoint(area), () => assert.fail("对话摘要不得逐单读取设备"));
    const limits = inputLimits({});
    const targets = [["first", "implementer"], ["second", "other"], ["unknown", undefined], ["personal", "personal"],
      ["wrong-repo", "implementer"], ["unfinished", "implementer"], ["empty", "implementer"], ["zero", "implementer"]] as const;
    type Entry = ReturnType<PageSources["flows"]["list"]>[number];
    const conversations = targets.map(([id, owner]) => {
      const entry: Entry = { ...structuredClone(flow), id };
      if (owner === undefined) delete entry.requestedBy;
      else entry.requestedBy = owner;
      const project = { ...entry.project, plan: { status: "unconfigured" as const },
        github: { status: "read" as const, repo: id === "wrong-repo" ? "a/other" : repo, pullRequests: [] } };
      return { ...entry, project: project as NonNullable<Entry["project"]> };
    });
    const inbox: PageSources["inbox"] = {
      snapshot: () => ({ mode: "codex" as const, active: 0, requests: [], lastMessage: "" }),
    };
    const issuePlanning: NonNullable<PageSources["issuePlanning"]> = {
      cards: () => [],
      statuses: () => phase === "none" ? [] : [{ flowId: "first",
        status: phase === "submitted" ? "submitted" : "blocked", approved: phase === "submitted", quality: undefined,
        issues: phase === "submitted" ? [1, 2] : [],
        error: phase === "draft-block" ? "拆单受阻" : phase === "review-block" ? "整单复核受阻" : undefined,
      }],
    };
    const snapshot = createWorkbenchSnapshot({
      flows: { list: () => conversations }, inbox, issuePlanning,
      preparation: { repo, permits: () => allowed, read: usage.preparation },
      replanFeedback: () => undefined, inputLimits: limits, acceptanceNoteMaxLength: 100,
    });
    const server = createServer();
    const options: Pick<WorkbenchHttpOptions, "address" | "getAddress" | "snapshot" | "memberFor" | "inputLimits"> = {
      address, getAddress: () => server.address(), snapshot,
      memberFor: personal ? undefined : createMembers(members), inputLimits: limits,
    };
    server.on("request", createWorkbenchRequestHandler(options as WorkbenchHttpOptions));
    server.listen(0, address);
    await once(server, "listening");
    const bound = server.address();
    assert.ok(bound && typeof bound !== "string");
    const url = `http://${address}:${bound.port}/api/decisions`;
    return {
      async read(login?: string) {
        const headers = new Headers();
        if (login) headers.set("Authorization", `Basic ${Buffer.from(`${login}:${keys.get(login)}`).toString("base64")}`);
        const response = await fetch(url, { headers });
        assert.equal(response.status, 200);
        return await response.json() as WorkbenchSnapshot;
      },
      async denied() {
        const response = await fetch(url);
        assert.equal(response.status, 401);
        assert.doesNotMatch(await response.text(), /preparationUsage|first-turn/);
      },
      async close() {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        usage.close();
        store.close();
      },
    };
  }
  const summary = (page: WorkbenchSnapshot, id: string) => page.flows.find(item => item.id === id)?.preparationUsage;
  let server = await open();
  t.after(async () => { await server.close(); await rm(workspace, { recursive: true, force: true }); });
  await t.test("[AC-1] [Issue #620] 未建单、拆单受阻、整单复核受阻及已建单均返回同一份共享摘要", async () => {
    const original = saved.filter(row => row.flowId === "first");
    const total = original.reduce((sum, row) => sum + (row.usage?.totalTokens ?? 0), 0);
    const cached = original.reduce((sum, row) => sum + (row.usage?.cachedInputTokens ?? 0), 0);
    for (const state of ["none", "draft-block", "review-block", "submitted"] as const) {
      phase = state;
      const page = await server.read("implementer");
      assert.equal(page.requests.length, 0);
      assert.equal(page.issuePlans?.[0]?.status, state === "none" ? undefined : state === "submitted" ? "submitted" : "blocked");
      if (state === "draft-block") assert.equal(page.issuePlans?.[0]?.error, "拆单受阻");
      if (state === "review-block") assert.equal(page.issuePlans?.[0]?.error, "整单复核受阻");
      assert.deepEqual(summary(page, "first"), { totalTokens: total, cachedInputTokens: cached, recorded: 2, missing: 0, running: 0, saving: 0 });
      assert.doesNotMatch(JSON.stringify(page.flows), /first-turn|second-turn|unknown-turn|other-turn/);
    }
  });
  await t.test("[AC-3] [Issue #620] HTTP 区分无回执、重启后缺用量和已记录的零值", async () => {
    const page = await server.read("implementer");
    assert.deepEqual(summary(page, "empty"), { recorded: 0, missing: 0, running: 0, saving: 0 });
    assert.deepEqual(summary(page, "unfinished"), { recorded: 0, missing: 1, running: 0, saving: 0 });
    assert.deepEqual(summary(page, "zero"), { recorded: 1, missing: 0, running: 0, saving: 0, totalTokens: 0, cachedInputTokens: 0 });
  });
  await t.test("[AC-4] [Issue #620] 同角色登录隔离、验收回查、失权、未知归属、个人模式和重启恢复", async () => {
    await server.denied();
    const first = await server.read("implementer");
    const second = await server.read("other");
    assert.equal(summary(first, "first")?.totalTokens, 180);
    assert.equal(summary(first, "second"), undefined);
    assert.equal(summary(second, "first"), undefined);
    assert.equal(summary(second, "second")?.totalTokens, 70);
    assert.equal(summary(first, "unknown"), undefined);
    assert.equal(summary(first, "personal"), undefined);
    assert.equal(summary(first, "wrong-repo"), undefined);
    assert.ok((await server.read("reviewer")).flows.every(item => !("preparationUsage" in item)));
    allowed = false;
    assert.equal(summary(await server.read("implementer"), "first"), undefined);
    allowed = true;
    await server.close();
    server = await open();
    assert.deepEqual(summary(await server.read("implementer"), "first"), summary(first, "first"));
    assert.deepEqual(summary(await server.read("other"), "second"), summary(second, "second"));
    await server.close();
    server = await open(true);
    const personal = await server.read();
    assert.equal(summary(personal, "personal")?.totalTokens, 110);
    assert.equal(summary(personal, "unknown"), undefined);
    assert.equal(summary(personal, "first"), undefined);
  });
});

test("GitHub 整单引文纠正的两轮用量独立入库，重开后只归原 flow", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-batch-review-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const { flow, tickets, packet: qualityPacket } = await deviceTicketPlan();
  const packet = qualityPacket(tickets);
  const valid = qualityReviewOutput(packet);
  const invalid = { ...valid, scope: { ...valid.scope,
    evidence: [{ ref: "request", quote: "该引用虽然长度合规却不在固定需求正文中。" }] } };
  const next = { inputTokens: 91, cachedInputTokens: 43, outputTokens: 19, reasoningOutputTokens: 7, totalTokens: 110 };
  const expected = [counts, next];
  const target = { number: 1, requestId: "request", flowId: flow.id };
  const store = openActivityStore(database);
  const usage = createIssueUsage(store.checkpoint(area), () => []);
  const runtime = createLocalCodexRuntime(1, usage);
  const observed: string[] = [];
  try {
    const review = createCodexQualityReviewer(workspace, undefined, 5000, runtime.readOnly(options => {
      assert.deepEqual(options.issueUsage, { stage: "batch-review", flowId: flow.id });
      const turn = expected[observed.length];
      assert.ok(turn);
      const output = observed.length ? valid : invalid;
      observed.push(options.prompt);
      options.onTokenUsage?.(turn);
      return { finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify(output) };
    }), "github");
    await reviewQuality(packet, tickets, review, new AbortController().signal, flow.id);
    assert.equal(observed.length, 2);
    assert.match(observed[1] ?? "", /scope\.evidence\[0\]\.quote/);
  } finally {
    runtime.close();
    usage.close();
    store.close();
  }
  const reopened = openActivityStore(database);
  const restored = createIssueUsage(reopened.checkpoint(area), () => []);
  try {
    const shared = restored.project(target).shared;
    assert.ok(shared);
    const attempts = shared.attempts.filter(row => row.stage === "batch-review");
    assert.deepEqual(attempts.map(row => row.usage), expected);
    assert.equal(new Set(attempts.map(row => row.id)).size, 2);
    assert.equal(shared.recorded, 2);
    assert.deepEqual(shared.totals, { inputTokens: 151, cachedInputTokens: 63, outputTokens: 29,
      reasoningOutputTokens: 11, totalTokens: 180 });
    assert.deepEqual(restored.project({ ...target, flowId: "another-flow" }).shared?.attempts, []);
    await t.test("[AC-2] [Issue #620] 重开后整单引文纠正的真实两轮各计一次", () => {
      assert.deepEqual(restored.preparation(flow.id), {
        recorded: 2, missing: 0, running: 0, saving: 0, totalTokens: 180, cachedInputTokens: 63,
      });
      assert.deepEqual(restored.preparation("another-flow"), { recorded: 0, missing: 0, running: 0, saving: 0 });
    });
  } finally {
    restored.close();
    reopened.close();
  }
});

test("GitHub 用量按真实轮次保存，最终草稿归本单，旧草稿与规划只计入一次共享用量", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-token-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "workbench.db");
  const open = () => openActivityStore(database);
  let store = open();
  t.after(() => store.close());
  const saved = () => createIssueUsage(store.checkpoint(area), () => [], (_flow, _request, issue) =>
    ({ issue: issue === 1 ? "draft-a" : "draft-b", published: new Set(["draft-a", "draft-b"]) }));
  const usage = saved();
  const runtime = createLocalCodexRuntime(1, usage);
  const startAttempt = (report?: typeof counts, outcome: CodexOutcome = "completed") => runtime.readOnly(options => {
    if (report) options.onTokenUsage?.(report);
    return { finished: Promise.resolve(outcome), close() {}, output: () => undefined };
  });
  const options = { workspace, prompt: "fixture", onEvent() {} };
  const attempt = (target: Parameters<typeof usage.track>[0], report?: typeof counts, outcome?: CodexOutcome) =>
    startAttempt(report, outcome)({ ...options, issueUsage: target }).finished;
  await attempt({ flowId: "flow", stage: "planning" }, counts);
  await attempt({ flowId: "flow", stage: "source-review", draftKey: "draft-a" }, counts);
  await attempt({ flowId: "flow", stage: "source-review", draftKey: "draft-before-correction" }, counts, "failed");
  await attempt({ issue: 1, stage: "development" }, counts, "failed");
  await attempt({ issue: 1, stage: "patch-retry" }, zero);
  await attempt({ issue: 1, stage: "review-fix" }, undefined, "interrupted");
  await startAttempt(counts)(options).finished;

  const first = { number: 1, requestId: "request", flowId: "flow" };
  const queued = startAttempt(counts)({ ...options, issueUsage: { issue: 1, stage: "verification" } });
  queued.close();
  await queued.finished;
  const hanging = runtime.readOnly(() => ({ finished: new Promise(() => {}), close() {}, output: () => undefined }));
  assert.equal(await hanging({ ...options, issueUsage: { issue: 1, stage: "requirements-review" } }).started, true);
  const item = usage.project(first);
  assert.equal(item.direct.recorded, 3);
  assert.equal(item.direct.missing, 1);
  assert.equal(item.direct.running, 1);
  assert.equal(item.direct.totals.totalTokens, 140);
  assert.equal(item.direct.totals.cachedInputTokens, 40);
  assert.equal(item.direct.attempts.find(row => row.stage === "patch-retry")?.usage?.totalTokens, 0);
  assert.equal(item.direct.attempts.find(row => row.stage === "development")?.outcome, "failed");
  assert.equal(item.shared?.totals.totalTokens, 140);
  assert.deepEqual(usage.project({ ...first, number: 2 }).shared, item.shared);
  assert.equal(usage.project({ ...first, number: 2 }).direct.recorded, 0);
  assert.equal(usage.project({ number: 3, requestId: "other", flowId: "unrelated" }).shared?.recorded, 0);

  store.close();
  store = open();
  const restored = saved().project(first);
  assert.equal(restored.direct.running, 0);
  assert.equal(restored.direct.missing, 2);
  assert.deepEqual(restored.direct.totals, item.direct.totals);
  assert.deepEqual(restored.shared, item.shared);
  await t.test("[AC-2] [Issue #620] 原工单明细和对话摘要共用已发布草稿归属", () => {
    const reopened = saved();
    try {
      const summary = reopened.preparation("flow");
      assert.equal(summary.totalTokens, item.shared?.totals.totalTokens);
      assert.equal(summary.cachedInputTokens, item.shared?.totals.cachedInputTokens);
      assert.equal(summary.recorded, 2);
      assert.equal(reopened.project(first).direct.totals.totalTokens, 140);
      assert.equal(reopened.project({ ...first, number: 2 }).direct.recorded, 0);
      assert.deepEqual(reopened.preparation("flow"), summary);
    } finally { reopened.close(); }
  });
});

test("GitHub 工单用量在读取和刷新时仅发送给原工作台成员", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-token-member-"));
  const database = join(workspace, "workbench.db");
  const claim: Claim = { number: 1, title: "工单", url: "https://github.com/a/b/issues/1", state: "OPEN", assignees: ["account"],
    pulls: [], syncedAt: 1, phase: "done", requestId: "request", claimedBy: "implementer", account: "account" };
  const store = openActivityStore(database);
  assert.equal(store.checkpoint<Claim>(`github-issues:${repo}`).save("1", claim), true);
  const usage = createIssueUsage(store.checkpoint(area), () => []);
  await usage.track({ issue: 1, stage: "verification" }, observe => {
    observe(counts);
    return { finished: Promise.resolve("completed"), close() {} };
  }).finished;
  store.close();
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32), additionalImplementers: { other: "c".repeat(32) } };
  const auth = (login: string, key: string) => `Basic ${Buffer.from(`${login}:${key}`).toString("base64")}`;
  const server = await start(t, [workspace], { members, issueTracker: { repo, read: async () => ({ ...claim, body: "" }),
    account: async () => "account", candidates: async () => [], assign: async () => assert.fail("读取无需认领") } }, database);
  t.after(async () => { await server.close(); await rm(workspace, { recursive: true, force: true }); });
  for (const [login, key] of [["implementer", members.implementer], ["reviewer", members.reviewer], ["other", members.additionalImplementers.other]] as const) {
    const authorization = auth(login, key);
    const get = await fetch(`${server.url}/api/github/issues`, { headers: { authorization } });
    const refresh = await server.post("/api/github/issues/refresh", {}, server.url, authorization);
    for (const response of [get, refresh]) {
      assert.equal(response.status, 200);
      const { items } = await response.json();
      assert.equal(items[0].tokenUsage?.direct.totals.totalTokens, login === "implementer" ? 70 : undefined);
      await t.test(`[AC-2] [Issue #620] ${login} ${response === get ? "读取" : "刷新"}工单仍受原用量权限约束`, () => {
        if (login === "implementer") {
          assert.equal(items[0].tokenUsage.direct.recorded, 1);
          assert.equal(items[0].tokenUsage.direct.totals.cachedInputTokens, 20);
          assert.equal(items[0].tokenUsage.shared, undefined);
        } else assert.equal("tokenUsage" in items[0], false);
      });
    }
  }
});

test("短时写入失败保留用量并重试原回执", async () => {
  type Store = Parameters<typeof createIssueUsage>[0];
  type Row = Parameters<Store["save"]>[1];
  const data = new Map<string, Row>();
  let fail = true;
  const store: Store = {
    load: () => structuredClone([...data.values()]),
    save(id, receipt) {
      if (fail && receipt.outcome) return false;
      data.set(id, structuredClone(receipt));
      return true;
    },
  };
  const usage = createIssueUsage(store, () => []);
  try {
    await usage.track({ issue: 1, stage: "verification" }, observe => {
      observe(counts);
      return { finished: Promise.resolve("completed"), close() {} };
    }).finished;
    const target = { number: 1, requestId: "request" };
    assert.equal(usage.project(target).direct.saving, 1);
    fail = false;
    for (let i = 0; i < 30 && usage.project(target).direct.saving; i++) await delay(100);
    assert.equal(usage.project(target).direct.recorded, 1);
    assert.equal(data.size, 1);
    assert.equal(createIssueUsage(store, () => []).project(target).direct.totals.totalTokens, 70);
  } finally {
    usage.close();
  }
});
