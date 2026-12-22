import { QualityReviewError } from "../../../src/planning/tickets/errors.mts";
import { sha256Hex } from "../../../src/integrity/sha256.mts";
import { openActivityStore } from "../../../src/audit/store.mts";
import { prepareDirectPlan } from "../../../src/planning/conversation/phase-io.mts";
import { goalParticipation } from "../../../src/workbench/issue/view.mts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker } from "../../../src/connections/issue-tracker.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { publicationQuestion } from "../../../src/workbench/conversation/publication.mts";
import { storedProposalField } from "../../../src/workbench/conversation/proposal.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, qualityReviewOutput, readyQualityFlow, validation } from "../../fixtures/planning-quality.mts";
import { makeIssue, up, down } from "../fixtures/batch.mts";
import { existingIssueBatch } from "./fixtures.mts";
import type { DeliveryReviewReceipt } from "../../../src/planning/delivery-review.mts";
import type { ReadGoalAcceptance } from "../../../src/workbench/conversation/acceptance.mts";

test("Issue 正文在规划后变化时不进入选单或授权", async () => {
  const flow = await readyQualityFlow();
  const item = makeIssue(1);
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
    github: { status: "read" }, issueCandidates: snapshotIssueCandidates([item]) };
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [{ ...item, body: "规划之后的不同范围。" }],
    claimApproved: async () => assert.fail("不能认领已经变化的工单"),
  }, { load: () => [], save: () => true }, async () => assert.fail("不能使用非本轮冻结候选"),
  passingQualityReview, async () => ({}));
  try {
    assert.equal(service.begin(flow, "首版"), true);
    await setImmediate();
    assert.match(service.statuses([flow], "member")[0]?.error ?? "", /候选 Issue 已变化/);
    assert.deepEqual(service.cards([flow], "member"), []);
    flow.project.issueCandidates = [];
    assert.equal(service.begin(flow, "首版", true), true);
    await setImmediate();
    assert.match(service.statuses([flow], "member")[0]?.error ?? "", /候选 Issue 已变化/);
    assert.deepEqual(service.cards([flow], "member"), []);
  } finally { await service.close(); }
});

