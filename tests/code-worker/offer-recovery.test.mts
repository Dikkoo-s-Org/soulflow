import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest } from "../../src/execution/code-worker/protocol.mts";
import { repo, first, digest, revalidate, work, database } from "./fixtures.mts";
import { openActivityStore } from "../../src/audit/store.mts";
import type { DeliveryTracker } from "../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan } from "../../src/planning/conversation/flow.mts";
import { evaluateResearchReport, researchReport } from "../../src/planning/conversation/research-evaluation.mts";
import type { BatchEvidence, ResearchConclusion, ResearchEvaluator, StoredFlow } from "../../src/planning/conversation/state.mts";
import { reviewedSelection, type IssueProposal } from "../../src/planning/conversation/delivery-loop.mts";
import { readGitHubSelection } from "../../src/planning/github-selection.mts";
import { qualityPacket, reviewQuality } from "../../src/planning/tickets/quality.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { proposalCheckpoint, storedProposalField } from "../../src/workbench/conversation/proposal.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { makeIssue } from "../conversation/fixtures/batch.mts";

test("[Issue #513] 工作台绑定任务证据，重启后保留历史并按成员归属拒绝请求", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-evidence-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "activity.sqlite");
  const proposalArea = "github-proposals:a/b";
  const claimArea = "github-issues:a/b";
  const members = { implementer: randomUUID(), reviewer: randomUUID(), other: randomUUID() };
  const identity = (role: keyof typeof members) =>
    `Basic ${Buffer.from(`${role}:${members[role]}`).toString("base64")}`;
  const variants = ["supported", "refuted", "conflicting", "insufficient", "empty", "missing", "failed", "invalid", "missing-sources"] as const;
  type Variant = (typeof variants)[number];
  const revision = "a".repeat(40);
  const sources = { "docs/one.md": "第一份固定来源的内容。", "docs/two.md": "第二份独立来源的内容。" };
  const issues = [1, 2, 3].map(number => makeIssue(number));
  const assigned: number[] = [];
  let planningAttempts = 0;
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "member", candidates: async () => structuredClone(issues),
    async read(number) {
      const issue = issues.find(row => row.number === number);
      assert.ok(issue);
      return structuredClone(issue);
    },
    async assign(number) { assigned.push(number); },
    delivery: {
      async checkout() { return assert.fail("绑定及拒绝请求不能检出源码"); },
      async publish() { return assert.fail("绑定及拒绝请求不能发布"); },
      async find() { return undefined; },
    },
  };
  const fixtureEvaluator = (variant: Variant): ResearchEvaluator => ({
    async readSources() { return variant === "missing-sources" ? { "docs/two.md": sources["docs/two.md"] } : sources; },
    async evaluate(input) {
      const run = { kind: "controlled" as const, model: null, budget: null,
        elapsedMs: null, timeoutMs: null, usage: null, cost: null };
      if (variant === "failed") return { run, receipt: {}, failed: true };
      if (variant === "invalid") return { run, receipt: {} };
      const section = input.report.sections[0];
      assert.ok(section);
      const judgment = variant === "missing" || variant === "missing-sources" ? "insufficient" : variant;
      const evidence = (judgment === "conflicting" ? input.sources : input.sources.slice(0, 1))
        .map((source, index) => ({ sourceId: source.id, revision: source.revision, sha256: source.sha256,
          status: source.status, quote: source.text ?? null,
          relation: source.status !== "read" ? "context" as const
            : judgment === "refuted" || judgment === "conflicting" && index === 1 ? "refutes" as const : "supports" as const }));
      const conclusion: ResearchConclusion = { id: `${input.report.id}@${input.report.version}:c1`,
        questionId: input.question.id, locator: { section: 0, start: 0, end: section.text.length, quote: section.text },
        nature: "inference", judgment, evidence, reason: "受控逐项评价。", followUp: "补查适用条件与独立材料。", checks: null };
      return { run, receipt: { report: { id: input.report.id, version: input.report.version, sha256: input.report.sha256 },
        questionId: input.question.id, questionType: "answer", conclusions: [conclusion] } };
    },
  });
  const seed = openActivityStore(path);
  const rows: { variant: Variant; owner: string; flow: StoredFlow["flow"]; proposal: IssueProposal;
    reference: { reportId: string; reportVersion: number; reportSha256: string; conclusionId: string | null } }[] = [];
  try {
    for (const variant of variants) {
      for (const owner of variant === "supported" ? ["implementer", "other"] : ["implementer"]) {
        const flow = await readyQualityFlow("核对资料并实施三个已有工单。");
        flow.requestedBy = owner;
        flow.project = { plan: { status: "unconfigured" }, github: { status: "read", repo: "a/b" },
          repository: { revision, commits: [] }, planningSources: { omitted: 0,
            files: Object.entries(sources).map(([sourcePath, text]) => ({ path: sourcePath, status: "read" as const,
              bytes: Buffer.byteLength(text), sha256: contentDigest(text) })) } };
        const report = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "research");
        const plan = currentDevelopmentPlan(flow);
        assert.ok(report && plan);
        report.repositorySource = { repo: "a/b", revision };
        delete report.researchEvaluation;
        if (variant !== "missing") report.researchEvaluation = await evaluateResearchReport(flow, report, fixtureEvaluator(variant));
        assert.equal(report.researchEvaluation?.state, variant === "missing" ? undefined
          : ["failed", "invalid", "missing-sources"].includes(variant) ? variant : "evaluated");
        const items = readGitHubSelection(JSON.stringify({ issues: [1, 2, 3].map(number => ({ number,
          reason: "实施确认范围。", instructions: "按验收步骤实施。", files: [`src/task${number}.mts`],
          sourcePaths: [], dependsOn: number === 3 ? [2] : [], criteria: ["AC-1"], validation })) }),
        issues, new Set([1, 2, 3].map(number => `src/task${number}.mts`)), ["AC-1"]);
        assert.notEqual(items, "new");
        const proposal: IssueProposal = { id: randomUUID(), flowId: flow.id, actor: owner,
          planId: plan.id, version: plan.version, base: revision, items, status: "pending", createdAt: 1 };
        const tickets = items.map(item => ({ id: String(item.number), title: item.title,
          instructions: item.instructions, paths: item.files, ...(item.sourcePaths ? { sources: item.sourcePaths } : {}),
          dependsOn: item.dependsOn.map(String), criteria: item.criteria, validation: item.validation,
          issue: { revision: item.revision, text: item.issueText } }));
        proposal.quality = await reviewQuality(qualityPacket(flow, revision, proposal.id, tickets),
          reviewedSelection(proposal), passingQualityReview, new AbortController().signal);
        const reference = { reportId: report.id, reportVersion: report.version,
          reportSha256: researchReport(report).sha256, conclusionId: report.researchEvaluation?.conclusions[0]?.id ?? null };
        assert.ok(seed.checkpoint<StoredFlow>("flows").save(flow.id, { flow }));
        assert.ok(seed.checkpoint<IssueProposal>(proposalArea).save(proposal.id, proposalCheckpoint(proposal)));
        rows.push({ variant, owner, flow, proposal, reference });
      }
    }
  } finally { seed.close(); }
  const createServer = () => createWorkbenchServer(undefined, [root, () => {
    planningAttempts++;
    return assert.fail("绑定及拒绝请求不能触发重新规划");
  }, fixtureEvaluator("supported")], path, {
    members: { implementer: members.implementer, reviewer: members.reviewer, additionalImplementers: { other: members.other } },
    issueTracker: tracker, memberTrackers: new Map([["implementer", tracker], ["other", tracker]]),
    verifyIssue: async () => assert.fail("不能进入只读工单执行"), qualityReviewer: passingQualityReview,
    issueDelivery: { conversation: true, specs: new Map(), image: "unused-fixture", timeoutMs: 5000, pollMs: 60_000 },
  });
  let server = createServer();
  const close = async () => {
    if (!server.listening) return;
    const completed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await completed;
  };
  t.after(close);
  const listen = async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    return `http://127.0.0.1:${address.port}`;
  };
  let origin = await listen();
  const request = (row: (typeof rows)[number], body: object, role: keyof typeof members | null = "implementer") =>
    fetch(`${origin}/api/workflows/${row.flow.id}/task-evidence`, { method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json", ...(role ? { Authorization: identity(role) } : {}) },
      body: JSON.stringify({ batchId: row.proposal.id, version: row.proposal.version, ...body }) });
  const bindings = (row: (typeof rows)[number]) => [1, 2, 3].map(number => ({ task: String(number),
    dependsOn: number === 3 ? ["2"] : [], conclusions: number === 2 ? [row.reference] : [] }));
  const read = async (row: (typeof rows)[number]) => {
    const response = await request(row, { operation: "read" });
    assert.equal(response.status, 200);
    return (await response.json() as { taskEvidence: BatchEvidence }).taskEvidence;
  };
  const expected = new Map<string, BatchEvidence>();
  for (const row of rows.filter(item => item.owner === "implementer")) {
    await t.test(`[AC-1] [Issue #513] ${row.variant} 经实际 HTTP 绑定后完整回读任务、依赖与验收归属`, async () => {
      assert.equal((await request(row, { operation: "bind", revision: 0, bindings: bindings(row) })).status, 200);
      const evidence = await read(row);
      assert.deepEqual(evidence.bindings, bindings(row));
      assert.equal(evidence.history.length, 1);
      const frame = evidence.history[0];
      assert.ok(frame);
      assert.equal(frame.operation, "bind");
      assert.equal(frame.revision, 1);
      const waiting = row.variant !== "supported";
      assert.deepEqual(frame.tasks.map(task => [task.task, task.dependsOn, task.criteria, task.status, task.approved]), [
        ["1", [], ["AC-1"], "ready", undefined],
        ["2", [], ["AC-1"], waiting ? "waiting" : "ready", undefined],
        ["3", ["2"], ["AC-1"], waiting ? "waiting" : "ready", undefined],
      ]);
      const direct = frame.tasks[1], child = frame.tasks[2];
      assert.ok(direct && child);
      assert.deepEqual(direct.sources, [row.reference]);
      assert.deepEqual(child.sources, [row.reference]);
      assert.deepEqual(direct.conclusions[0], { ...row.reference,
        evaluationState: row.variant === "missing" ? "missing"
          : ["failed", "invalid", "missing-sources"].includes(row.variant) ? row.variant : "evaluated",
        ...(["missing", "failed", "invalid"].includes(row.variant) ? {} : {
          nature: "inference", judgment: row.variant === "missing-sources" ? "insufficient" : row.variant,
        }) });
      if (waiting) {
        assert.deepEqual(direct.waits[0]?.via, ["2"]);
        assert.deepEqual(child.waits[0]?.via, ["3", "2"]);
        assert.deepEqual(child.waits[0]?.reference, row.reference);
        assert.ok(child.waits[0]?.reason && child.waits[0]?.followUp);
      } else {
        assert.deepEqual(direct.waits, []);
        assert.deepEqual(child.waits, []);
      }
      assert.deepEqual(evidence.starts, []);
      expected.set(row.proposal.id, structuredClone(evidence));
    });
  }
  const owned = rows.find(row => row.owner === "implementer" && row.variant === "supported");
  const foreign = rows.find(row => row.owner === "other");
  assert.ok(owned && foreign);
  // 先让归属人成功读到同一批次，避免把数据丢失导致的 404 误认为成员隔离生效。
  assert.equal((await request(foreign, { operation: "read" }, "other")).status, 200);
  await close();
  server = createServer();
  origin = await listen();
  assert.equal(expected.size, variants.length);
  for (const row of rows.filter(item => item.owner === "implementer")) {
    assert.deepEqual(await read(row), expected.get(row.proposal.id));
  }
  assert.equal((await request(foreign, { operation: "read" }, "other")).status, 200);
  for (const [label, row, role, status] of [
    ["未登录", owned, null, 401], ["复核成员角色不足", owned, "reviewer", 403],
    ["实施成员访问另一成员批次", foreign, "implementer", 404],
    ["其他实施成员访问已绑定批次", owned, "other", 404],
  ] as const) {
    for (const operation of ["read", "bind", "supplement", "approve"] as const) {
      await t.test(`[AC-3] [Issue #513] ${label} 的 ${operation} 请求被拒绝且不改变历史或认领`, async () => {
        const response = await request(row, { operation, revision: row === owned ? 1 : 0,
          bindings: bindings(row), reference: row.reference, text: "待服务端核对的补充依据。", task: "2" }, role);
        assert.equal(response.status, status);
        assert.deepEqual(await read(owned), expected.get(owned.proposal.id));
        assert.deepEqual(assigned, []);
        assert.equal(planningAttempts, 0);
      });
    }
  }
  await close();
  const restored = openActivityStore(path);
  try {
    const proposals = restored.checkpoint<IssueProposal>(proposalArea).load(storedProposalField);
    assert.equal(proposals.length, rows.length);
    for (const row of rows) {
      const proposal = proposals.find(item => item.id === row.proposal.id);
      assert.ok(proposal);
      const taskEvidence = expected.get(row.proposal.id);
      assert.deepEqual(proposal, proposalCheckpoint({ ...row.proposal, ...(taskEvidence ? { taskEvidence } : {}) }));
    }
    assert.deepEqual(restored.checkpoint(claimArea).load(), []);
    assert.deepEqual(restored.checkpoint<StoredFlow>("flows").load(), rows.map(row => ({ flow: row.flow })));
    assert.deepEqual(assigned, []);
    assert.equal(planningAttempts, 0);
  } finally { restored.close(); }
});

