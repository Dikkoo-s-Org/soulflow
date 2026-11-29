import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { auditDecisionAnswers, openActivityStore, readActivity } from "../src/audit/activity-store.mts";
import { createWorkbenchServer } from "../src/workbench/demo-server.mts";

class AuditElement extends EventTarget {
  children: AuditElement[] = [];
  dataset: Record<string, string> = {};
  hidden = false;
  open = false;
  value = "";
  private text: string;

  constructor(text = "") {
    super();
    this.text = text;
  }

  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(text: string) { this.replaceChildren(); this.text = text; }
  append(...children: AuditElement[]) { this.children.push(...children); }
  replaceChildren(...children: AuditElement[]) { this.children = children; this.text = ""; }
  querySelectorAll(_selector: string) { return this.children.flatMap(row => row.children.filter(child => child.open)); }
  setAttribute() {}
}

async function auditViewFixture(t: TestContext) {
  const elements = new Map<string, AuditElement>();
  function element(selector: string) {
    let current = elements.get(selector);
    if (!current) {
      current = new AuditElement();
      elements.set(selector, current);
    }
    return current;
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: element } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });

  const range = element("#audit-range");
  const logType = element("#audit-log-type");
  range.value = "7";
  logType.value = "business";
  const queries = new Map<string, Array<(response: Response) => void>>();
  t.mock.method(globalThis, "fetch", (input: unknown) => {
    if (input === "/api/activity") return Promise.resolve(new Response(null, { status: 200 }));
    const url = new URL(String(input), "http://workbench.invalid");
    assert.equal(url.pathname, "/api/audit");
    const days = url.searchParams.get("days");
    assert.ok(days);
    const pending = queries.get(days) ?? [];
    queries.set(days, pending);
    return new Promise<Response>(resolve => { pending.push(resolve); });
  });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  async function respond(days: string, count: number, label: string) {
    await flush();
    const resolve = queries.get(days)?.shift();
    assert.ok(resolve, `缺少 ${days} 天的查询`);
    resolve(Response.json({
      generatedAt: 1000, missed: false,
      thresholds: { repeatClickMs: 600, quickReturnMs: 1500, insightMinCount: 2 },
      totals: { "request.submitted": count }, clicks: [], transitions: [],
      recent: [{ id: 1, at: 1000, kind: "request.submitted", details: { text: `流程 ${label}` } }],
      interactions: [{ id: 2, at: 1000, kind: "ui.click", view: "home", control: "open-audit", subject: `操作 ${label}` }],
    }));
    await flush();
  }
  function assertReport(count: number, log: string) {
    assert.equal(element("#audit-totals").children[0]?.children[1]?.textContent, String(count));
    assert.ok(element("#audit-events").textContent.includes(log));
    assert.equal(element("#audit-log-count").textContent, "显示 1 条");
  }
  function assertEmpty() {
    for (const selector of ["#audit-totals", "#audit-clicks", "#audit-paths", "#audit-insights", "#audit-events",
      "#audit-log-count", "#audit-status", "#audit-click-rule", "#audit-return-rule"]) {
      assert.equal(element(selector).textContent, "", selector);
    }
  }
  const { createAuditView } = await import(new URL("../src/workbench/public/audit.mjs", import.meta.url).href);
  const view = createAuditView((_tag: string, _className?: string, text?: string) => new AuditElement(text));
  return { view, element, range, logType, respond, flush, assertReport, assertEmpty };
}

test("AC-3 审计区重开保留 30 天和记录类型，迟到的 7 天报告不覆盖结果", async t => {
  const { view, element, range, logType, respond, flush, assertReport } = await auditViewFixture(t);
  const sevenDays = view.refresh();
  await flush();
  range.value = "30";
  range.dispatchEvent(new Event("change"));
  logType.value = "interaction";
  logType.dispatchEvent(new Event("change"));
  await respond("30", 30, "最近 30 天");
  assertReport(30, "操作 最近 30 天");

  const panel = element("#audit");
  panel.hidden = true;
  await flush();
  panel.hidden = false;
  const reopened = view.refresh();
  assert.equal(range.value, "30");
  assert.equal(logType.value, "interaction");
  assertReport(30, "操作 最近 30 天");
  await respond("30", 31, "重开后的 30 天");
  await reopened;
  await respond("7", 7, "迟到的 7 天");
  await sevenDays;
  assertReport(31, "操作 重开后的 30 天");
  assert.equal(range.value, "30");
  assert.equal(logType.value, "interaction");
});

