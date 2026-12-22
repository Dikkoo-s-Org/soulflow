import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { issueRevision } from "../../../src/connections/issue-tracker.mts";
import type { GitHubIssueEvent } from "../../../src/delivery/issue/events.mts";
import { createDeliveryRecoveryHistory } from "../../../src/delivery/recovery-history.mts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import type { IssueDetail, IssueTracker } from "../../../src/connections/issue-tracker.mts";
import { IssueVerificationUncertain } from "../../../src/execution/issue/verify.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { fixture as submittedFixture, head } from "./auto-merge/fixtures.mts";
import { formalRepairFixture, waitForDelivery } from "./auto-merge/repair-fixture.mts";
import { resolutionEvidence } from "../../../src/workbench/issue/view.mts";

function fixture() {
  const item: IssueDetail = { number: 4, title: "核验", body: "验收条件", state: "OPEN", url: "https://github.com/a/b/issues/4", pulls: [], assignees: [] };
  const records = new Map<string, Claim>();
  const calls = { assign: 0, verify: 0 };
  const tracker: IssueTracker = { repo: "a/b", candidates: async () => [item], read: async () => structuredClone(item),
    account: async () => "developer", async assign(_number, login) { calls.assign++; item.assignees.push(login); } };
  const store = { load: () => [...records.values()], save(id: string, c: Claim) { records.set(id, structuredClone(c)); return true; } };
  const service = () => createIssueDispatch(tracker, store, async () => { calls.verify++; return "已核验"; }, () => true, 2);
  return { calls, item, tracker, store, records, service };
}

test("首次占位写失败后，同一请求可重试，并发重放只指派一次", async () => {
  const f = fixture();
  const persist = f.store.save;
  f.store.save = () => false;
  const service = f.service();
  try {
    await assert.rejects(service.claim("one", "member"), /无法保存/);
    assert.equal(service.amendmentClaim(4), undefined);
    assert.equal(f.records.size, 0);
    assert.deepEqual(f.calls, { assign: 0, verify: 0 });

    f.store.save = persist;
    await Promise.all([
      service.claim("one", "member"),
      service.claim("one", "member"),
      assert.rejects(service.claim("one", "colleague"), /属于另一位成员/),
      assert.rejects(service.claim("another", "colleague"), /正在认领/),
    ]);
    assert.deepEqual(f.calls, { assign: 1, verify: 1 });
    assert.equal(f.records.get("4")?.phase, "done");
  } finally { await service.close(); }
});

test("会话断线或完成记录保存失败后保留待核对状态与原有证据", async () => {
  for (const failure of ["transport", "checkpoint"]) {
    const f = fixture();
    const persisted = f.store.save;
    f.store.save = (id, c) => c.phase !== "done" && persisted(id, c);
    const service = createIssueDispatch(f.tracker, f.store, async (_issue, connected) => {
      connected("original-session");
      if (failure === "transport") throw new IssueVerificationUncertain("needs-reconciliation");
      return "原核验清单";
    }, () => true, 1);
    await service.claim("original", "member");
    await service.close();
    const restored = f.service().snapshot(true).items[0];
    assert.equal(restored?.progress, "待核对");
    assert.equal(f.records.get("4")?.sessionId, "original-session");
    assert.equal(f.records.get("4")?.report, failure === "checkpoint" ? "原核验清单" : undefined);
  }
});