test("仅把设备确认的最新中断回执用于恢复，重启后仍可核验", async t => {
  const { checkpoint } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]));
  t.after(() => pool.close());
  async function start(signal: AbortSignal) {
    const polling = pool.poll(first, signal);
    const stopped = assert.rejects(pool.execute(work, signal, 2000, () => {}, revalidate));
    const result = await polling;
    assert.ok(result.status === 200 && result.offer);
    const receipt = { id: result.offer.id, digest: result.offer.digest, at: Date.now() };
    assert.equal(pool.receipt(first, { ...receipt, phase: "accepted" }), 200);
    assert.equal(pool.receipt(first, { ...receipt, phase: "started", thread: "thread" }), 200);
    return { receipt, stopped };
  }

  const confirmed = await start(new AbortController().signal);
  const interruption = { ...confirmed.receipt, phase: "interrupted" as const };
  assert.equal(pool.receipt({ ...first, instance: "other-instance" }, interruption), 409);
  assert.equal(pool.confirmedInterruption(work), undefined);
  assert.equal(pool.receipt(first, interruption), 200);
  await confirmed.stopped;
  assert.equal(pool.failedAttempt(work), undefined);
  assert.equal(pool.confirmedInterruption({ ...work, issueRevision: contentDigest("another revision") }), undefined);
  const restored = createCodeWorkerPool(checkpoint, new Set([first.id]));
  assert.deepEqual(restored.confirmedInterruption(work), { id: confirmed.receipt.id, revision: work.revision });
  restored.close();

  const controller = new AbortController();
  const unconfirmed = await start(controller.signal);
  controller.abort();
  await unconfirmed.stopped;
  assert.equal(checkpoint.load().find(attempt => attempt.id === unconfirmed.receipt.id)?.state, "interrupted");
  assert.equal(pool.confirmedInterruption(work), undefined);
});