test("原 GitHub 卡的同范围修复授权", async t => {
  for (const scenario of ["opt-in", "legacy", "unchecked", "decline", "ineligible", "stale-base"] as const) {
    await t.test(`[AC-1] [Issue #471] 原卡批准与重启回查 ${scenario}`, async child => {
      const { flow, issues, rows } = await existingIssueBatch(child, 1);
      const issue = issues[0];
      assert.ok(issue && rows[0]);
      const saved = new Map<string, IssueProposal>();
      const audit: unknown[] = [];
      let claim: Claim | undefined;
      let review: DeliveryReviewReceipt | undefined;
      let report: ReturnType<ReadGoalAcceptance>;
      const github = {
        deviceRepair: scenario !== "ineligible",
        progressClaim: () => claim && { claim, full: true, review, participation: goalParticipation(claim, [], review) },
        permits: () => true,
        suggest: async () => issues,
        async claimApproved(...[requestId, actor, specs, approval]: Parameters<ReturnType<typeof createIssueDispatch>["claimApproved"]>) {
          const spec = specs.get(issue.number);
          assert.ok(spec);
          claim = { ...issue, syncedAt: 0, account: "login", claimedBy: actor, phase: "waiting", requestId,
            approval: { ...approval, issueRevision: spec.issueRevision }, delivery: spec };
        },
      };
      const open = () => createConversationDelivery(github, { load: () => [...saved.values()],
        save(id, proposal, event) { saved.set(id, structuredClone(proposal)); audit.push(structuredClone(event)); return true; },
      }, async () => rows.map(row => ({ ...row, title: issue.title, reason: "覆盖本轮验收条件",
        revision: issueRevision(issue), issueText: issue.body })), passingQualityReview,
      async (_revision, paths) => Object.fromEntries(paths.map(path => [path, `固定源码 ${path}`])),
      undefined, undefined, () => report);
      const service = open();
      child.after(service.close);
      assert.equal(service.begin(flow, "推进既有工单交付"), true);
      await setImmediate();
      const card = service.cards([flow], "member")[0];
      assert.ok(card);
      const question = card.questions[0];
      assert.ok(question);
      assert.equal(Object.hasOwn(question, "allowSameScopeRepair"), scenario !== "ineligible");
      const authorization = question.options[0]?.label;
      const optIn = { authorization, allowSameScopeRepair: true };
      const initial = saved.get(card.id);
      assert.ok(initial);
      const preview = publicationQuestion({ ...initial, drafts: [{ id: "T1", title: "预览", instructions: "仅核对",
        paths: ["src/new.mts"], createFiles: ["src/new.mts"], dependsOn: [], criteria: ["AC-1"], validation }] },
      undefined, undefined, true);
      assert.equal(preview.allowSameScopeRepair, undefined);
      assert.deepEqual(preview.options.map(option => option.label), ["暂不执行"]);
      assert.equal(await service.answer(card.id, "another", optIn, [flow]), 404);
      assert.equal(await service.answer(`${card.id}-other`, "member", optIn, [flow]), 404);
      assert.equal(await service.answer(card.id, "member", { authorization, allowSameScopeRepair: "true" }, [flow]), 422);
      assert.equal(await service.answer(card.id, "member", { ...optIn, other: true }, [flow]), 422);
      assert.equal(saved.get(card.id)?.repairAuthorization, undefined);
      if (scenario === "stale-base") {
        assert.ok(flow.project?.repository);
        flow.project.repository = { ...flow.project.repository, revision: "b".repeat(40) };
      }
      const input = scenario === "legacy" ? { authorization }
        : scenario === "unchecked" ? { authorization, allowSameScopeRepair: false }
        : scenario === "decline" ? { ...optIn, authorization: "暂不执行" } : optIn;
      const blocked = scenario === "stale-base" || scenario === "ineligible";
      assert.equal(await service.answer(card.id, "member", input, [flow]), blocked ? 409 : 200);
      const proposal = saved.get(card.id);
      const granted = scenario === "opt-in";
      assert.equal(!!proposal?.repairAuthorization, granted);
      if (granted) {
        assert.ok(proposal);
        const row = { area: "github-proposals", id: card.id, version: 1 };
        assert.equal(storedProposalField(proposal, row), undefined);
        assert.equal(storedProposalField({ ...proposal, repairAuthorization: true }, row), "repairAuthorization");
        assert.equal(storedProposalField({ ...proposal, status: "pending" }, row), "repairAuthorization");
      }
      if (granted) assert.ok(audit.some(event => (event as { details?: { repairAuthorization?: string } }).details?.repairAuthorization
        === proposal?.repairAuthorization));
      await service.close();
      const restored = open();
      child.after(restored.close);
      assert.equal(claim !== undefined, !blocked && scenario !== "decline");
      if (claim) {
        assert.equal(restored.automaticRepairAuthorized(claim, flow), granted);
        assert.equal(!!restored.repairConfirmationBinding(claim, flow), !granted && scenario !== "stale-base");
        assert.equal(restored.repairConfirmationBinding({ ...claim, claimedBy: "another" }, flow), undefined);
        assert.ok(claim.delivery && claim.approval);
        if (scenario === "opt-in") {
          const progress = () => restored.statuses([flow], "member")[0]?.progress?.[0];
          assert.equal(progress()?.owner, "member");
          assert.deepEqual(progress()?.criteria, ["AC-1"]);
          assert.equal(progress()?.session, undefined);
          assert.equal(progress()?.stage, "等待空闲执行位");
          assert.deepEqual(restored.statuses([flow], "other"), []);
          const original = claim;
          const approval = claim.approval;
          claim = { ...original, sessionId: "old", phase: "submitted", reviewFix: { state: "running", from: "base" } };
          assert.equal(progress()?.session, undefined);
          assert.equal(progress()?.stage, "Codex 正在续修 PR");
          claim = { ...original, phase: "submitted", reviewFix: { state: "failed", from: "base", failureKnown: true },
            failure: { stage: "tests", reason: "check-failed" } };
          assert.equal(progress()?.reason, "隔离检查 · 质量命令退出失败");
          claim = { ...claim, reviewFix: { state: "failed", from: "base", retriedTests: true } };
          assert.equal(progress()?.reason, undefined);
          claim = { ...claim, reviewFix: { state: "running", from: "base" } };
          assert.equal(progress()?.reason, undefined);
          claim = { ...original, requestId: "another" };
          assert.equal(progress()?.owner, undefined);
          claim = { ...original, claimedBy: "other" };
          assert.equal(progress()?.owner, undefined);
          claim = { ...original, approval: { ...approval, version: 8 } };
          assert.equal(progress()?.owner, undefined);
          const requirements = flow.outputs.flatMap(item => item.artifacts).find(item => item.kind === "requirements");
          assert.ok(requirements && approval.quality);
          const head = "c".repeat(40);
          const merge = "d".repeat(40);
          const pull = { number: 3, head, state: "MERGED", ci: "SUCCESS", mergeCommit: merge, url: "/pull/3" };
          claim = { ...original, target: { branch: "task", head }, phase: "submitted", pull, pulls: [pull] };
          const sameHead = { ...claim, checked: { head, passingTests: ["test"] } };
          assert.equal(goalParticipation(sameHead, []).tests, undefined);
          const path = "tests/check.test.mts";
          const validation = { passed: [], testFiles: [path], commands: [
            { step: "focused" as const, exitCode: 0 as const }, { step: "check" as const, exitCode: 0 as const }],
            skipped: [], skippedTotal: 2, focusedCounts: { passed: 7, failed: 0, skipped: 1, todo: 0 },
            fullCheckCounts: { tests: 102, suites: 0, pass: 100, fail: 0, cancelled: 0, skipped: 2, todo: 0, duration_ms: 200 } };
          assert.ok(original.delivery);
          const tested = { ...claim, delivery: { ...original.delivery, files: [path] }, checked: { head, passingTests: [], validation } };
          assert.deepEqual(goalParticipation(tested, [], undefined, "device").tests, [
            { scope: "全量", passed: 100, skipped: 2, todo: 0 }, { scope: "专项", passed: 7, skipped: 1, todo: 0 }]);
          validation.skippedTotal = 0;
          assert.equal(goalParticipation(tested, [], undefined, "device").tests?.length, 1);
          assert.equal(goalParticipation(tested, []).executor, undefined);
          assert.equal(goalParticipation(tested, []).tests, undefined);
          assert.equal(goalParticipation({ ...sameHead, checked: { head: "e".repeat(40), passingTests: ["test"] } }, []).tests, undefined);
          assert.equal(goalParticipation({ ...sameHead, pulls: [] }, []).tests, undefined);
          const finding = { status: "pass" as const, summary: "通过独立复核", evidence: [] };
          const { planId, version, quality } = approval;
          review = { key: { repo: "a/b", issue: issue.number, issueRevision: approval.issueRevision, pull: 3, head, mergeBase: "a".repeat(40),
            plan: { id: planId, version, quality } }, packetId: "review", implementation: finding, status: "pass",
            requirements: { criteria: [{ ...finding, criterion: "AC-1" }] } };
          const receipt = () => restored.statuses([flow], "member")[0]?.goalReceipt;
          assert.equal(receipt(), undefined);
          report = { id: "integration", goal: { repo: "a/b", flowId: flow.id, batchId: card.id, planId, planVersion: version,
            requirementsId: requirements.id, requirementsVersion: requirements.version },
            revisions: [{ issue: issue.number, pull: 3, head, merge, packetId: "review" }],
            checks: [{ criterion: "AC-1", passed: true, evidence: "integration-run" }] };
          assert.equal(receipt(), "integration");
          claim = { ...claim, pulls: [{ ...pull, head: "e".repeat(40) }] };
          assert.equal(receipt(), undefined);
          review = undefined;
          report = undefined;
          claim = original;
        }
        assert.ok(claim.delivery && claim.approval);
        assert.equal(restored.repairConfirmationBinding({ ...claim, delivery: { ...claim.delivery, files: ["src/other.mts"] } }, flow), undefined);
        assert.equal(restored.automaticRepairAuthorized({ ...claim, delivery: { ...claim.delivery, files: ["src/other.mts"] } }, flow), false);
        assert.equal(restored.automaticRepairAuthorized({ ...claim, approval: { ...claim.approval, version: 8 } }, flow), false);
        assert.equal(restored.automaticRepairAuthorized({ ...claim, claimedBy: "another" }, flow), false);
        assert.equal(restored.automaticRepairAuthorized({ ...claim, requestId: `${card.id}-other` }, flow), false);
      }
    });
  }
});