test("完成和补偿写入都失败时只在内存保留报告，重启沿用 SQLite 原会话", async () => {
  const f = fixture();
  const directory = await mkdtemp(join(tmpdir(), "souflow-claim-reconcile-"));
  const file = join(directory, "workbench.sqlite");
  const area = "github-issues:a/b";
  try {
    const audit = openActivityStore(file);
    let original: Claim | undefined;
    try {
      const checkpoint = audit.checkpoint<Claim>(area);
      const rejected: Claim["phase"][] = [];
      const service = createIssueDispatch(f.tracker, { ...checkpoint, save(id, claim, event) {
        if (claim.phase === "done" || claim.phase === "uncertain") {
          rejected.push(claim.phase);
          return false;
        }
        return checkpoint.save(id, claim, event);
      } }, async (_issue, connected) => {
        f.calls.verify++;
        connected("original-session");
        [original] = checkpoint.load();
        return "原核验清单";
      }, audit.record, 1);
      try {
        await service.claim("original", "member");
        assert.deepEqual(rejected, ["done", "uncertain"]);
        assert.ok(original);
        assert.equal(original.phase, "running");
        assert.equal(original.sessionId, "original-session");
        assert.equal(original.report, undefined);
        assert.equal(service.snapshot(true).items[0]?.progress, "待核对");
        assert.deepEqual(service.amendmentClaim(4), { ...original, phase: "uncertain", report: "原核验清单" });
        assert.deepEqual(checkpoint.load(), [original]);
      } finally { await service.close(); }
    } finally { audit.close(); }

    const reopened = openActivityStore(file);
    try {
      const checkpoint = reopened.checkpoint<Claim>(area);
      assert.deepEqual(checkpoint.load(), [original]);
      const recovered = createIssueDispatch(f.tracker, checkpoint, async () => { f.calls.verify++; return "重复核验"; }, reopened.record, 1);
      try {
        await recovered.claim("original", "member");
        const expected = { ...original, phase: "uncertain" };
        assert.deepEqual(recovered.amendmentClaim(4), expected);
        assert.deepEqual(checkpoint.load(), [expected]);
        assert.deepEqual(f.calls, { assign: 1, verify: 1 });
      } finally { await recovered.close(); }
    } finally { reopened.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("认领回执丢失和服务重启之后只核对，不重复派发", async () => {
  const f = fixture();
  f.tracker.assign = async () => { f.calls.assign++; f.item.assignees.push("developer"); throw Error("断线"); };
  await assert.rejects(f.service().claim("one", "member"), /待核对/);
  const recovered = f.service();
  await recovered.claim("one", "member");
  await assert.rejects(recovered.claim("another", "member"), /没有可领取/);
  assert.equal(recovered.snapshot(true).items[0]?.progress, "待核对");
  assert.deepEqual(f.calls, { assign: 1, verify: 0 });
});

test("GitHub 回读出现两位负责人时保留冲突，禁止开始执行", async () => {
  const f = fixture();
  f.tracker.assign = async () => { f.calls.assign++; f.item.assignees.push("developer", "colleague"); };
  const service = f.service();
  await assert.rejects(service.claim("one", "member"), /冲突/);
  assert.deepEqual(service.snapshot(true).items[0]?.assignees, ["developer", "colleague"]);
  assert.deepEqual(f.calls, { assign: 1, verify: 0 });
});

test("[Issue #645] [AC-5] [AC-6] 旧快照缺少测试字段或同头设备凭据损坏时不认定执行来源与通过项", async t => {
  const f = fixture();
  const head = "d".repeat(40);
  const pull = { number: 8, state: "OPEN", head, baseName: "main", url: "https://github.com/a/b/pull/8" };
  const revision = issueRevision(f.item);
  for (const raw of [{ head }, { head, passingTests: ["ok"], deviceRunReceipt: {} }]) {
    f.records.set("4", { ...f.item, requestId: randomUUID(), account: "developer", claimedBy: "member",
      phase: "submitted", syncedAt: 0, assignees: ["developer"], pull, pulls: [pull], target: { branch: "feat/4-test", head },
      approval: { flowId: randomUUID(), planId: randomUUID(), version: 1, issueRevision: revision },
      observedIssueRevision: revision, observedReviewLink: true, checked: raw as NonNullable<Claim["checked"]> });
    const service = createIssueDispatch(f.tracker, f.store, async () => assert.fail(), () => true, 1, new Map(), {
      conversation: true, specs: new Map(), pollMs: 60_000, reviewScopeCurrent: () => true, prepare: async () => assert.fail(),
    });
    t.after(service.close);
    const progress = service.progressClaim(4);
    assert.ok(progress);
    assert.equal(progress.participation.executor, undefined);
    assert.equal(progress.participation.tests, undefined);
  }
});

test("关闭工作台时尚未回读的认领不能在异步返回后启动", async () => {
  const f = fixture();
  let signalStart!: () => void;
  let signalRelease!: () => void;
  const started = new Promise<void>(resolve => { signalStart = resolve; });
  const release = new Promise<void>(resolve => { signalRelease = resolve; });
  f.tracker.assign = async () => { signalStart(); await release; f.item.assignees.push("developer"); };
  const service = f.service();
  const claim = service.claim("one", "member");
  await started;
  const closed = service.close();
  signalRelease();
  await assert.rejects(claim, /待核对/);
  await closed;
  assert.equal(f.calls.verify, 0);
});

test("[AC-2] [Issue #526] 并发接手登记和 SQLite 重开保留唯一回执及按轮去重的续修历史", async t => {
  const f = fixture();
  const directory = await mkdtemp(join(tmpdir(), "souflow-takeover-restart-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "audit.sqlite");
  const area = "github-issues:a/b";
  const subject = "a/b#4";
  f.item.assignees = ["developer"];
  const from = "d".repeat(40);
  const pull = { number: 8, state: "OPEN", head: from, baseName: "main", url: "https://github.com/a/b/pull/8" };
  f.item.pulls = [pull];
  let reads = 0;
  const read = f.tracker.read;
  f.tracker.read = async number => { reads++; return read(number); };
  const requestId = randomUUID();
  const claim: Claim = { ...f.item, requestId, account: "developer", claimedBy: "member", phase: "uncertain", syncedAt: 0,
    pull, target: { branch: "feat/4-test", head: from, base: "main" }, reviewFix: { state: "failed", from },
    approval: { flowId: randomUUID(), planId: randomUUID(), version: 1, issueRevision: issueRevision(f.item),
      quality: { policy: 1, flowDigest: "a".repeat(64), batchDigest: "b".repeat(64) } },
    delivery: { files: ["src/approved.mts"], dependsOn: [], instructions: "仅执行原批准范围" } };
  const [firstRound, secondRound] = [randomUUID(), randomUUID()];
  const id = randomUUID();
  let rejectAction: string | undefined = "takeover-started";
  const open = () => {
    const audit = openActivityStore<GitHubIssueEvent>(file);
    const checkpoint = audit.checkpoint<Claim>(area);
    const recovery = createDeliveryRecoveryHistory(audit.readBusinessDetails);
    const service = createIssueDispatch(f.tracker, { ...checkpoint, save(key, value, event) {
      if (rejectAction && event?.details?.action === rejectAction) return false;
      return checkpoint.save(key, value, event);
    } }, async () => assert.fail("登记触发核验"), audit.record, 1, new Map(), {
      conversation: true, specs: new Map(), pollMs: 60_000, reviewScopeCurrent: () => true,
      prepare: async () => assert.fail("登记触发开发"), ...recovery,
    });
    return { audit, checkpoint, recovery, service };
  };
  const initial = openActivityStore<GitHubIssueEvent>(file);
  try {
    const checkpoint = initial.checkpoint<Claim>(area);
    for (const [action, roundId] of [["delivery-failed", undefined], ["retry-queued", undefined],
      ["quality-source-changed", undefined], ["review-fix-started", firstRound], ["review-fix-failed", firstRound],
      ["review-fix-test-retry-started", secondRound], ["review-fix-test-retry-started", secondRound],
      ["review-fix-failed", secondRound], ["review-fix-published", secondRound]] as const) {
      assert.ok(checkpoint.save("4", claim, { kind: "github.issue", subject, details: {
        action, requestId, actor: claim.claimedBy, githubAccount: claim.account, ...(roundId ? { roundId } : {}),
        ...(action.endsWith("failed") ? { failure: { stage: "tests", reason: "check-failed" } } : {}),
      } }));
    }
    assert.ok(initial.record({ kind: "github.issue", subject, details: { action: "review-fix-started",
      actor: claim.claimedBy, githubAccount: claim.account } }));
    assert.ok(initial.record({ kind: "github.issue", subject, details: { action: "review-fix-started", requestId: randomUUID(),
      roundId: randomUUID(), actor: claim.claimedBy, githubAccount: claim.account } }));
    assert.ok(initial.record({ kind: "github.issue", subject, details: { action: "review-fix-started",
      planId: randomUUID(), actor: claim.claimedBy, githubAccount: claim.account } }));
    assert.ok(initial.record({ kind: "github.issue", subject, details: { action: "review-fix-connected", requestId,
      actor: claim.claimedBy, githubAccount: claim.account, failure: { stage: "tests", reason: "check-failed" } } }));
  } finally { initial.close(); }
  const first = open();
  let binding: string | undefined;
  try {
    const item = first.service.snapshot(true, "member").items[0];
    assert.ok(item && "recoveryHistory" in item);
    const history = item.recoveryHistory as { binding: string; reviewFixCount: number; legacyRoundsUnknown: boolean };
    assert.equal(history.reviewFixCount, 2);
    assert.equal(history.legacyRoundsUnknown, true);
    binding = history.binding;
    assert.ok(binding);
    const input = { repo: "a/b", issue: 4, binding, id, kind: "manual", action: "start", pull: pull.number, from };
    await assert.rejects(first.service.recordTakeover(input, "member"), /无法保存/);
    assert.equal(first.checkpoint.load()[0]?.takeovers, undefined);
    assert.equal(reads, 1);
    rejectAction = undefined;
    const left = first.service.recordTakeover(input, "member");
    const right = first.service.recordTakeover(input, "member");
    assert.throws(() => first.service.recordTakeover({ ...input, id: randomUUID() }, "member"), /正在核对/);
    assert.deepEqual(await left, await right);
    assert.equal(reads, 2);
    assert.equal(first.checkpoint.load()[0]?.takeovers?.length, 1);
    assert.throws(() => first.service.recordTakeover({ ...input, repo: "other/repo" }, "member"), /原工单仓库/);
    assert.throws(() => first.service.recordTakeover(input, "colleague"), /当前认领人/);
    assert.throws(() => first.service.recordTakeover({ ...input, binding: "b".repeat(64) }, "member"), /绑定已变化/);
    assert.throws(() => first.service.recordTakeover({ ...input, kind: "codex" }, "member"), /另一份登记/);
    rejectAction = "takeover-ended";
    await assert.rejects(first.service.recordTakeover({ ...input, action: "end", outcome: "failed" }, "member"), /无法保存/);
    assert.equal(first.checkpoint.load()[0]?.takeovers?.[0]?.ended, undefined);
  } finally { await first.service.close(); first.audit.close(); }
  assert.ok(binding);
  rejectAction = undefined;
  const second = open();
  try {
    const input = { repo: "a/b", issue: 4, binding, id, kind: "manual", action: "start", pull: pull.number, from };
    assert.equal((await second.service.recordTakeover(input, "member")).id, id);
    assert.equal(reads, 3);
    const end = { ...input, action: "end", outcome: "failed" };
    const receipt = await second.service.recordTakeover(end, "member");
    assert.equal(receipt.ended?.outcome, "failed");
    const participation = second.service.progressClaim(4)?.participation;
    assert.deepEqual(participation?.takeovers, [{ kind: "manual", outcome: "failed", verified: false }]);
    assert.deepEqual(participation?.failures, Array(3).fill("隔离检查 · 质量命令退出失败"));
    assert.ok(!JSON.stringify(participation).includes(binding));
    assert.deepEqual(await second.service.recordTakeover(end, "member"), receipt);
    assert.equal(reads, 4);
    const history = second.recovery.issueRecoveryEvents(subject, claim);
    assert.equal(history.reviewFixCount, 2);
    assert.equal(history.events.filter(event => event.action === "takeover-started").length, 1);
    assert.equal(history.events.filter(event => event.action === "takeover-ended").length, 1);
    assert.equal(JSON.stringify([...second.audit.readBusinessDetails("github.issue", subject, true)]).includes(id), false);
    assert.equal(history.events.filter(event => event.failure?.reason === "check-failed").length, 3);
    assert.equal(history.events.filter(event => event.legacy).length, 1);
    assert.deepEqual(new Set(history.events.flatMap(event => event.roundId ? [event.roundId] : [])), new Set([firstRound, secondRound]));
    assert.deepEqual(f.calls, { assign: 0, verify: 0 });
  } finally { await second.service.close(); second.audit.close(); }
});

async function finishBeforePull(merged: boolean) {
  const f = fixture();
  f.item.assignees = ["developer"];
  f.records.set("4", { ...f.item, requestId: randomUUID(), account: "developer", claimedBy: "member",
    phase: "deliveryFailed", syncedAt: 0, failure: { stage: "tests", reason: "check-failed" },
    approval: { flowId: randomUUID(), planId: randomUUID(), version: 1, issueRevision: issueRevision(f.item),
      quality: { policy: 1, flowDigest: "a".repeat(64), batchDigest: "b".repeat(64) } },
    delivery: { files: ["src/approved.mts"], dependsOn: [], instructions: "仅执行原批准范围" } });
  const open = () => createIssueDispatch(f.tracker, f.store, async () => assert.fail("不可核验"), () => true, 1, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
    prepare: async () => assert.fail("不可执行"),
  });
  let service = open();
  try {
    const item = service.snapshot(true, "member").items[0];
    assert.ok(item && "recoveryHistory" in item);
    const { binding } = item.recoveryHistory as { binding: string };
    const input = { repo: "a/b", issue: 4, binding, id: randomUUID(), kind: "codex" };
    const start = await service.recordTakeover({ ...input, action: "start" }, "member");
    assert.equal(start.started.verification.from, "unknown");
    f.item.pulls = [{ number: 91, state: merged ? "MERGED" : "OPEN", head, baseName: "main", url: "https://github.com/a/b/pull/91" }];
    if (merged) f.item.state = "CLOSED";
    await service.refresh();
    await service.close();
    service = open();
    assert.equal(service.amendmentClaim(4)?.pulls[0]?.number, 91);
    const finish = { ...input, action: "end", outcome: "completed" };
    assert.throws(() => service.recordTakeover({ ...finish, pull: 91, from: head }, "member"), /另一份登记/);
    f.item.assignees = ["other"];
    await assert.rejects(service.recordTakeover(finish, "member"), /认领或审批/);
    f.item.assignees = ["developer"];
    const end = await service.recordTakeover(finish, "member");
    assert.deepEqual(await service.recordTakeover(finish, "member"), end);
    assert.equal(end.ended?.verification.account, "verified");
    assert.equal(end.ended?.verification.scope, "unknown");
    assert.equal(end.ended?.head, undefined);
    assert.equal(end.ended?.files, undefined);
  } finally { await service.close(); }
}

test("[AC-1] [Issue #526] 建 PR 前的接手在创建 PR 后仍能结束，提交归属未知", () => finishBeforePull(false));
test("[AC-1] [Issue #526] 建 PR 前的接手在合并关单后仍能结束，提交归属未知", () => finishBeforePull(true));

test("[AC-2] [Issue #526] 续修启动保存失败时不调用执行器，发布回执丢失后重开沿用已保存轮次", async t => {
  const { claim, connection } = submittedFixture();
  assert.ok(claim.delivery && claim.pull);
  connection.delivery.checkoutPublished = async () => assert.fail("不可检出");
  connection.delivery.updatePublished = async () => assert.fail("不可发布");
  let writes = 0;
  let starts = 0;
  const service = createIssueDispatch(connection, {
    load: () => [claim], save(_key, row, event) {
      if (event?.details.action !== "review-fix-started") return true;
      writes++;
      assert.ok(row.reviewFix?.roundId);
      assert.equal(event.details.roundId, row.reviewFix.roundId);
      assert.equal(event.details.requestId, claim.requestId);
      return false;
    },
  }, async () => assert.fail("不可认领"), () => true, 1, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
    reviewFix: { issue: claim.number, pull: claim.pull.number, head, base: "main", files: claim.delivery.files, instructions: "按原授权续修" },
    prepare: async () => { starts++; assert.fail("不可启动"); },
  });
  try {
    await assert.rejects(service.refresh(), /无法保存/);
    assert.equal(writes, 1);
    assert.equal(starts, 0);
    assert.equal(service.amendmentClaim(claim.number)?.reviewFix, undefined);
  } finally { await service.close(); }
  const task = formalRepairFixture(t);
  task.start(false);
  await task.publish();
  const round = task.saved().reviewFix?.roundId;
  assert.ok(round);
  await task.stop();
  task.start(false);
  await task.confirm();
  for (const action of ["review-fix-started", "review-fix-checked", "review-fix-published"]) {
    const events = task.history.filter(event => event.action === action);
    assert.equal(events.length, 1, action);
    assert.equal(events[0]?.row.reviewFix?.roundId, round);
  }
  assert.equal(task.publications.length, 1);
});

test("[AC-1] [Issue #526] 同版验收要求当前双审、CI 和合并回执一致，旧版通过不能沿用", () => {
  const { claim, connection, receipts } = submittedFixture();
  assert.ok(claim.pull);
  const mergeCommit = "c".repeat(40);
  const pull = { ...claim.pull, state: "MERGED", mergeCommit };
  claim.pull = pull;
  claim.pulls = [pull];
  claim.reviewRepairs = [{ id: "round", head, decision: "approved", at: 1, issue: 8, completedHead: head,
    publication: { root: "round", files: [], pull: pull.number,
      batch: { id: "batch", actor: "member", flowId: "flow", planId: "plan", version: 1, drafts: [] } } }];
  claim.repairAcceptance = { head, pull: pull.number, mergeCommit, packetId: receipts.review.packetId,
    actor: "member", at: 2, closedIssues: [8] };
  const evidence = () => resolutionEvidence(connection.repo, claim, [], receipts.review);
  assert.deepEqual(evidence(), { pull: pull.number, head, ciPassed: true, reviewPassed: true, acceptedAt: 2 });
  receipts.review.packetId = "5".repeat(64);
  assert.equal(evidence()?.acceptedAt, undefined);
  receipts.review.packetId = claim.repairAcceptance.packetId;
  pull.ci = "PENDING";
  assert.equal(evidence()?.acceptedAt, undefined);
  pull.ci = "SUCCESS";
  receipts.review.key.head = "6".repeat(40);
  assert.equal(evidence()?.reviewPassed, undefined);
  assert.equal(evidence()?.acceptedAt, undefined);
  claim.pulls = [{ ...pull, head: receipts.review.key.head }];
  assert.equal(evidence(), undefined);
});

test("[AC-1] [Issue #526] 换头后重新同步和双审使用新提交，保留原发布目标", async () => {
  const { claim, connection, controls, receipts } = submittedFixture();
  const next = "2".repeat(40);
  connection.account = async () => claim.account;
  connection.delivery.takeoverPaths = async () => claim.delivery?.files ?? [];
  claim.reviewFix = { state: "failed", from: head };
  const events: GitHubIssueEvent[] = [];
  const service = createIssueDispatch(connection, {
    load: () => [claim], save(_key, _row, event) { if (event) events.push(event); return true; },
  }, async () => assert.fail("不可认领"), () => true, 1, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
    prepare: async () => assert.fail("不可启动"),
    async review() { return { ...receipts.review, key: { ...receipts.review.key, head: next } }; },
  });
  function history() {
    const item = service.snapshot(true, claim.claimedBy).items[0];
    assert.ok(item && "recoveryHistory" in item);
    return item.recoveryHistory as { binding: string; evidence?: { head: string; reviewPassed?: boolean } };
  }
  try {
    const base = { issue: claim.number, repo: connection.repo, binding: history().binding,
      kind: "manual", id: randomUUID(), pull: claim.pull?.number, from: head };
    await service.recordTakeover({ ...base, action: "start" }, claim.claimedBy);
    controls.pull = { ...controls.pull, head: next };
    await service.recordTakeover({ ...base, action: "end", outcome: "completed" }, claim.claimedBy);
    assert.equal(history().evidence, undefined);
    await service.refresh();
    await waitForDelivery("换头后取得同版双审", () => events.some(e => e.details.action === "delivery-review-pass"));
    for (const action of ["takeover-ended", "pull-sync", "delivery-review-pass"]) {
      assert.equal(events.find(e => e.details.action === action)?.details.head, next, action);
    }
    assert.equal(service.amendmentClaim(claim.number)?.target?.head, head);
    assert.deepEqual(history().evidence, { head: next, pull: claim.pull?.number, ciPassed: true, reviewPassed: true });
  } finally { await service.close(); }
});

test("[AC-2] [Issue #526] 本轮读取账号失败时上一轮测试失败只保留在恢复快照", async () => {
  const { claim, connection } = submittedFixture();
  assert.ok(claim.delivery && claim.pull);
  claim.failure = { stage: "tests", reason: "check-failed" };
  connection.account = async () => { throw Error("账号读取失败"); };
  connection.delivery.checkoutPublished = async () => assert.fail("不可检出");
  connection.delivery.updatePublished = async () => assert.fail("不可发布");
  const events: GitHubIssueEvent[] = [];
  const history = createDeliveryRecoveryHistory(function* () { for (const row of [...events].reverse()) yield row.details; });
  let starts = 0;
  const service = createIssueDispatch(connection, {
    load: () => [claim], save(_key, _row, event) { if (event) events.push(event); return true; },
  }, async () => assert.fail("不可认领"), () => true, 1, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
    reviewFix: { issue: claim.number, pull: claim.pull.number, head, base: "main", files: claim.delivery.files, instructions: "按原授权续修" },
    prepare: async () => { starts++; assert.fail("不可启动"); }, ...history,
  });
  try {
    await service.refresh();
    await waitForDelivery("预检失败已写回", () => events.some(row => row.details.action === "review-fix-failed"));
    const recorded = history.issueRecoveryEvents(`${connection.repo}#${claim.number}`, claim);
    assert.equal(recorded.reviewFixCount, 1);
    const failed = recorded.events.find(row => row.action === "review-fix-failed");
    assert.ok(failed?.roundId);
    assert.equal(failed.failure, undefined);
    assert.deepEqual(service.amendmentClaim(claim.number)?.failure, claim.failure);
    assert.equal(starts, 0);
  } finally { await service.close(); }
});
