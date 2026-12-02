import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openActivityStore } from "../src/audit/activity-store.mts";
import type { IssueTracker } from "../src/connections/issue-tracker.mts";
import type { CodexAttemptEvent } from "../src/execution/codex-command-attempt.mts";
import { createConversationFlows, type Flow, type StoredFlow } from "../src/planning/conversation-flow.mts";
import { createCodexInbox } from "../src/workbench/codex-inbox.mts";
import { createConversationDelivery, type IssueProposal } from "../src/workbench/conversation-delivery.mts";
import { createWorkbenchServer } from "../src/workbench/demo-server.mts";
import type { DecisionCard } from "../src/workbench/demo-state.mts";
import { createIssueDispatch, type Claim } from "../src/workbench/issue-dispatch.mts";

test("生成版的仓库来源固定在产物本身并跨两次重规划和重启", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-artifact-provenance-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "workbench.sqlite");
  const roots = [
    { repo: "fixture/first", revision: "a".repeat(40) },
    { repo: "fixture/second", revision: "b".repeat(40) },
    { repo: "fixture/third", revision: "c".repeat(40) },
  ];
  let baseline = roots[0];
  const open = (audit: ReturnType<typeof openActivityStore>) => createConversationFlows(
    async (_flow, phase) => phase.fields.map(field => field), 1, audit.record, async () => ({
      evidence: { plan: { status: "read" }, github: { status: "read", ...(baseline ? { repo: baseline.repo } : {}) },
        ...(baseline ? { repository: { revision: baseline.revision, commits: [] } } : {}) },
    }), audit.checkpoint<StoredFlow>("flows"));
  const audit = openActivityStore(file);
  const flows = open(audit);
  try {
    const flow = flows.begin("核对基线来源", "implementer");
    assert.ok(flow);
    await flows.settled();
    for (const next of roots.slice(1)) {
      baseline = next;
      assert.equal(flows.replan(flow, { batchId: randomUUID(), findings: "重新核对范围" }, "implementer"), 200);
      await flows.settled();
    }
  } finally { audit.close(); }
  const reopened = openActivityStore(file);
  try {
    const [flow] = open(reopened).list();
    assert.ok(flow);
    const versions = [...(flow.planHistory ?? []), ...flow.outputs.flatMap(output => output.artifacts)]
      .filter(artifact => artifact.kind === "requirements").map(artifact => artifact.repositorySource);
    assert.deepEqual(versions, roots);
  } finally { reopened.close(); }
});

