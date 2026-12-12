import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openActivityStore } from "../../src/audit/store.mts";
import type { Claim } from "../../src/delivery/issue/state.mts";
import type { CodexOutcome } from "../../src/execution/codex/attempt.mts";
import { reviewQuality } from "../../src/planning/tickets/quality.mts";
import { createIssueUsage } from "../../src/workbench/issue/usage.mts";
import { createLocalCodexRuntime } from "../../src/workbench/local-codex-runtime.mts";
import { createCodexQualityReviewer } from "../../src/workbench/review-adapters/quality.mts";
import { deviceTicketPlan } from "../fixtures/device-ticket-plan.mts";
import { qualityReviewOutput } from "../fixtures/planning-quality.mts";
import { start } from "../fixtures/workbench/demo.mts";

const counts = { inputTokens: 60, cachedInputTokens: 20, outputTokens: 10, reasoningOutputTokens: 4, totalTokens: 70 };
const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
const repo = "a/b";
const area = `github-issue-usage:${repo}`;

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
