import { readWorkbenchPageScript } from "../fixtures/workbench/page.mts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import type { CodexAttemptEvent } from "../../src/execution/codex/attempt.mts";
import type { Flow, } from "../../src/planning/conversation/flow.mts";
import type { StoredFlow } from "../../src/planning/conversation/state.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import type { DecisionCard } from "../../src/workbench/decisions/demo.mts";

function element() {
  return {
    open: false, hidden: false, textContent: "", dataset: {}, children: [] as unknown[],
    append(...children: unknown[]) { this.children.push(...children); },
    replaceChildren(...children: unknown[]) { this.children = children; },
    showModal() { this.open = true; }, close() { this.open = false; },
    querySelector() { return element(); }, querySelectorAll() { return []; },
    after() {}, addEventListener() {}, setAttribute() {}, removeAttribute() {},
  };
}

test("AC-1 已派发既有工单和新建工单仅打开本仓本批可见列表", async () => {
  const [html, source] = await Promise.all([
    readFile(new URL("../../src/workbench/public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../../src/workbench/public/conversation/view.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(html, /<details id="conversation-issues"[^>]*>\s*<summary>本轮关联的 GitHub 工单<\/summary>/);
  type ElementStub = ReturnType<typeof element>;
  const elements = new Map<string, ElementStub>();
  function select(selector: string) {
    const existing = elements.get(selector);
    if (existing) return existing;
    const entry = element();
    elements.set(selector, entry);
    return entry;
  }
  const node = (tag: string, _className = "", textContent = "") => ({
    ...element(), tag, textContent, href: "", click() {},
  });
  const actionButton = (label: string, className: string, click: () => void) => ({
    ...node("button", className, label), click,
  });
  const opened: { repo: string; issues: number[] }[] = [];
  const github = {
    available: true,
    showIssues(repo: string, issues: number[]) { opened.push({ repo, issues: [...issues] }); },
  };
  const browser = createContext({ document: { querySelector: select } });
  const createView = runInContext(source.replace(/^export /gm, "") + "\ncreateConversationView", browser);
  const view = createView(node, actionButton, () => assert.fail("查看工单不应发起写请求"),
    github, element(), element(), element(), () => {}, () => {});
  const flow = (id: string, repo?: string) => ({
    id, status: "ready", prompt: id, outputs: [],
    project: { plan: { status: "unconfigured" }, github: repo ? { status: "read", repo } : { status: "unconfigured" } },
  });
  const first = flow("first", "team/first");
  const second = flow("second", "team/second");
  const existing = { flowId: first.id, status: "submitted", issues: [12, 13] };
  const created = { flowId: second.id, status: "submitted", createsIssues: true, issues: [27] };
  const snapshot = { issuePlans: [created, existing], requests: [], deliveryReviews: [], live: true };
  function render(current: ReturnType<typeof flow> | undefined, issuePlans: object[] = snapshot.issuePlans) {
    view.render(current, [], { ...snapshot, issuePlans });
  }
  const details = select("#conversation-issues");
  const list = select("#conversation-issue-list");
  const entries = () => list.children.map(row => (row as ElementStub).children[0] as ReturnType<typeof node>);
  function assertEmpty() {
    assert.equal(details.hidden, true);
    assert.equal(details.open, false);
    assert.equal(list.children.length, 0);
  }

  render(first);
  assert.equal(details.hidden, false);
  assert.deepEqual(entries().map(item => [item.tag, item.textContent, item.href]), [
    ["a", "#12", "https://github.com/team/first/issues/12"],
    ["a", "#13", "https://github.com/team/first/issues/13"],
    ["button", "查看工作台工单", ""],
  ]);
  const firstButton = entries()[2];
  assert.ok(firstButton);
  firstButton.click();
  assert.deepEqual(opened, [{ repo: "team/first", issues: [12, 13] }]);
  details.open = true;
  render(first);
  assert.equal(details.open, true);
  assert.equal(entries()[2], firstButton);

  render(second);
  assert.equal(details.open, false);
  assert.deepEqual(entries().map(item => item.href), ["https://github.com/team/second/issues/27", ""]);
  firstButton.click();
  assert.equal(opened.length, 1);
  const secondButton = entries()[1];
  assert.ok(secondButton);
  secondButton.click();
  assert.deepEqual(opened[1], { repo: "team/second", issues: [27] });
  render(second, [{ ...created, status: "uncertain" }]);
  assert.equal(entries()[0]?.textContent, "#27");

  for (const status of ["selecting", "reviewing", "pending", "authorizing", "blocked", "uncertain", "declined", "empty"]) {
    render(first, [{ ...existing, status }, created]);
    assertEmpty();
  }
  render(first);
  render(flow(first.id));
  assertEmpty();
  render(first);
  // 服务端已按成员过滤，其他对话的工单不能补入当前列表。
  render(first, [created]);
  assertEmpty();
  render(first, [{ ...existing, issues: [] }]);
  assertEmpty();
  render(second);
  github.available = false;
  render(second);
  assert.deepEqual(entries().map(item => item.tag), ["a"]);
  secondButton.click();
  assert.equal(opened.length, 2);
  github.available = true;
  render(first);
  const detached = entries()[2];
  assert.ok(detached);
  render(undefined);
  assertEmpty();
  detached.click();
  assert.equal(opened.length, 2);
});

test("AC-2 按当前提交汇总整批双项复核，轮询保留展开且切换清空旧结果", async t => {
  const [html, source] = await Promise.all([
    readFile(new URL("../../src/workbench/public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../../src/workbench/public/conversation/view.mjs", import.meta.url), "utf8"),
  ]);
  assert.match(html, /<details id="conversation-delivery-summary"[^>]*>\s*<summary id="conversation-delivery-counts">/);
  const elements = new Map<string, ReturnType<typeof element>>();
  function select(selector: string) {
    const existing = elements.get(selector);
    if (existing) return existing;
    const entry = element();
    elements.set(selector, entry);
    return entry;
  }
  const browser = createContext({ document: { querySelector: select } });
  const createView = runInContext(source.replace(/^export /gm, "") + "\ncreateConversationView", browser);
  const node = (_tag: string, _className = "", textContent = "") => ({ ...element(), textContent });
  const unexpected = () => assert.fail("渲染复核汇总不应发起写请求");
  const view = createView(node, node, unexpected, { available: false }, element(), element(), element(), () => {}, () => {});
  const flow = (id: string) => ({
    id, status: "ready", prompt: id, outputs: [],
    project: { plan: { status: "unconfigured" }, github: { status: "read", repo: `team/${id}` } },
  });
  const first = flow("first");
  const second = flow("second");
  const batch = { flowId: first.id, status: "submitted", issues: [12, 13, 14, 15, 16, 17, 18, 19] };
  const other = { flowId: second.id, status: "submitted", createsIssues: true, issues: [12, 21] };
  const head = "a".repeat(40);
  const oldHead = "b".repeat(40);
  const pullFor = (number: number) => number + 100;
  const finding = (summary: string, status: "pass" | "block" = "pass") => ({ status, summary, evidence: [] });
  const receipt = (number: number) => ({
    current: true, status: "pass",
    key: { repo: first.project.github.repo, issue: number, pull: pullFor(number), head,
      plan: { id: `${first.id}/development-plan`, version: 1 } },
    implementation: finding("实现符合工单范围"),
    requirements: { criteria: [
      { criterion: "AC-1", ...finding("首项验收通过") },
      { criterion: "AC-2", ...finding("第二项验收通过") },
    ] },
  });
  const entry = (number: number, reviews: object[] = [receipt(number)]) => ({
    number, pull: pullFor(number), head, running: false, unavailable: false, reviews,
  });
  const withProof = (number: number, expiresAt: string) => {
    const ordinary = receipt(number);
    return { ...ordinary, key: { ...ordinary.key, verification: { expiresAt } } };
  };
  const ordinary = receipt(12);
  const blocked = receipt(13);
  const differentHead = receipt(18);
  const reviews = [
    entry(12, [
      { ...ordinary, key: { ...ordinary.key, repo: second.project.github.repo } },
      { ...ordinary, key: { ...ordinary.key, issue: 99 } },
      { ...ordinary, key: { ...ordinary.key, pull: pullFor(99) } },
      ordinary,
    ]),
    entry(13, [{ ...blocked, status: "block", requirements: { criteria: [
      ...blocked.requirements.criteria.slice(0, 1),
      { criterion: "AC-2", ...finding("第二项验收未通过", "block") },
    ] } }]),
    entry(14, [{ ...receipt(14), current: false }]),
    { ...entry(15), running: true },
    { ...entry(16), unavailable: true },
    entry(17, [withProof(17, "2999-01-01T00:00:00.000Z")]),
    entry(18, [{ ...differentHead, key: { ...differentHead.key, head: oldHead } }]),
    entry(99),
  ];
  function render(current: ReturnType<typeof flow> | undefined, receipts: object[], issuePlans = [batch, other]) {
    view.render(current, [], {
      issuePlans, deliveryReviews: [{ flowId: first.id, reviews: receipts }], requests: [], live: true,
    });
  }
  const details = select("#conversation-delivery-summary");
  const counts = select("#conversation-delivery-counts");
  const next = select("#conversation-delivery-next");
  const list = select("#conversation-delivery-issues");
  const proofs = select("#conversation-delivery-proofs");
  const labels = () => list.children.map(child => (child as ReturnType<typeof node>).textContent);

  render(first, reviews);
  assert.equal(details.hidden, false);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 2/8 · 需求通过 1/8 · 双项通过 1/8");
  assert.equal(next.textContent, "先处理 #13 的复核阻塞。");
  assert.deepEqual(labels(), ["#13 · 复核阻塞", "#14 · 尚未复核", "#15 · 复核中",
    "#16 · 复核回执不可用", "#17 · 附加证明待核对", "#18 · 尚未复核",
    "#19 · 尚未复核", "#12 · 双项通过"]);
  assert.equal(proofs.hidden, false);
  assert.equal(proofs.textContent, "附加证明 · #17");

  details.open = true;
  const originalRows = list.children;
  render(first, reviews);
  assert.equal(details.open, true);
  assert.equal(list.children, originalRows);
  render(first, batch.issues.map(number => entry(number)));
  assert.equal(details.open, true);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 8/8 · 需求通过 8/8 · 双项通过 8/8");
  assert.equal(next.textContent, "全批双项复核通过，请核对验收记录。");
  assert.equal(proofs.hidden, true);
  assert.equal(proofs.textContent, "");

  const singleIssue = [{ ...batch, issues: [12] }];
  render(first, [entry(12, [ordinary, { ...ordinary }])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 0/1 · 需求通过 0/1 · 双项通过 0/1");
  assert.deepEqual(labels(), ["#12 · 尚未复核"]);

  render(first, [entry(12, [{ ...ordinary, status: "incomplete" }])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 1/1 · 需求通过 1/1 · 双项通过 0/1");
  render(first, [entry(12, [{ ...ordinary, requirements: { criteria: [] } }])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 1/1 · 需求通过 0/1 · 双项通过 0/1");

  render(first, [entry(12, [withProof(12, "2000-01-01T00:00:00.000Z")])], singleIssue);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 0/1 · 需求通过 0/1 · 双项通过 0/1");
  assert.deepEqual(labels(), ["#12 · 附加证明待核对"]);

  render(first, reviews);
  render(second, reviews);
  assert.equal(details.open, false);
  assert.equal(counts.textContent, "整批交付复核 · 实现通过 0/2 · 需求通过 0/2 · 双项通过 0/2");
  assert.equal(next.textContent, "核对 #12、#21 的当前提交双项复核。");
  assert.deepEqual(labels(), ["#12 · 尚未复核", "#21 · 尚未复核"]);
  assert.equal(proofs.hidden, true);
  assert.equal(proofs.textContent, "");

  details.open = true;
  render(second, reviews, [batch, { ...other, status: "uncertain" }]);
  assert.equal(details.hidden, true);
  assert.equal(details.open, false);
  assert.equal(counts.textContent, "整批交付复核");
  assert.equal(next.textContent, "");
  assert.deepEqual(labels(), []);

  await t.test("AC-2 当前提交的附加证明回执保留阻塞且不增加通过数", () => {
    const requirementsBlock = (number: number) => {
      const review = withProof(number, "2000-01-01T00:00:00.000Z");
      return { ...review, status: "block", requirements: { criteria: [
        ...review.requirements.criteria.slice(0, 1),
        { criterion: "AC-2", ...finding("第二项验收未通过", "block") },
      ] } };
    };
    const implementationBlock = withProof(18, "2999-01-01T00:00:00.000Z");
    const stale = requirementsBlock(14);
    render(first, [entry(12)]);
    const ordinaryCounts = counts.textContent;

    render(first, [
      entry(12),
      entry(14, [{ ...stale, key: { ...stale.key, head: oldHead } }]),
      { ...entry(15, [requirementsBlock(15)]), running: true },
      { ...entry(16, [requirementsBlock(16)]), unavailable: true },
      entry(17, [requirementsBlock(17)]),
      entry(18, [{ ...implementationBlock, status: "block", implementation: finding("实现存在阻塞", "block") }]),
    ]);
    assert.equal(counts.textContent, ordinaryCounts);
    assert.equal(counts.textContent, "整批交付复核 · 实现通过 1/8 · 需求通过 1/8 · 双项通过 1/8");
    assert.equal(next.textContent, "先处理 #17、#18 的复核阻塞。");
    assert.deepEqual(labels(), ["#17 · 复核阻塞 · 附加证明待核对", "#18 · 复核阻塞 · 附加证明待核对",
      "#13 · 尚未复核", "#14 · 尚未复核", "#15 · 复核中", "#16 · 复核回执不可用",
      "#19 · 尚未复核", "#12 · 双项通过"]);
    assert.equal(proofs.hidden, false);
    assert.equal(proofs.textContent, "附加证明 · #17、#18");
  });
});

test("工作台从 SQLite 恢复固定计划摘要，兼容旧记录并拒绝不可信摘要", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-plan-digest-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const beginAttempt = () => assert.fail("恢复已完成的对话不应重新规划");
  const valid = { status: "read", path: "docs/plan.md", sha256: "a".repeat(64) } as const;
  const legacy = { status: "read", path: "docs/plan.md" } as const;
  function seed(database: string, id: string, plan: NonNullable<Flow["project"]>["plan"]) {
    const store = openActivityStore(database);
    try {
      assert.ok(store.checkpoint<StoredFlow>("flows").save(id, { flow: {
        id, title: id, prompt: "核对计划版本", status: "ready", outputs: [],
        source: { id: `${id}/request`, kind: "request", version: 1, upstream: [] },
        project: { plan, github: { status: "unconfigured" } },
      } }));
    } finally {
      store.close();
    }
  }
  const database = join(workspace, "valid.sqlite");
  seed(database, "current", valid);
  seed(database, "legacy", legacy);
  const server = createWorkbenchServer(undefined, [workspace, beginAttempt], database);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/decisions`);
    assert.equal(response.status, 200);
    const { flows } = await response.json() as { flows: Flow[] };
    assert.deepEqual(flows.find(flow => flow.id === "current")?.project?.plan, valid);
    assert.deepEqual(flows.find(flow => flow.id === "legacy")?.project?.plan, legacy);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  for (const invalid of [
    { ...valid, sha256: "A".repeat(64) },
    { ...valid, sha256: "abc" },
    { status: "unavailable", path: valid.path, sha256: valid.sha256 } as const,
    { status: "read", sha256: valid.sha256 } as const,
  ]) {
    const corrupt = join(workspace, "invalid.sqlite");
    seed(corrupt, "invalid", invalid);
    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], corrupt), /field=flow\.project\.plan/);
  }
});

test("restores interrupted planning and receipt state without redelivering a stale answer", { timeout: 12000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-recovery-"));
  const database = join(workspace, "existing.sqlite");
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  const beginAttempt: NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]> = options => {
    const clarify = options.prompt.includes("阶段「需求澄清」");
    let finish!: (status: "completed" | "needs-reconciliation") => void;
    const finished = new Promise<"completed" | "needs-reconciliation">(resolve => { finish = resolve; });
    const requestId = randomUUID();
    let sent = false;
    const publish = (kind: "question-cleared" | "question-expired" | "question-uncertain") => options.onEvent({ kind, requestId });
    phases.push(clarify ? "clarify" : "output");
    queueMicrotask(() => {
      if (!clarify) return finish("completed");
      const event: CodexAttemptEvent = { kind: "question-requested", requestId, questions: [
        { id: "scope", title: "范围", prompt: "请选择范围。", allowCustom: true, options: [] },
        { id: "mode", title: "演示模式", prompt: "请选择演示模式。", allowCustom: true, options: [] },
      ] };
      options.onEvent(event);
      disconnect = () => {
        publish(sent ? "question-uncertain" : "question-expired");
        finish("needs-reconciliation");
      };
    });
    return {
      finished,
      close() {
        if (clarify) publish(sent ? "question-uncertain" : "question-expired");
        finish("needs-reconciliation");
      },
      output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, "已核对依据"]))),
      answerQuestions(id, answer) {
        if (id !== requestId) return false;
        sent = true;
        delivered.push(answer);
        if (delivered.length === 2) {
          publish("question-cleared");
          finish("completed");
        }
        return true;
      },
    };
  };
  const phases: string[] = [];
  const delivered: unknown[] = [];
  let disconnect: (() => void) | undefined;
  let server: ReturnType<typeof createWorkbenchServer> | undefined;
  let origin = "";
  async function start() {
    server = createWorkbenchServer(undefined, [workspace, beginAttempt], database, { members });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    origin = `http://127.0.0.1:${address.port}`;
  }
  async function close() {
    if (!server) return;
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  const identity = (role: keyof typeof members) => `Basic ${Buffer.from(`${role}:${members[role]}`).toString("base64")}`;
  const post = (path: string, data?: object, role: keyof typeof members = "implementer") => fetch(origin + path, {
    method: "POST", headers: { origin, authorization: identity(role), ...(data ? { "Content-Type": "application/json" } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const read = async () => {
    const response = await fetch(`${origin}/api/decisions`, { headers: { authorization: identity("implementer") } });
    assert.equal(response.status, 200);
    return response.json() as Promise<{ flows: Flow[]; requests: DecisionCard[] }>;
  };
  async function until<T>(lookup: (snapshot: Awaited<ReturnType<typeof read>>) => T | undefined) {
    for (let index = 0; index < 80; index++) {
      const result = lookup(await read());
      if (result !== undefined) return result;
      await delay(20);
    }
    assert.fail("等待恢复状态超时");
  }
  try {
    await start();
    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], database, { members }), /另一个工作台/);
    const initial = await post("/api/workflows", { prompt: "B4 验收样例" });
    assert.equal(initial.status, 200);
    const { flowId } = await initial.json() as { flowId: string };
    const path = `/api/workflows/${flowId}/resume`;
    const mode = "选择本机演示";
    const answer = (id: string, scope: string) => post(`/api/decisions/${id}/answer`, { scope, mode });
    const first = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    const request = { id: `${flowId}/request`, version: 1 };
    const requirements = { id: `${flowId}/requirements`, version: 1 };
    const source = { phase: "需求澄清", request, requirements };
    assert.deepEqual(first.clarificationOrigin, source);
    const original = (await read()).flows[0]?.outputs[0];
    assert.ok(original);
    const writer = new DatabaseSync(database);
    try {
      writer.exec("BEGIN IMMEDIATE");
      assert.equal((await answer(first.id, "未持久化的答复")).status, 503);
      assert.deepEqual(delivered, []);
    } finally {
      writer.close();
    }
    assert.equal((await answer(first.id, "已发出但无回执")).status, 200);
    await close();

    assert.throws(() => createWorkbenchServer(undefined, [workspace, beginAttempt], database), /成员登录模式不一致/);
    await start();
    const afterRestart = await read();
    assert.equal(afterRestart.flows[0]?.status, "interrupted");
    assert.deepEqual(afterRestart.flows[0]?.outputs, [original]);
    assert.equal(afterRestart.requests[0]?.status, "uncertain");
    assert.deepEqual(afterRestart.requests[0]?.clarificationOrigin, source);
    assert.equal((await fetch(`${origin}/api/decisions`)).status, 401);
    assert.equal((await post(path, undefined, "reviewer")).status, 403);
    assert.equal((await answer(first.id, "旧答复")).status, 409);
    assert.equal((await post(path)).status, 200);
    assert.equal((await post(path)).status, 409);
    const second = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    assert.notEqual(second.id, first.id);
    assert.ok(disconnect);
    disconnect();
    await until(snapshot => snapshot.flows[0]?.status === "interrupted" ? true : undefined);
    assert.equal((await read()).requests[1]?.status, "expired");
    assert.equal((await answer(second.id, "旧答复")).status, 409);
    assert.equal((await post(path)).status, 200);
    const third = await until(snapshot => snapshot.requests.find(card => card.status === "pending"));
    assert.notEqual(third.id, second.id);
    assert.equal((await answer(third.id, "新会话的确认")).status, 200);
    const ready = await until(snapshot => snapshot.flows.find(flow => flow.status === "ready"));
    assert.deepEqual(ready.outputs[0], original);
    assert.deepEqual(ready.clarifications, [
      { cardId: third.id, questionId: "scope", question: "请选择范围。", answer: "新会话的确认", origin: source },
      { cardId: third.id, questionId: "mode", question: "请选择演示模式。", answer: mode, origin: source },
    ]);
    for (const artifact of ready.outputs.slice(1).flatMap(output => output.artifacts)) {
      assert.deepEqual(artifact.clarificationInputs, [
        { cardId: third.id, questionId: "scope" }, { cardId: third.id, questionId: "mode" },
      ]);
    }
    assert.deepEqual(phases, ["output", "clarify", "clarify", "clarify", "output", "output", "output"]);
    assert.deepEqual(delivered, [{ scope: "已发出但无回执", mode }, { scope: "新会话的确认", mode }]);

    await t.test("归档只读引用拒绝错误目标和身份变化前的迟到快照", async () => {
      const fetchSnapshot = (role: keyof typeof members) => fetch(`${origin}/api/decisions`, {
        headers: { Authorization: identity(role) },
      });
      const authenticated = await fetchSnapshot("implementer");
      const reviewer = await fetchSnapshot("reviewer");
      assert.equal(authenticated.status, 200);
      assert.equal(reviewer.status, 200);
      const snapshot = await authenticated.clone().json() as Awaited<ReturnType<typeof read>>;
      const reviewed = await reviewer.clone().json() as typeof snapshot;
      const card = snapshot.requests.find(entry => entry.id === third.id);
      assert.equal(card?.status, "closed");
      assert.deepEqual(card?.answers, { scope: "新会话的确认", mode });
      assert.deepEqual(reviewed.requests.find(entry => entry.id === third.id), card);
      const pendingCount = snapshot.requests.filter(entry => entry.status === "pending").length;

      // 使用真实 HTTP 快照驱动前端轮询。这里只替换归档视图及浏览器 DOM。
      const route = (questionId: string, version = requirements.version) => `#reference=${encodeURIComponent(JSON.stringify([
        [flowId, requirements.id, version, 0, 0], ["clarification", third.id, questionId],
      ]))}`;
      const location = { hash: route("mode") };
      let nextRead = () => Promise.resolve(authenticated);
      const browser = createContext({
        location, AbortSignal, fetch: () => nextRead(), setTimeout: () => 0, clearTimeout: () => {},
        document: { ...element(), body: element(), createElement: element }, window: element(), matchMedia: element,
        createArchive: () => ({ show() {} }), createAuditView: () => ({}), createDispatchPanel: () => ({}),
        createMonitorView: () => ({}), createGithubPanel: () => ({ setAvailable() {} }),
        renderQualityDetails() {}, renderDeliveryReviews() {},
      });
      const script = await readWorkbenchPageScript();
      const references = await readFile(new URL("../../src/workbench/public/archive/references.mjs", import.meta.url), "utf8");
      runInContext(references.replace(/^export /, "") + "\n"
        + script.replace(/\nrenderPage\(\);\nvoid refresh\(\);\s*$/, ""), browser);
      runInContext("render = () => archiveReferences.render(archiveReferences.current());", browser);
      const poll = (): Promise<void> => runInContext("refresh()", browser);
      const contents = (): string => runInContext("document.body.children[0].children[1].children.map(node => node.textContent).join('\\n')", browser);
      const renderedMember = (): string | undefined => runInContext("state.member?.id", browser);
      const reroute = (hash: string) => { location.hash = hash; runInContext("render()", browser); };
      function holdPoll() {
        let release!: (response: Response) => void;
        nextRead = () => new Promise(resolve => { release = resolve; });
        const finished = poll();
        return async (response: Response) => { release(response); await finished; };
      }

      await poll();
      assert.match(contents(), /需求说明 v1\n请选择演示模式。\n选择本机演示/);
      assert.doesNotMatch(contents(), /新会话的确认/);
      reroute(route("不存在的问题"));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode", requirements.version + 1));
      assert.equal(contents(), "此引用当前不可查看");
      reroute(route("mode"));
      assert.match(contents(), /选择本机演示/);

      const staleOwner = await fetchSnapshot("implementer");
      const switchMember = holdPoll();
      const releaseOwner = holdPoll();
      await switchMember(reviewer);
      assert.equal(renderedMember(), "reviewer");
      assert.match(contents(), /选择本机演示/);
      const confirmReviewer = holdPoll();
      await confirmReviewer(await fetchSnapshot("reviewer"));
      await releaseOwner(staleOwner);
      assert.equal(renderedMember(), "reviewer");
      assert.match(contents(), /选择本机演示/);

      const staleReviewer = await fetchSnapshot("reviewer");
      const unauthorized = await fetch(`${origin}/api/decisions`);
      assert.equal(unauthorized.status, 401);
      const expireMember = holdPoll();
      const releaseReviewer = holdPoll();
      await expireMember(unauthorized);
      assert.equal(contents(), "此引用当前不可查看");
      await releaseReviewer(staleReviewer);
      assert.equal(renderedMember(), undefined);
      assert.equal(contents(), "此引用当前不可查看");
      nextRead = () => fetchSnapshot("implementer");
      await poll();
      assert.match(contents(), /选择本机演示/);
      assert.equal((await read()).requests.filter(entry => entry.status === "pending").length, pendingCount);
    });
  } finally {
    await close();
    await rm(workspace, { recursive: true, force: true });
  }
});