test("损坏的对话状态能定位到 SQLite 行，且整区校验前不回写旧记录", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-invalid-checkpoint-"));
  const database = join(directory, "workbench.sqlite");
  const audit = openActivityStore(database);
  try {
    const checkpoint = audit.checkpoint<StoredFlow>("flows");
    const old: StoredFlow = { flow: {
      id: "original", title: "旧对话", prompt: "原需求", status: "running", outputs: [],
      source: { id: "original/request", kind: "request", version: 1, upstream: [] },
    } };
    assert.ok(checkpoint.save(old.flow.id, old));
    const writer = new DatabaseSync(database);
    try {
      const insert = writer.prepare("INSERT INTO workbench_checkpoints (area, id, version, payload) VALUES (?, ?, ?, ?)");
      const restore = () => createConversationFlows(async () => undefined, 1, audit.record, undefined, checkpoint);
      const remove = writer.prepare("DELETE FROM workbench_checkpoints WHERE area = ? AND id = ?");
      for (const { flow, field } of [
        { flow: { id: "broken" }, field: "flow.prompt" },
        { flow: { ...old.flow, id: "broken", project: {} }, field: "flow.project.plan" },
        { flow: { ...old.flow, id: "broken", project: {
          plan: { status: "unconfigured" }, github: { status: "unconfigured" }, relatedIssues: [null],
        } }, field: "flow.project.relatedIssues" },
      ]) {
        insert.run("flows", "broken", 1, JSON.stringify({ flow, raw: "fixture-private-payload" }));
        assert.throws(restore, (error: Error) => error.message.endsWith(`area="flows" id="broken" version=1 field=${field}`)
          && !error.message.includes("fixture-private-payload"));
        assert.deepEqual(checkpoint.load()[0], old);
        remove.run("flows", "broken");
      }
      insert.run("flows", "future", 9007199254740993n, "{}");
      assert.throws(restore, /版本不兼容。area="flows" id="future" version=9007199254740993/);
      remove.run("flows", "future");
      restore();
      assert.equal(checkpoint.load()[0]?.flow.status, "interrupted");
    } finally {
      writer.close();
    }
  } finally {
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("旧认领和选单沿用原授权，损坏的版本引用拦截本区恢复写入", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-github-checkpoints-"));
  const database = join(directory, "workbench.sqlite");
  let audit = openActivityStore(database);
  const tracker: IssueTracker = {
    repo: "a/b", candidates: async () => assert.fail("重启读取不应调用 GitHub"),
    read: async () => assert.fail("重启读取不应调用 GitHub"), account: async () => assert.fail("重启读取不应调用 GitHub"),
    assign: async () => assert.fail("重启读取不应重复指派"),
  };
  const approval = { flowId: "flow", planId: "flow/development-plan", version: 3, issueRevision: "revision" };
  const claim: Claim = { number: 1, title: "原 Issue", url: "https://github.com/a/b/issues/1", state: "OPEN", assignees: ["owner"],
    pulls: [], syncedAt: 0, requestId: "approved", phase: "claiming", claimedBy: "owner", account: "owner", approval };
  const approved: IssueProposal = { id: "approved", flowId: approval.flowId, actor: "owner", planId: approval.planId,
    version: approval.version, base: "base", status: "authorizing", createdAt: 0, approvedAt: 1, items: [1, 3].map(number => ({
      number, reason: "原范围", title: `Issue ${number}`, revision: approval.issueRevision, files: ["src/example.mts"],
      instructions: "原说明", dependsOn: [], issueText: "原正文", criteria: [], validation: [],
    })) };
  const unapproved: IssueProposal = { ...approved, id: "unapproved", flowId: "other", planId: "other/development-plan",
    status: "pending", items: [] };
  delete unapproved.approvedAt;
  const claims = () => audit.checkpoint<Claim>("github-issues:a/b");
  const proposals = () => audit.checkpoint<IssueProposal>("github-proposals:a/b");
  const restoreClaims = () => createIssueDispatch(tracker, claims(), async () => assert.fail("重启读取不应派发"), audit.record, 1);
  const restoreSelection = () => createConversationDelivery({ permits: () => true,
    suggest: async () => assert.fail("重启读取不应选单"), claimApproved: async () => assert.fail("重启读取不应认领"),
  }, proposals(), async () => assert.fail("重启读取不应调用选单模型"), async () => undefined, async () => ({}));
  try {
    assert.ok(claims().save("1", claim));
    assert.ok(proposals().save(approved.id, approved));
    assert.ok(proposals().save(unapproved.id, unapproved));
    audit.close();
    audit = openActivityStore(database);

    const writer = new DatabaseSync(database);
    try {
      const insert = writer.prepare("INSERT INTO workbench_checkpoints (area, id, version, payload) VALUES (?, ?, ?, ?)");
      const remove = writer.prepare("DELETE FROM workbench_checkpoints WHERE area = ? AND id = ?");
      const privatePayload = { private: "fixture-private-payload" };
      insert.run("github-issues:a/b", "2", 1, JSON.stringify({ ...claim, ...privatePayload }));
      assert.throws(restoreClaims, (error: Error) => error.message.endsWith('area="github-issues:a/b" id="2" version=1 field=number')
        && !error.message.includes(privatePayload.private));
      assert.deepEqual(claims().load()[0], claim);
      remove.run("github-issues:a/b", "2");

      insert.run("github-proposals:a/b", "broken", 1, JSON.stringify({ ...approved, ...privatePayload, id: "broken", version: 0 }));
      assert.throws(restoreSelection, (error: Error) => error.message.endsWith('area="github-proposals:a/b" id="broken" version=1 field=version')
        && !error.message.includes(privatePayload.private));
      assert.deepEqual(proposals().load().slice(0, 2), [approved, unapproved]);
      assert.deepEqual(audit.report(1).recent, []);
      remove.run("github-proposals:a/b", "broken");
    } finally {
      writer.close();
    }

    const dispatch = restoreClaims();
    const selection = restoreSelection();
    assert.deepEqual(dispatch.amendmentClaim(1), { ...claim, phase: "uncertain", claimUncertain: true });
    assert.equal(selection.publicationNeedsCheck(approved.id, approved.actor), true);
    assert.equal(selection.publicationNeedsCheck(unapproved.id, unapproved.actor), false);
    const flowFor = (proposal: IssueProposal): Flow => ({
      id: proposal.flowId, title: "旧需求", prompt: "原需求", status: "ready",
      source: { kind: "request", id: `${proposal.flowId}/request`, version: 1, upstream: [] },
      outputs: [{ title: "计划", artifacts: [{ kind: "development-plan", id: proposal.planId,
        version: proposal.version, upstream: [], sections: [] }] }],
    });
    assert.deepEqual(selection.statuses([flowFor(approved), flowFor(unapproved)], "owner")
      .map(({ flowId, approved, issues }) => ({ flowId, approved, issues })), [
      { flowId: approved.flowId, approved: true, issues: [1, 3] },
      { flowId: unapproved.flowId, approved: false, issues: [] },
    ]);
    const [restoredApproved, restoredUnapproved] = proposals().load();
    assert.deepEqual(restoredApproved, { ...approved, status: "uncertain", error: restoredApproved?.error });
    assert.deepEqual(restoredUnapproved, { ...unapproved, status: "uncertain", error: restoredUnapproved?.error });
    await selection.close();
    await dispatch.close();
  } finally {
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite 审计事件写入失败时回滚同一次状态更新", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-checkpoint-atomic-"));
  const database = join(directory, "workbench.sqlite");
  const audit = openActivityStore(database);
  const writer = new DatabaseSync(database);
  try {
    const checkpoint = audit.checkpoint<{ value: string }>("atomic");
    assert.ok(checkpoint.save("row", { value: "original" }, { kind: "request.submitted", details: { text: "原需求" } }));
    writer.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON activity_events
      WHEN NEW.kind = 'phase.started' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    assert.equal(checkpoint.save("row", { value: "changed" }, { kind: "phase.started" }), false);
    assert.deepEqual(checkpoint.load(), [{ value: "original" }]);
    assert.deepEqual(audit.report(1).recent.map(event => event.kind), ["request.submitted"]);
    writer.exec("DROP TRIGGER fail_audit");
    assert.ok(checkpoint.save("row", { value: "changed" }, { kind: "phase.started" }));
    assert.deepEqual(checkpoint.load(), [{ value: "changed" }]);
    assert.deepEqual(audit.report(1).recent.map(event => event.kind), ["phase.started", "request.submitted"]);
  } finally {
    writer.close();
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("决策终态写入失败时关闭原路由，恢复存储后只补写一次", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-decision-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "audit.sqlite");
  const audit = openActivityStore(database);
  const writer = new DatabaseSync(database);
  t.after(() => { writer.close(); audit.close(); });
  const store = audit.checkpoint<DecisionCard>("decisions");
  const requestId = randomUUID();
  let publish: (event: CodexAttemptEvent) => void = () => assert.fail("会话尚未启动");
  let deliveries = 0;
  const createInbox = () => createCodexInbox(directory, { limit: 1, answerMaxLength: 100, store, startAttempt: options => {
    publish = options.onEvent;
    return { answerQuestions() { deliveries += 1; return true; }, output: () => undefined,
      finished: new Promise(() => {}), close() {} };
  } });
  const inbox = createInbox();
  assert.equal(inbox.begin("核对决策终态"), 200);
  publish({ kind: "question-requested", requestId,
    questions: [{ id: "choice", title: "选项", prompt: "选一个", options: [], allowCustom: true }] });
  writer.exec(`CREATE TRIGGER fail_decision_answer BEFORE INSERT ON activity_events
    WHEN NEW.kind = 'decision.answered' BEGIN SELECT RAISE(FAIL, 'test'); END;`);
  assert.equal(inbox.submit(requestId, { choice: "选择" }), 503);
  assert.equal(inbox.snapshot().requests[0]?.status, "pending");
  assert.equal(deliveries, 0);
  writer.exec("DROP TRIGGER fail_decision_answer");
  assert.equal(inbox.submit(requestId, { choice: "选择" }), 200);
  writer.exec(`CREATE TRIGGER fail_decision_terminal BEFORE INSERT ON activity_events
    WHEN NEW.kind = 'decision.updated' BEGIN SELECT RAISE(FAIL, 'test'); END;`);
  publish({ kind: "question-cleared", requestId });
  assert.equal(inbox.snapshot().requests[0]?.status, "uncertain");
  assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, true);
  assert.equal(store.load()[0]?.status, "submitted");
  assert.equal(inbox.submit(requestId, { choice: "重复" }), 409);
  assert.equal(deliveries, 1);
  writer.exec("DROP TRIGGER fail_decision_terminal");
  assert.equal(inbox.snapshot().requests[0]?.status, "closed");
  assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, undefined);
  assert.equal(store.load()[0]?.status, "closed");
  assert.equal(createInbox().snapshot().requests[0]?.status, "closed");
  assert.equal(audit.report(1).recent.filter(event => event.kind === "decision.updated").length, 1);
  assert.equal(deliveries, 1);
});