type CandidateFault = "list" | "body" | "denied" | "changed" | "selection";

async function candidateSelection(t: TestContext, fault: CandidateFault) {
  const { flow, issues, rows } = await existingIssueBatch(t, 2);
  const frozen = structuredClone(flow.project?.issueCandidates);
  const planText = "推进既有工单交付";
  const calls = { lists: 0, reads: [] as number[], successfulReads: [] as number[], selections: [] as number[][],
    reviews: 0, claims: 0 };
  const records: { proposal: IssueProposal; audit: unknown }[] = [];
  let connected = false;
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login",
    async candidates() {
      calls.lists++;
      if (!connected && fault === "list") throw new Error("external-list-marker-449");
      return structuredClone(issues);
    },
    async read(number) {
      calls.reads.push(number);
      const issue = issues.find(item => item.number === number);
      assert.ok(issue);
      if (!connected && fault === "body" && number === 2) throw new Error("external-body-marker-449");
      calls.successfulReads.push(number);
      return fault === "changed" ? { ...issue, body: `${issue.body}\n规划后变更` } : structuredClone(issue);
    },
    assign: async () => assert.fail("授权前不得指派"),
    delivery: { checkout: async () => assert.fail("授权前不得准备工作区"), find: async () => undefined,
      publish: async () => assert.fail("授权前不得发布") },
  };
  const github = createIssueDispatch(tracker, { load: (): Claim[] => [], save: () => true },
    async () => assert.fail("不得启动核验"), () => true, 2, new Map([[fault === "denied" ? "another" : "member", tracker]]), {
      specs: new Map(), conversation: true, pollMs: 60_000,
      prepare: async () => assert.fail("授权前不得开工"),
    });
  const service = createConversationDelivery({
    permits: actor => github.permits(actor), suggest: number => github.suggest(number),
    claimApproved: (...args) => { calls.claims++; return github.claimApproved(...args); },
  }, {
    load: () => [],
    save(_id, proposal, event) {
      records.push({ proposal: structuredClone(proposal), audit: structuredClone(event) });
      return true;
    },
  }, async (_snapshot, _planText, candidates) => {
    calls.selections.push(candidates.map(item => item.number));
    if (fault === "selection") throw new Error("external-selection-marker-449");
    return rows.map(row => {
      const issue = candidates.find(item => item.number === row.number);
      assert.ok(issue);
      return { ...row, title: issue.title, reason: "覆盖本轮验收条件", revision: issueRevision(issue), issueText: issue.body };
    });
  }, async (packet, signal) => {
    calls.reviews++;
    return passingQualityReview(packet, signal);
  }, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, `固定源码 ${path}`])));
  t.after(async () => { await service.close(); await github.close(); });
  return {
    calls, records,
    recover() { connected = true; },
    async run(retry = false) {
      const started = service.begin(flow, planText, retry);
      await setImmediate();
      assert.deepEqual(flow.project?.issueCandidates, frozen);
      return { started, status: service.statuses([flow], "member")[0], cards: service.cards([flow], "member"),
        record: records.at(-1) };
    },
  };
}