test("AC-5 切换成员或登录失效时立即清空审计区，迟到的成功查询无法恢复旧报告", async t => {
  for (const reason of ["切换成员", "登录失效"]) {
    await t.test(reason, async t => {
      const { view, element, logType, respond, assertReport, assertEmpty } = await auditViewFixture(t);
      const initial = view.refresh();
      await respond("7", 2, "原成员");
      await initial;
      assertReport(2, "流程 原成员");
      assert.ok(element("#audit-status").textContent);

      const held = view.refresh();
      await Promise.resolve();
      view.invalidate();
      assertEmpty();
      logType.value = "interaction";
      logType.dispatchEvent(new Event("change"));
      assertEmpty();
      if (reason === "切换成员") {
        const current = view.refresh();
        // 两次查询的范围相同，先放行旧请求，验证它在新报告到达前也不能填回页面。
        await respond("7", 99, "迟到的原成员");
        await held;
        assertEmpty();
        await respond("7", 3, "当前成员");
        await current;
        assertReport(3, "操作 当前成员");
      } else {
        await respond("7", 99, "迟到的原成员");
        await held;
        assertEmpty();
      }
    });
  }
});

test("counts retries once and measures repeats and returns within a tab", () => {
  const audit = openActivityStore(":memory:", () => 100_000);
  const session = randomUUID();
  function record(input: object) {
    const event = readActivity({ id: randomUUID(), session, ...input });
    assert.ok(event);
    assert.ok(audit.recordActivity(event));
    return event;
  }
  try {
    const subject = randomUUID();
    const click = { kind: "ui.click", view: "decisions", control: "open-card", subject };
    const first = record({ ...click, elapsed: 100 });
    assert.ok(audit.recordActivity(first));
    record({ ...click, elapsed: 800 });
    record({ ...click, elapsed: 900, subject: randomUUID() });
    record({ ...click, elapsed: 1000, session: randomUUID() });
    record({ ...click, elapsed: 3500 });
    for (const [view, destination, elapsed] of [["home", "audit", 100], ["audit", "home", 800], ["home", "audit", 7000], ["audit", "home", 40000]]) {
      record({ kind: "ui.navigate", view, destination, elapsed });
    }
    record({ ...click, elapsed: 41_000 });
    record({ kind: "ui.navigate", view: "decisions", destination: "home", elapsed: 41_100 });
    record({ kind: "ui.navigate", view: "home", destination: "decisions", elapsed: 41_200 });
    record({ ...click, elapsed: 41_300 });
    const report = audit.report(1);
    assert.equal(report.totals["ui.click"], 7);
    assert.deepEqual({ ...report.clicks[0] }, { control: "open-card", count: 7, repeated: 1 });
    assert.deepEqual({ ...report.transitions[0] }, { first: "audit", second: "home", count: 4, reversals: 2 });
    assert.equal(report.interactions.length, 13);
  } finally {
    audit.close();
  }
});

test("uses configured audit windows including the exact boundary", () => {
  const thresholds = { repeatClickMs: 600, quickReturnMs: 1500, insightMinCount: 1 };
  const audit = openActivityStore(":memory:", () => 100_000, thresholds);
  const session = randomUUID();
  const click = { kind: "ui.click", view: "home", control: "open-home" };
  try {
    for (const input of [
      { ...click, elapsed: 0 }, { ...click, elapsed: 600 }, { ...click, elapsed: 1201 },
      { kind: "ui.navigate", view: "home", destination: "audit", elapsed: 2000 },
      { kind: "ui.navigate", view: "audit", destination: "home", elapsed: 3500 },
      { kind: "ui.navigate", view: "home", destination: "audit", elapsed: 5001 },
    ]) {
      const event = readActivity({ id: randomUUID(), session, ...input });
      assert.ok(event);
      assert.ok(audit.recordActivity(event));
    }
    const report = audit.report(1);
    assert.deepEqual(report.thresholds, thresholds);
    assert.deepEqual({ ...report.clicks[0] }, { control: "open-home", count: 3, repeated: 1 });
    assert.deepEqual({ ...report.transitions[0] }, { first: "audit", second: "home", count: 3, reversals: 1 });
  } finally {
    audit.close();
  }
});

test("counts recognized job statuses only for finished dispatches", () => {
  const audit = openActivityStore(":memory:", () => 100_000);
  try {
    const jobs = ["ready", "failed", "blocked", "ready", "blocked", "blocked", "skipped"]
      .map(status => ({ status }));
    audit.record({ kind: "dispatch.finished", details: { jobs } });
    audit.record({ kind: "dispatch.finished", details: { text: "历史派发记录" } });
    audit.record({ kind: "dispatch.started", details: { jobs } });

    const [started, legacy, finished] = audit.report(1).recent;
    assert.equal(finished?.kind, "dispatch.finished");
    assert.deepEqual(finished?.jobCounts, { ready: 2, failed: 1, blocked: 3 });
    assert.ok(legacy);
    assert.equal(legacy.kind, "dispatch.finished");
    assert.equal("jobCounts" in legacy, false);
    assert.ok(started);
    assert.equal(started.kind, "dispatch.started");
    assert.equal("jobCounts" in started, false);
  } finally {
    audit.close();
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
    assert.deepEqual(timeline[0]?.details, { text: [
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
    assert.deepEqual(events[0]?.details, { status: "interrupted", phase: "调研" });
    assert.equal(events.find(row => row.kind === "attempt.finished")?.attemptId, events.find(row => row.kind === "attempt.started")?.attemptId);
  } finally {
    audit.close();
  }
});