test("设备恢复次数只在派发记录落库后确认", async t => {
  const { checkpoint } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  let recorded = false;
  const waiting = pool.poll(first, stop.signal);
  const execution = pool.execute(work, stop.signal, 2000, () => {}, revalidate, undefined, attemptId => {
    recorded = true;
    assert.equal(checkpoint.load()[0]?.id, attemptId);
    assert.equal(checkpoint.load()[0]?.state, "offered");
  });
  const result = await waiting;
  assert.ok(result.status === 200 && result.offer);
  assert.equal(recorded, true);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "started", thread: "thread" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "tested", output: "ok", patch: contentDigest("patch") }), 200);
  await execution;
});

test("恢复回执落库失败会撤销未发送的 offer 并释放设备位", async t => {
  const storage = database();
  const checkpoint: Checkpoint<WorkerAttempt, BusinessEvent> = { load: storage.checkpoint.load, save(id, row, event) {
    if (row.state === "cancelled") return false;
    return storage.checkpoint.save(id, row, event);
  } };
  const previous: WorkerAttempt = { id: randomUUID(), device: first.id, name: first.name, instance: first.instance,
    repo, issue: work.issue, revision: work.revision, digest, issueRevision: work.issueRevision, flowId: work.plan.flowId,
    state: "failed", assignedAt: 1, updatedAt: 2, plan: work.plan, slots: first.slots, assignedLoad: 0, weight: 1,
    files: work.files, receipt: { digest, at: 2, failureStage: "tests" } };
  assert.equal(checkpoint.save(previous.id, previous), true);
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]));
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const waiting = pool.poll(first, stop.signal);
  await assert.rejects(pool.execute(work, stop.signal, 2000, () => {}, revalidate, undefined, () => {
    throw Error("模拟工单恢复状态写库失败");
  }), /模拟工单恢复状态写库失败/);
  assert.equal(checkpoint.load().find(attempt => attempt.id !== previous.id)?.state, "offered");
  assert.equal(pool.snapshot().attempts.find(attempt => attempt.id !== previous.id)?.state, "cancelled");
  assert.equal(pool.failedAttempt(work)?.id, previous.id);

  const next = pool.execute({ ...work, issue: 11 }, stop.signal, 2000, () => {}, revalidate);
  const result = await waiting;
  assert.ok(result.status === 200 && result.offer);
  assert.equal(result.offer.work.issue, 11);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "accepted" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "started", thread: "thread" }), 200);
  assert.equal(pool.receipt(first, { id: result.offer.id, digest: result.offer.digest, at: Date.now(), phase: "tested", output: "ok", patch: contentDigest("patch") }), 200);
  await next;
});

test("等待设备不消耗已派发任务的执行和失败回执宽限", async t => {
  const config = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_RECEIPT_GRACE_MS: "1000" });
  const pool = createCodeWorkerPool(database().checkpoint, new Set([first.id]), config);
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const execution = pool.execute(work, stop.signal, 100, () => {}, revalidate);
  await new Promise(resolve => setTimeout(resolve, 50));
  const delivery = await pool.poll(first, stop.signal);
  assert.ok(delivery.status === 200 && delivery.offer);
  assert.equal(pool.receipt(first, { id: delivery.offer.id, digest: delivery.offer.digest, at: 101, phase: "accepted" }), 200);
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(pool.receipt(first, { id: delivery.offer.id, digest: delivery.offer.digest, at: 201, phase: "failed",
    failureStage: "tests", isolation: { step: "quality", outcome: "timeout" } }), 200);
  assert.equal((await execution).phase, "failed");
});