async function failedCandidateRead(t: TestContext, fault: "list" | "body") {
  const scenario = await candidateSelection(t, fault);
  const { calls, records } = scenario;
  const { started, status, cards, record } = await scenario.run();
  const message = fault === "list" ? "查询 GitHub 候选工单清单失败，可以重试。" : "读取 GitHub 候选工单正文失败，可以重试。";
  assert.equal(started, true);
  assert.equal(status?.status, "uncertain");
  assert.equal(status?.error, message);
  assert.ok(record);
  assert.equal(record.proposal.status, "uncertain");
  assert.equal(record.proposal.error, message);
  assert.equal(record.proposal.failureReason, "other");
  assert.partialDeepStrictEqual(record.audit, { kind: "github.selection", subject: record.proposal.id,
    details: { status: "uncertain", reason: message } });
  assert.doesNotMatch(JSON.stringify({ status, records }), /external-(list|body)-marker-449/);
  assert.equal(calls.lists, 1);
  assert.deepEqual(calls.reads, fault === "list" ? [] : [1, 2]);
  assert.deepEqual(calls.successfulReads, fault === "list" ? [] : [1]);
  assert.deepEqual(calls.selections, []);
  assert.equal(calls.reviews, 0);
  assert.equal(calls.claims, 0);
  assert.deepEqual(cards, []);
  return { scenario, failed: record.proposal };
}

