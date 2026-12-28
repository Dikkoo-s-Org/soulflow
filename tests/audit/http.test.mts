import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import { auditDecisionAnswers } from "../../src/audit/redaction.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";
import type { auditReportView } from "../../src/workbench/audit-report-view.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";

test("the audit HTTP report counts recognized job statuses only for finished dispatches", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-audit-job-counts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "audit.sqlite");
  const audit = openActivityStore(database);
  try {
    const jobs = (["ready", "failed", "blocked", "ready", "blocked", "blocked", "queued"] as const)
      .map((status, index) => ({ status, id: String(index) }));
    assert.ok(audit.record({ kind: "dispatch.finished", details: { status: "finished", jobs } } satisfies BusinessEvent));
    // 用通用存储写入旧载荷，核对 HTTP 视图仍能呈现旧事件。
    assert.ok(audit.record({ kind: "dispatch.finished", details: { text: "历史派发记录" } }));
    assert.ok(audit.record({ kind: "dispatch.started", details: { kind: "report", plan: { id: "plan", version: 1 }, resumed: false } } satisfies BusinessEvent));
  } finally {
    audit.close();
  }

  const server = createWorkbenchServer(undefined, undefined, database);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/audit?days=1`);
    assert.equal(response.status, 200);
    const { recent } = await response.json() as ReturnType<typeof auditReportView>;
    const [started, legacy, finished] = recent;
    assert.equal(finished?.kind, "dispatch.finished");
    assert.deepEqual(finished?.jobCounts, { ready: 2, failed: 1, blocked: 3 });
    assert.ok(legacy);
    assert.equal(legacy.kind, "dispatch.finished");
    assert.equal("jobCounts" in legacy, false);
    assert.ok(started);
    assert.equal(started.kind, "dispatch.started");
    assert.equal("jobCounts" in started, false);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    await closed;
  }
});

test("hides unprefixed credentials in structured answers without losing ordinary text", () => {
  const audit = openActivityStore();
  try {
    const answers = auditDecisionAnswers([
      { id: "q-one", title: "连接资料", prompt: "请输入访问令牌" },
      { id: "format", title: "格式", prompt: "导出的文件格式" },
    ], { "q-one": "plain-test-credential", format: "CSV" });
    audit.record({ kind: "decision.answered", details: { answers: { ...answers, password: "synthetic-value-only" } } });
    assert.deepEqual(audit.report(1).recent[0]?.details, { answers: {
      "q-one": "[已隐藏凭据]", format: "CSV", password: "[已隐藏凭据]",
    } });
  } finally {
    audit.close();
  }
});

test("audits a complete planning path, rejects forged activity, and retains records after restart", { timeout: 10_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-audit-"));
  const file = join(dir, "audit.sqlite");
  const server = createWorkbenchServer(1, undefined, file);
  const close = async () => {
    if (!server.listening) return;
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  };
  t.after(async () => { await close(); await rm(dir, { recursive: true }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body: object, site = origin) => fetch(origin + path, {
    method: "POST", headers: { origin: site, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const event = { kind: "ui.click", id: randomUUID(), session: randomUUID(), view: "home", elapsed: 50, control: "send-request" };
  assert.equal((await post("/api/activity", event, "https://example.invalid")).status, 403);
  assert.equal((await post("/api/activity", { ...event, control: "literal-tampered-content" })).status, 422);
  assert.equal((await post("/api/activity", { ...event, text: "untracked typed text" })).status, 200);
  assert.equal((await fetch(`${origin}/api/audit`, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  assert.equal((await fetch(`${origin}/api/audit?days=90`)).status, 422);

  const prompt = [
    "给列表添加导出",
    "API_KEY=sample-secret-value",
    'passphrase="synthetic passphrase"',
    "private_key=synthetic-private-value",
    "口令：synthetic-passcode",
    "Authorization: Basic c3ludGhldGlj",
    "DATABASE_PASSWORD=\nsynthetic-on-next-line",
    "format=CSV",
  ].join("\n");
  const response = await post("/api/workflows", { prompt });
  assert.equal(response.status, 200);
  const { flowId } = await response.json() as { flowId: string };
  const snapshot = await (await fetch(`${origin}/api/decisions`)).json() as { requests: { id: string; flowId?: string }[] };
  const card = snapshot.requests.find(item => item.flowId === flowId);
  assert.ok(card);
  assert.equal((await post(`/api/decisions/${card.id}/answer`, { scope: "只导出当前筛选" })).status, 200);

  const deadline = Date.now() + 2000;
  for (;;) {
    const report = await (await fetch(`${origin}/api/audit`)).json() as { totals: Record<string, number> };
    if (report.totals["flow.finished"] === 1) break;
    assert.ok(Date.now() < deadline, "audit did not receive completion");
    await delay(25);
  }
  const resetFlow = await post("/api/workflows", { prompt: "验证演示重置记录" });
  assert.equal(resetFlow.status, 200);
  const { flowId: canceledId } = await resetFlow.json() as { flowId: string };
  const reset = await fetch(`${origin}/api/demo/reset`, { method: "POST", headers: { origin } });
  assert.equal(reset.status, 200);
  await close();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const audit = openActivityStore(file);
  try {
    const report = audit.report(7);
    assert.equal(report.totals["request.submitted"], 2);
    assert.equal(report.totals["phase.completed"], 6);
    assert.equal(report.totals["decision.answered"], 1);
    const timeline = report.recent.filter(row => row.flowId === flowId).reverse();
    assert.equal(timeline[0]?.kind, "request.submitted");
    assert.deepEqual(timeline[0]?.details, { mode: "normal", requestVersion: 1, text: [
      "给列表添加导出",
      "API_KEY=[已隐藏凭据]",
      "passphrase=[已隐藏凭据]",
      "private_key=[已隐藏凭据]",
      "口令：[已隐藏凭据]",
      "Authorization: [已隐藏凭据]",
      "DATABASE_PASSWORD=\n[已隐藏凭据]",
      "format=CSV",
    ].join("\n") });
    assert.equal(timeline.find(row => row.kind === "decision.updated")?.subject, card.id);
    assert.deepEqual(timeline.at(-1)?.details, { status: "ready", phase: "拆单" });
    assert.deepEqual(report.recent.find(row => row.flowId === canceledId && row.kind === "flow.finished")?.details, { status: "reset" });
    assert.deepEqual(report.recent.find(row => row.kind === "demo.reset")?.details, { flowIds: [canceledId] });
    const serialized = JSON.stringify(report);
    for (const hidden of ["sample-secret-value", "synthetic passphrase", "synthetic-private-value", "synthetic-passcode", "c3ludGhldGlj",
      "synthetic-on-next-line", "untracked typed text", "literal-tampered-content"]) {
      assert.ok(!serialized.includes(hidden), "Unredacted test input was persisted");
    }
  } finally {
    audit.close();
  }
});

test("retains terminal audit records when a Codex planning run is shut down", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-audit-close-"));
  const file = join(dir, "audit.sqlite");
  const server = createWorkbenchServer(undefined, [dir, () => {
    let close!: () => void;
    const finished = new Promise<"interrupted">(resolve => { close = () => resolve("interrupted"); });
    return { finished, close, answerQuestions: () => false, output: () => undefined };
  }], file);
  t.after(async () => {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
      await once(server, "workbenchClosed");
    }
    await rm(dir, { recursive: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const response = await fetch(`${origin}/api/workflows`, {
    method: "POST", headers: { origin, "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "验证停止时的事件" }),
  });
  assert.equal(response.status, 200);
  const { flowId } = await response.json() as { flowId: string };
  server.close();
  server.closeAllConnections();
  await once(server, "workbenchClosed");
  const audit = openActivityStore(file);
  try {
    const events = audit.report(1).recent.filter(row => row.flowId === flowId);
    assert.equal(events[0]?.kind, "flow.finished");
    assert.deepEqual(events[0]?.details, { status: "interrupted", phase: "调研", reconciliation: "start-unconfirmed" });
    assert.ok(events[0]?.attemptId);
    assert.equal(events[0]?.attemptId, events.find(row => row.kind === "flow.resumed")?.attemptId);
    assert.equal(events.find(row => row.kind === "attempt.finished")?.attemptId, events.find(row => row.kind === "attempt.started")?.attemptId);
  } finally {
    audit.close();
  }
});