test("重启后存储仍不可写时，从最后保存的答复意图显示待核对", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-decision-restart-"));
  const database = join(directory, "audit.sqlite");
  const audit = openActivityStore(database);
  const writer = new DatabaseSync(database);
  try {
    const store = audit.checkpoint<DecisionCard>("decisions");
    const id = randomUUID();
    assert.ok(store.save(id, { id, session: "原会话", title: "已提交问题", prompt: "验收请求",
      questions: [], status: "submitted", answers: { choice: "命中原会话" }, timeline: [] }));
    writer.exec(`CREATE TRIGGER fail_recovered_terminal BEFORE INSERT ON activity_events
      WHEN NEW.kind = 'decision.updated' BEGIN SELECT RAISE(FAIL, 'test'); END;`);
    const inbox = createCodexInbox(directory, { limit: 1, answerMaxLength: 100, store,
      startAttempt: () => assert.fail("重启不得启动原决策会话") });
    assert.equal(inbox.snapshot().requests[0]?.status, "uncertain");
    assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, true);
    assert.equal(store.load()[0]?.status, "submitted");
    assert.equal(inbox.submit(id, {}), 409);
    writer.exec("DROP TRIGGER fail_recovered_terminal");
    assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, undefined);
    assert.equal(store.load()[0]?.status, "uncertain");
    assert.equal(audit.report(1).recent.filter(event => event.kind === "decision.updated").length, 1);
  } finally {
    writer.close();
    audit.close();
    await rm(directory, { recursive: true, force: true });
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
      const { readFile } = await import("node:fs/promises");
      const { createContext, runInContext } = await import("node:vm");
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
      function element() {
        return {
          open: false, hidden: false, dataset: {}, children: [] as unknown[],
          append(...children: unknown[]) { this.children.push(...children); },
          replaceChildren(...children: unknown[]) { this.children = children; },
          showModal() { this.open = true; }, close() { this.open = false; },
          querySelector() { return element(); }, querySelectorAll() { return []; },
          after() {}, addEventListener() {}, setAttribute() {}, removeAttribute() {},
        };
      }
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
      });
      const script = await readFile(new URL("../src/workbench/public/app.mjs", import.meta.url), "utf8");
      const references = await readFile(new URL("../src/workbench/public/archive-references.mjs", import.meta.url), "utf8");
      runInContext(references.replace(/^export /, "") + "\n"
        + script.replace(/^(?:import [^\n]+\n)+/, "").replace(/\nrenderPage\(\);\nvoid refresh\(\);\s*$/, ""), browser);
      runInContext("render = () => archiveReferences.render(archiveReferences.current());", browser);
      const poll = (): Promise<void> => runInContext("refresh()", browser);
      const contents = (): string => runInContext("document.body.children[0].children[1].children.map(node => node.textContent).join('\\n')", browser);
      const renderedMember = (): string | undefined => runInContext("member?.id", browser);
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