async function retryCandidateRead(t: TestContext, fault: "list" | "body") {
  const { scenario, failed } = await failedCandidateRead(t, fault);
  const { calls } = scenario;
  scenario.recover();
  const { started, status, cards, record } = await scenario.run(true);
  assert.equal(started, true);
  assert.equal(calls.lists, 2);
  assert.deepEqual(calls.reads, fault === "list" ? [1, 2] : [1, 2, 1, 2]);
  assert.deepEqual(calls.successfulReads, fault === "list" ? [1, 2] : [1, 1, 2]);
  assert.deepEqual(calls.selections, [[1, 2]]);
  assert.equal(calls.reviews, 1);
  assert.equal(calls.claims, 0);
  assert.equal(status?.status, "pending");
  assert.equal(status?.error, undefined);
  assert.deepEqual(status?.issues, [1, 2]);
  assert.ok(record);
  assert.equal(record.proposal.flowId, failed.flowId);
  assert.equal(record.proposal.planId, failed.planId);
  assert.equal(record.proposal.version, failed.version);
  assert.equal(record.proposal.base, failed.base);
  assert.equal(record.proposal.status, "pending");
  assert.equal(record.proposal.approvedAt, undefined);
  assert.equal(record.proposal.failureReason, undefined);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.id, record.proposal.id);
  assert.equal(cards[0]?.kind, "github-authorization");
  assert.equal(cards[0]?.status, "pending");
}

test("[AC-1] [Issue #449] 清单查询失败保存固定提示和审计原因，且不读取正文", async t => {
  await failedCandidateRead(t, "list");
});

test("[AC-1] [Issue #449] 一张正文读取失败时保存固定提示并终止整轮选单", async t => {
  await failedCandidateRead(t, "body");
});

test("[AC-2] [Issue #449] 清单查询恢复后沿用原计划完整选单并等待成员授权", async t => {
  await retryCandidateRead(t, "list");
});

test("[AC-2] [Issue #449] 正文读取恢复后重新读取全部候选并等待成员授权", async t => {
  await retryCandidateRead(t, "body");
});

test("[AC-2] [Issue #449] 无权限成员不能启动选单", async t => {
  const scenario = await candidateSelection(t, "denied");
  const result = await scenario.run();
  assert.equal(result.started, false);
  assert.equal(result.status, undefined);
  assert.deepEqual(result.cards, []);
  assert.deepEqual(scenario.records, []);
  assert.equal(scenario.calls.lists, 0);
  assert.deepEqual(scenario.calls.reads, []);
  assert.deepEqual(scenario.calls.selections, []);
  assert.equal(scenario.calls.claims, 0);
});

test("[AC-2] [Issue #449] 候选正文版本变化保留原有诊断", async t => {
  const scenario = await candidateSelection(t, "changed");
  const result = await scenario.run();
  assert.equal(result.started, true);
  assert.equal(result.status?.status, "uncertain");
  assert.equal(result.status?.error, "工单校验未通过：候选 Issue 已变化，请按最新资料开启新一轮规划。");
  assert.deepEqual(scenario.calls.successfulReads, [1, 2]);
  assert.deepEqual(scenario.calls.selections, []);
  assert.equal(scenario.calls.claims, 0);
  assert.deepEqual(result.cards, []);
});

test("[AC-2] [Issue #449] 选单阶段的其他异常沿用通用提示", async t => {
  const scenario = await candidateSelection(t, "selection");
  const result = await scenario.run();
  assert.equal(result.started, true);
  assert.equal(result.status?.status, "uncertain");
  assert.equal(result.status?.error, "无法完成 GitHub 选单或质量复核，可以重试。");
  assert.equal(result.record?.proposal.failureReason, "other");
  assert.doesNotMatch(JSON.stringify(scenario.records), /external-selection-marker-449/);
  assert.deepEqual(scenario.calls.selections, [[1, 2]]);
  assert.equal(scenario.calls.reviews, 0);
  assert.equal(scenario.calls.claims, 0);
  assert.deepEqual(result.cards, []);
});

test("一次授权批量认领后，只派发就绪工单，合并后接续下游", async () => {
  const items = new Map([[1, makeIssue(1)], [2, makeIssue(2)]]);
  const records = new Map<string, Claim>();
  const started: number[] = [];
  const merge = "b".repeat(40);
  let upstreamMerged = false;
  const getItem = (number: number) => {
    const item = items.get(number);
    assert.ok(item);
    return item;
  };
  const tracker: DeliveryTracker = { repo: "a/b", account: async () => "login", read: async n => structuredClone(getItem(n)),
    candidates: async () => [...items.values()].filter(item => !item.assignees.length),
    assign: async (number, login) => { getItem(number).assignees = [login]; },
    delivery: {
      checkout: async () => assert.fail("由夹具提供工作区"),
      find: async (_branch, _head, knownPull) => knownPull === 101 ? { number: 101, url: "https://github.com/a/b/pull/101",
        state: upstreamMerged ? "MERGED" : "OPEN", ...(upstreamMerged ? { mergeCommit: merge } : {}) } : undefined,
      publish: async ({ issue }) => ({ number: 100 + issue, url: `https://github.com/a/b/pull/${100 + issue}`, state: "OPEN" }),
    } };
  const github = createIssueDispatch(tracker, { load: () => [...records.values()],
    save(id, c) { records.set(id, structuredClone(c)); return true; } }, async () => assert.fail("不得进入核验"),
  () => true, 2, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000,
    prepare: async ({ number, branch, upstream }) => {
      assert.deepEqual(upstream, number === 2 ? [merge] : []);
      started.push(number);
      return { workspace: "fixture", branch, base: "main", head: "a".repeat(40) };
    },
  });
  try {
    const specs = new Map([up, down].map(({ number, instructions, files, dependsOn }) => [number, {
      instructions, files, dependsOn, issueRevision: issueRevision(getItem(number)),
    }]));
    await github.claimApproved("id", "member", specs, { flowId: "flow", planId: "plan", version: 1 });
    await setImmediate();
    assert.deepEqual(started, [1]);
    assert.equal(records.get("2")?.phase, "waiting");
    upstreamMerged = true;
    await github.refresh();
    await setImmediate();
    await github.refresh();
    assert.deepEqual(started, [1, 2]);
    assert.equal(records.get("2")?.pull?.number, 102);
  } finally { await github.close(); }
});

test("批次复核先读取逐单源码证据，技术拦截只在同版修订一次", async t => {
  for (const kind of ["pass-after-fix", "still-blocked", "scope-block", "resume-after-batch-failure",
    "retry-correction", "restart-correction", "late-correction", "unchanged", "stale-correction", "revoked",
    "direct-correction", "direct-restart-correction", "direct-revoked-correction"] as const) await t.test(kind, async () => {
    const flow = await readyQualityFlow();
    const base = "a".repeat(40);
    flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
    const audit = openActivityStore();
    const store = audit.checkpoint<IssueProposal>("proposals");
    const rows = () => store.load(storedProposalField);
    const calls: string[] = [];
    if (kind.startsWith("direct-")) {
      flow.project.github.repo = "a/b";
      flow.prompt = ["请开发待办提醒", "开发目标：确认纪要后发送一次待办", "允许修改：src/main.mts",
        "验收条件：", "AC-1：按确认指引操作后检查产物 → 产物符合验收要求"].join("\n");
      delete flow.planning;
      const prepared = prepareDirectPlan(flow, sha256Hex("首版"));
      assert.ok(prepared?.direct.material);
      Object.assign(flow, prepared);
    }
    let firstBatch = true;
    const fixture = { id: "T1", title: "核对独立验收", instructions: "查明发送时机", criteria: ["AC-1"], validation,
      paths: ["src/main.mts"], dependsOn: [], delivery: { outcome: "用户只收到一条待办", priorityReason: "核心结果", prerequisites: [] } };
    const tracker: DeliveryTracker = {
      repo: "a/b", candidates: async () => [], account: async () => "member", read: async () => assert.fail(), assign: async () => assert.fail(),
      creation: { create: async () => assert.fail("未授权不得创建"), findCreated: async () => [] },
      delivery: { checkout: async () => assert.fail("未授权不得执行"), find: async () => undefined, publish: async () => assert.fail() },
    };
    let permitted = true;
    const open = () => createConversationDelivery({
      permits: () => permitted, suggest: async () => [], claimApproved: async () => assert.fail("未授权不得认领"),
    }, store, async () => "new",
    async packet => {
      const title = packet.tickets[0]?.title;
      calls.push(`批次 ${title}`);
      assert.match(packet.references["source-check:T1"] ?? "", /固定提交中的接口/);
      assert.equal(packet.sourceChecks?.[0]?.revision, base);
      if (firstBatch && kind === "resume-after-batch-failure") {
        firstBatch = false;
        throw new QualityReviewError("独立质量复核暂不可用");
      }
      const result = qualityReviewOutput(packet);
      if (flow.direct) result.evidence.evidence = [{ ref: "requirements", quote: "确认纪要后发送一次待办" }];
      if (kind === "scope-block") return JSON.stringify({ ...result, scope: { ...result.scope, status: "block", summary: "产品范围有冲突" } });
      if (title === fixture.title || kind === "still-blocked") return JSON.stringify({ ...result,
        verification: { ...result.verification, status: "block", summary: "缺少并发确认验证" } });
      return JSON.stringify(result);
    }, async (revision, paths) => {
      assert.equal(revision, base);
      return Object.fromEntries(paths.map(path => [path, "固定提交中的接口"]));
    }, {
      async draft(snapshot, id, correction) {
        assert.equal(snapshot.project?.repository?.revision, base);
        assert.equal(rows()[0]?.id, id);
        if (!correction) return { tickets: [fixture], batchAcceptance: [] };
        assert.deepEqual(correction.tickets, [fixture]);
        assert.match(correction.findings, /缺少并发确认验证/);
        calls.push("修订");
        if (kind === "unchanged") return { tickets: [fixture], batchAcceptance: [] };
        if (kind === "revoked") permitted = false;
        if (kind === "direct-revoked-correction" && calls.length === 3) permitted = false;
        else if (kind === "late-correction" && calls.length === 3) {
          void service.close();
          await setImmediate();
        } else if (kind.endsWith("-correction") && calls.length === 3) throw Error("模拟在得到新稿前中断");
        return { tickets: [{ ...fixture, title: "核对并发确认" }], batchAcceptance: [] };
      },
      publish: async () => assert.fail("未授权不得发布"), connection: () => tracker,
      sourceReview: { concurrency: 1, async reviewer(packet) {
        calls.push(`源码 ${packet.ticket.title}`);
        const ref = "repo:src/main.mts";
        return JSON.stringify({ status: firstBatch && kind === "resume-after-batch-failure" ? "block" : "pass",
          summary: "找到固定提交中的接口", evidence: [{ ref, quote: packet.references[ref] }] });
      } },
    });
    let service = open();
    try {
      assert.equal(service.begin(flow, "首版"), true);
      while (["selecting", "reviewing"].includes(service.statuses([flow], "member")[0]?.status ?? "")) await setImmediate();
      if (kind.endsWith("-correction")) {
        const [saved] = rows();
        assert.ok(saved && saved.status === "uncertain" && !saved.corrected);
        assert.ok(saved.pendingCorrection, JSON.stringify([calls, saved.error]));
        assert.equal(service.cards([flow], "member").length, 0);
        if (!permitted) {
          assert.equal(service.begin(flow, "首版", true), false);
          permitted = true;
        }
        if (kind.includes("restart") || kind === "late-correction" || kind === "direct-revoked-correction") {
          await service.close();
          service = open();
        }
        if (kind === "stale-correction") {
          assert.equal(service.begin(flow, "另一版", true), false);
          assert.equal(calls.length, 3);
          assert.equal(service.cards([flow], "member").length, 0);
          return;
        }
        assert.equal(service.begin(flow, "首版", true), true);
        assert.equal(service.begin(flow, "首版", true), false);
        while (["selecting", "reviewing"].includes(service.statuses([flow], "member")[0]?.status ?? "")) await setImmediate();
        assert.equal(rows().length, 1);
        assert.equal(rows()[0]?.id, saved.id);
        assert.equal(rows()[0]?.corrected, true);
      }
      if (kind === "unchanged" || kind === "revoked") {
        assert.equal(calls.length, 3);
        assert.equal(service.cards([flow], "member").length, 0);
        assert.equal(service.statuses([flow], "member")[0]?.status, kind === "unchanged" ? "blocked" : "uncertain");
        return;
      }
      if (kind === "resume-after-batch-failure") {
        const stalled = service.statuses([flow], "member")[0];
        assert.equal(stalled?.status, "uncertain");
        assert.equal(stalled?.sourceFindings?.[0]?.status, "block");
        assert.match(stalled?.error ?? "", /暂不可用/);
        assert.equal(service.cards([flow], "member").length, 0);
        assert.equal(service.begin(flow, "首版", true), true);
        while (["selecting", "reviewing"].includes(service.statuses([flow], "member")[0]?.status ?? "")) await setImmediate();
      }
      const expected = ["源码 核对独立验收", "批次 核对独立验收"];
      if (kind.endsWith("-correction")) expected.push("修订");
      if (kind === "resume-after-batch-failure") expected.push("源码 核对独立验收", "批次 核对独立验收");
      if (kind !== "scope-block") expected.push("修订", "源码 核对并发确认", "批次 核对并发确认");
      assert.deepEqual(calls, expected);
      const ready = kind === "pass-after-fix" || kind === "resume-after-batch-failure" || kind.endsWith("-correction");
      assert.equal(service.statuses([flow], "member")[0]?.status, ready ? "pending" : "blocked");
      assert.equal(service.cards([flow], "member").length, ready ? 1 : 0);
    } finally { await service.close(); audit.close(); }
  });
});
