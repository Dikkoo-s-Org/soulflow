import assert from "node:assert/strict";
import { mkdtemp, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../../src/audit/store.mts";
import { type DeliveryTracker, issueRevision, type IssueDetail, type IssuePull } from "../../../src/connections/issue-tracker.mts";
import { contentDigest } from "../../../src/execution/code-worker/protocol.mts";
import { type DeliveryFailure, IssueDeliveryFailed, parseDeliveryPlan,} from "../../../src/execution/issue/deliver.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { spec } from "../../fixtures/github/delivery.mts";

test("交付失败留存可用诊断，仅在原授权内重试一次", async t => {
  const hash = "a".repeat(64);
  const baseRevision = "b".repeat(40);
  const issue: IssueDetail = { number: 7, title: "修复回执", body: "保留批准范围。", url: "https://github.com/a/b/issues/7",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const first: Claim = { ...issue, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member",
    phase: "waiting", delivery: { ...spec, baseRevision }, approval: { flowId: "flow", planId: "plan", version: 1,
      issueRevision: issueRevision(issue), quality: { policy: 1, flowDigest: hash, batchDigest: hash } } };

  for (const scenario of ["normal", "retry-save-failed", "legacy", "scope", "reassigned", "changed", "linked", "published", "unconfigured", "worker-recheck-failed",
    "old-format", "old-format-unconfigured", "new-format"] as const) {
    await t.test(scenario, async sub => {
      const directory = await mkdtemp(join(tmpdir(), "souflow-delivery-retry-"));
      sub.after(() => rm(directory, { recursive: true, force: true }));
      const path = join(directory, "audit.sqlite");
      let stored = structuredClone(first);
      if (!["normal", "retry-save-failed", "scope", "worker-recheck-failed"].includes(scenario)) stored.phase = "deliveryFailed";
      if (scenario === "published") stored.target = { branch: "feat/7-existing", head: baseRevision };
      if (scenario.includes("format")) {
        stored.retryCount = 1;
        stored.failure = { stage: "patch", reason: "format", ...(scenario === "new-format" ? { patchIssue: { code: "edit-count" } } : {}) };
      }
      const seed = openActivityStore(path);
      assert.ok(seed.checkpoint<Claim>("github-issues:a/b").save("7", stored));
      seed.close();
      const observed = structuredClone(issue);
      if (scenario === "reassigned") observed.assignees = ["another"];
      if (scenario === "changed") observed.body = "工单被重新编辑。";
      if (scenario === "linked") observed.pulls = [{ number: 8, state: "OPEN", url: "https://github.com/a/b/pull/8" }];
      let retries = 0;
      const attempts: (DeliveryFailure | undefined)[] = [];
      let published = 0;
      const tracker: DeliveryTracker = {
        repo: "a/b", candidates: async () => [], read: async () => structuredClone(observed), account: async () => "member",
        assign: async () => assert.fail("不能再次改动 GitHub 负责人"),
        delivery: {
          checkout: async () => assert.fail("调度测试不需要真实工作区"), find: async () => undefined,
          publish: async () => { published++; return { number: 9, state: "OPEN", url: "https://github.com/a/b/pull/9" }; },
        },
      };
      const run = async () => {
        const audit = openActivityStore(path);
        const checkpoint = audit.checkpoint<Claim>("github-issues:a/b");
        const rejectRetrySave = scenario === "retry-save-failed" && attempts.length === 0;
        let rejected = 0;
        const dispatch = createIssueDispatch(tracker, { ...checkpoint, save(key, value, event) {
          const action = (event?.details as { action?: string } | undefined)?.action;
          if (rejectRetrySave && action === "retry-queued") { rejected++; return false; }
          return checkpoint.save(key, value, event);
        } }, async () => assert.fail("不能改走另一类派发"),
          audit.record, 1, new Map([["member", tracker]]), {
            specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
            ...(scenario === "worker-recheck-failed" ? { hasWorkerAttempt: () => true } : {}),
            ...(!scenario.includes("unconfigured") ? { recoverFailedIssue: 7 } : {}),
            async prepare(input) {
              attempts.push(input.previousFailure);
              assert.deepEqual(input.spec, first.delivery);
              if (scenario === "old-format") {
                input.repairing?.({ code: "edit-count", count: 17 });
                throw new IssueDeliveryFailed({ stage: "patch", reason: "format", patchIssue: { code: "edit-count", count: 17 } });
              }
              if (scenario === "worker-recheck-failed") throw new IssueDeliveryFailed({ stage: "tests", reason: "check-failed" });
              if (scenario !== "legacy") throw new IssueDeliveryFailed({ stage: "patch", reason: scenario === "scope" ? "scope" : "match" });
              return { workspace: "fixture", branch: input.branch, base: baseRevision, head: "c".repeat(40) };
            },
          });
        try {
          for (let i = 0; i < (rejectRetrySave ? 1 : 3); i++) {
            await dispatch.refresh();
            await setImmediate();
          }
          if (rejectRetrySave) {
            assert.equal(rejected, 1);
            assert.equal(attempts.length, 1, "入队写失败时不开始第二次执行");
            const [persisted] = checkpoint.load();
            assert.equal(persisted?.phase, "deliveryFailed", "SQLite 保留已提交的停止状态");
            assert.deepEqual(persisted?.failure, { stage: "patch", reason: "match" });
            assert.equal(persisted?.retryCount, undefined, "失败的入队没有消耗重试次数");
            assert.deepEqual(dispatch.amendmentClaim(7), { ...persisted, phase: "uncertain" });
            assert.equal(dispatch.snapshot(true).items[0]?.progress, "待核对");
            assert.equal(audit.report(1).recent.some(event => (event.details as { action?: string } | null)?.action === "retry-queued"), false);
          }
        } finally {
          await dispatch.close();
          const [current] = checkpoint.load();
          assert.ok(current);
          stored = current;
          retries = audit.report(1).recent.filter(event => (event.details as { action?: string } | null)?.action === "retry-queued").length;
          audit.close();
        }
      };
      await run();
      await run();
      assert.deepEqual(attempts, scenario === "normal" || scenario === "retry-save-failed" ? [undefined, { stage: "patch", reason: "match" }]
        : scenario === "worker-recheck-failed" ? [undefined]
        : scenario === "legacy" ? [{ stage: "legacy", reason: "unavailable" }] : scenario === "scope" ? [undefined]
        : scenario === "old-format" ? [{ stage: "patch", reason: "format" }] : []);
      assert.equal(published, scenario === "legacy" ? 1 : 0);
      if (scenario === "normal") assert.deepEqual(stored.failure, { stage: "patch", reason: "match" });
      if (scenario === "old-format") {
        assert.equal(stored.retryCount, 2);
        const audit = openActivityStore(path);
        try {
          const recent = audit.report(1).recent.map(event => event.details as { action?: string; patchCheck?: unknown } | null);
          assert.equal(recent.filter(details => details?.action === "patch-recovery-queued").length, 1);
          assert.deepEqual(recent.find(details => details?.action === "patch-repair")?.patchCheck, { code: "edit-count", count: 17 });
        } finally { audit.close(); }
      }
      assert.equal(retries, ["normal", "retry-save-failed", "legacy", "reassigned", "changed", "linked"].includes(scenario) ? 1 : 0);
    });
  }
});

test("确有设备失败回执的已授权工单只重试一次，仍复核授权和 GitHub 状态", async t => {
  const baseRevision = "b".repeat(40);
  const quality = { policy: 1, flowDigest: "c".repeat(64), batchDigest: "d".repeat(64) };
  const issue: IssueDetail = { number: 7, title: "恢复派发", body: "原工单", url: "https://github.com/a/b/issues/7",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const approval = { flowId: "flow", planId: "plan", version: 4, issueRevision: issueRevision(issue), quality };
  for (const scenario of ["old", "current", "restart-before-failure-save", "restart-without-receipt", "missing-receipt",
    "stale-approval", "changed-issue", "linked-pr", "already-pushed", "recovery-configured", "recovery-other-attempt",
    "recovery-previous-attempt", "recovery-codex-failure", "recovery-diagnostics", "recovery-exhausted", "evidence-without-recovery-config"] as const) {
    await t.test(scenario, async () => {
      const events: { action?: string; workerAttempt?: string }[] = [];
      let prepares = 0;
      let stored: Claim = { ...issue, syncedAt: 0, requestId: "approval", claimedBy: "member", account: "member",
        phase: scenario === "current" ? "waiting" : scenario.startsWith("restart-") || scenario === "evidence-without-recovery-config" ? "developing" : "uncertain",
        delivery: { ...spec, baseRevision }, approval,
        ...(!scenario.startsWith("restart-") && scenario !== "evidence-without-recovery-config"
          ? { failure: { stage: "preflight", reason: "unavailable" } } : {}),
        ...(scenario === "already-pushed" ? { target: { branch: "feat/7-existing", head: baseRevision } } : {}) };
      const observed = structuredClone(issue);
      if (scenario === "changed-issue") observed.body = "另一个版本";
      if (scenario === "linked-pr") observed.pulls = [{ number: 9, state: "OPEN", url: "https://github.com/a/b/pull/9" }];
      if (scenario.startsWith("recovery-")) stored = { ...stored, phase: "deliveryFailed",
        retryCount: scenario === "recovery-exhausted" ? 2 : 1,
        retriedWorkerAttempt: scenario === "recovery-previous-attempt" ? "confirmed-attempt" : "first-attempt",
        failure: { stage: "device", reason: "device-failed", workerStage: scenario === "recovery-codex-failure" ? "codex" : "tests",
          ...(scenario === "recovery-diagnostics" || scenario === "recovery-exhausted" ? { isolation: { step: "quality" as const, outcome: "exit" as const,
            exitCode: 2, diagnostics: ["src/example.mts:3:4 TS2322"] },
            candidateDigest: contentDigest("candidate") } : {}) } };
      const tracker: DeliveryTracker = {
        repo: "a/b", candidates: async () => [], read: async () => observed, account: async () => "member", assign: async () => {},
        delivery: { checkout: async () => ({ base: "main", author: "fixture", email: "fixture@example.test" }), find: async () => undefined,
          publish: async () => { assert.fail("失败的执行不能发布"); } },
      };
      for (let restart = 0; restart < 2; restart++) {
        const dispatch = createIssueDispatch(tracker, { load: () => [stored], save(_id, next, event) {
          stored = next;
          if (event) events.push(event.details as typeof events[number]);
          return true;
        } }, async () => "", () => true, 2, new Map(), {
          specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
          ...(scenario.startsWith("recovery-") || scenario === "restart-before-failure-save" ? { recoverDeviceTestAttempts:
            new Set([scenario === "recovery-other-attempt" ? "different-attempt" : "confirmed-attempt"]) } : {}),
          reviewScopeCurrent: () => scenario !== "stale-approval",
          failedWorkerAttempt(scope) {
            assert.deepEqual(scope, { repo: "a/b", issue: 7, issueRevision: approval.issueRevision,
              plan: { flowId: "flow", version: 4, flowDigest: quality.flowDigest, batchDigest: quality.batchDigest } });
            return scenario === "missing-receipt" || scenario === "restart-without-receipt" ? undefined : {
              id: "confirmed-attempt", failureStage: scenario === "recovery-codex-failure" ? "codex" : "tests",
              ...(scenario === "recovery-diagnostics" || scenario === "recovery-exhausted" ? { isolation: { step: "quality" as const, outcome: "exit" as const,
                exitCode: 2, diagnostics: ["src/example.mts:3:4 TS2322"] }, candidateDigest: contentDigest("candidate"),
                candidateFiles: [{ path: "src/example.mts", before: "a".repeat(64), after: "b".repeat(64), mode: 0o100644 as const }],
                candidatePatch: "diff --git a/src/example.mts b/src/example.mts\n",
                candidatePatchDigest: contentDigest("diff --git a/src/example.mts b/src/example.mts\n") } : {}) };
          },
          async prepare(input, _connected, signal) {
            prepares++;
            assert.deepEqual(input.spec, { ...spec, baseRevision });
            if (scenario === "recovery-diagnostics" || scenario === "recovery-exhausted") {
              assert.match(input.previousFailure?.isolation?.diagnostics?.[0] ?? "", /TS2322/);
              assert.match(input.previousFailure?.candidateDigest ?? "", /^[a-f0-9]{64}$/);
              assert.match(input.previousFailure?.candidatePatch ?? "", /^diff --git/);
            }
            await input.revalidateWorker?.(signal);
            throw new IssueDeliveryFailed({ stage: "device", reason: "device-failed", workerStage: "tests" });
          },
        });
        try {
          if ((scenario === "recovery-diagnostics" || scenario === "recovery-exhausted") && restart === 0) {
            const snapshot = dispatch.snapshot(true);
            const item = snapshot.items.find(candidate => candidate.number === issue.number);
            const evidence = (item as { failureEvidence?: { diagnostics: string[]; summary: string; candidateDigest?: string } } | undefined)?.failureEvidence;
              assert.equal(evidence?.diagnostics[0], "src/example.mts:3:4 TS2322");
            assert.match(evidence?.summary ?? "", /退出码 2/);
            assert.match(evidence?.candidateDigest ?? "", /^[a-f0-9]{64}$/);
            assert.doesNotMatch(JSON.stringify(item), /diff --git/);
          }
          for (let i = 0; i < 3; i++) {
            await dispatch.refresh();
            await setImmediate();
          }
        } finally { await dispatch.close(); }
      }
      assert.equal(prepares, scenario === "current" ? 1 : 0);
      const retries = events.filter(event => event.action === "worker-retry-queued");
      assert.equal(retries.length, 0);
      if (scenario === "recovery-exhausted") {
        assert.equal(stored.retryCount, 2);
        assert.deepEqual(stored.failure?.isolation?.diagnostics, ["src/example.mts:3:4 TS2322"]);
      }
      if (scenario === "evidence-without-recovery-config") {
        assert.equal(stored.failure?.stage, "device");
        assert.equal(stored.failure?.workerStage, "tests");
        assert.equal(stored.interruptedDevelopment, undefined);
        assert.equal(stored.phase, "uncertain");
      }
    });
  }
});

test("当前主干复核续派沿用原工单，重复刷新及重启只开工一次", async t => {
  const baseRevision = "a".repeat(40);
  const head = "b".repeat(40);
  const mergeCommit = "c".repeat(40);
  const revision = "d".repeat(40);
  const source = "src/upstream.mts";
  const requestId = "00000000-0000-4000-8000-000000000001";
  const quality = { policy: 1, flowDigest: "a".repeat(64), batchDigest: "b".repeat(64) };
  const merged: IssuePull = { number: 10, url: "https://github.com/a/b/pull/10", state: "MERGED", head, mergeCommit, baseName: "main", ci: "SUCCESS" };
  const upstream: IssueDetail = { number: 1, title: "上游", body: "已批准的上游", url: "https://github.com/a/b/issues/1",
    state: "CLOSED", assignees: ["member"], pulls: [merged] };
  const downstream: IssueDetail = { number: 2, title: "下游", body: "固定需求", url: "https://github.com/a/b/issues/2",
    state: "OPEN", assignees: ["member"], pulls: [] };
  const approval = (issue: IssueDetail) => ({ flowId: "original-flow", planId: "original-plan", version: 14, issueRevision: issueRevision(issue), quality });
  const sourceRefresh = { issue: 2, requestId, version: 14, issueRevision: issueRevision(downstream), revision };
  for (const scenario of ["passed", "prior-offer", "scope-changed", "source-block", "issue-changed", "restart-before-offer", "transient-review",
    "recovery-after-worker-failure", "recovery-wrong-attempt", "recovery-no-paired-config", "recovery-newer-attempt",
    "recovery-transient-review", "recovery-restarted-after-review", "recovery-legacy-waiting", "recovery-legacy-migrated-waiting", "recovery-legacy-no-paired-config",
    "recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted", "recovery-legacy-independent", "recovery-pending-revoked",
    "recovery-source-block", "recovery-publish-read-retry"] as const) {
    await t.test(scenario, async () => {
      const attemptId = "00000000-0000-4000-8000-000000000002";
      const requestedRefresh = scenario.startsWith("recovery-")
        ? { ...sourceRefresh, ...(!["recovery-no-paired-config", "recovery-legacy-no-paired-config"].includes(scenario) ? { attemptId:
          scenario === "recovery-wrong-attempt" ? "00000000-0000-4000-8000-000000000003" : attemptId } : {}) }
        : sourceRefresh;
      const records = new Map<string, Claim>();
      const make = (row: IssueDetail) => ({ ...row, requestId, claimedBy: "member", account: "member", syncedAt: 0, approval: approval(row) });
      records.set("1", { ...make(upstream), phase: "submitted", target: { branch: "feat/upstream", head }, pull: merged,
        delivery: { ...spec, files: [source], baseRevision } });
      const recovery = scenario.startsWith("recovery-");
      const preReviewRestart = scenario === "recovery-restarted-after-review";
      const migratedLegacy = scenario === "recovery-legacy-migrated-waiting";
      const legacyWaiting = migratedLegacy || ["recovery-legacy-waiting", "recovery-legacy-no-paired-config", "recovery-legacy-newer-attempt",
        "recovery-legacy-retry-exhausted", "recovery-legacy-independent"].includes(scenario);
      const revokedPending = scenario === "recovery-pending-revoked";
      records.set("2", { ...make(downstream), phase: preReviewRestart ? "developing"
        : legacyWaiting ? "waiting" : recovery ? "deliveryFailed" : "uncertain",
        failure: scenario.startsWith("recovery-") ? { stage: "device", reason: "device-failed",
          workerStage: scenario === "recovery-legacy-newer-attempt" ? "codex" : "tests" }
          : { stage: "preflight", reason: "unavailable" },
        ...(preReviewRestart || revokedPending || migratedLegacy ? { pendingWorkerAttempt: attemptId } : {}),
        ...(legacyWaiting ? { retryCount: scenario === "recovery-legacy-retry-exhausted" ? 2 : 1, retriedWorkerAttempt: attemptId } : {}),
        delivery: { ...spec, baseRevision, dependsOn: [1], sourcePaths: [source],
          ...(scenario === "recovery-legacy-independent" ? {} : { sourceFrom: [{ path: source, issue: 1 }] }) },
        ...(scenario.startsWith("recovery-") ? { ...(preReviewRestart ? {} : { sessionId: "previous-session" }),
          sourceRefresh: { revision: preReviewRestart ? revision : "e".repeat(40), state: "passed" as const, woken: true } }
          : scenario === "restart-before-offer" ? { phase: "developing", sourceRefresh: { revision, state: "passed" as const, woken: true } } : {}) });
      const events: string[] = [];
      let starts = 0;
      let publications = 0;
      let transientReviewThrown = false;
      let restartAfterReviewThrown = false;
      let workerWasOffered = false;
      let failPublishRead = true;
      const childPull: IssuePull = { number: 11, state: "OPEN", baseName: "main", head: revision, url: "https://github.com/a/b/pull/11" };
      const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], read: async number => {
        if (scenario === "recovery-publish-read-retry" && number === 2 && workerWasOffered && failPublishRead) {
          failPublishRead = false;
          throw Error("模拟一次 GitHub 回读失败");
        }
        return number === 1 ? upstream
          : { ...downstream, ...(scenario === "issue-changed" ? { body: "未批准的需求变更" } : {}), pulls: publications ? [childPull] : [] };
      },
        account: async () => "member", assign: async () => assert.fail("不能重新认领"), delivery: {
          checkout: async () => { throw Error("本用例隔离调度状态"); },
          find: async branch => branch === "feat/upstream" ? merged : publications ? childPull : undefined,
          publish: async input => { assert.equal(input.issue, 2); publications++; return childPull; },
        } };
      for (let restart = 0; restart < 2; restart++) {
        const dispatch = createIssueDispatch(tracker, { load: () => [...records.values()], save(id, claim, event) {
          records.set(id, claim);
          const action = (event?.details as { action?: string } | undefined)?.action;
          if (action) events.push(action);
          return true;
        } }, async () => assert.fail("不能改走只读核验"), () => true, 2, new Map(), {
          specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000, sourceRefresh: requestedRefresh,
          ...((migratedLegacy || ["recovery-after-worker-failure", "recovery-wrong-attempt", "recovery-transient-review", "recovery-no-paired-config",
            "recovery-newer-attempt", "recovery-restarted-after-review", "recovery-legacy-waiting", "recovery-legacy-no-paired-config",
            "recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted", "recovery-legacy-independent", "recovery-pending-revoked",
            "recovery-source-block", "recovery-publish-read-retry"].includes(scenario)) ? {
            recoverDeviceTestAttempts: new Set(scenario === "recovery-pending-revoked" ? [] : [attemptId]),
          failedWorkerAttempt: () => ({ id: ["recovery-newer-attempt", "recovery-legacy-newer-attempt"].includes(scenario)
            ? "00000000-0000-4000-8000-000000000004" : attemptId,
            failureStage: scenario === "recovery-legacy-newer-attempt" ? "codex" as const : "tests" as const }),
          } : {}),
          hasWorkerAttempt: () => scenario.startsWith("recovery-") || scenario === "prior-offer" || starts > 0,
          reviewScopeCurrent: () => scenario !== "scope-changed",
          reviewSourceHandoff: async () => ({ status: ["source-block", "recovery-source-block"].includes(scenario) ? "block" : "pass", ticket: "T3",
            revision, paths: [source], sourceDigest: quality.flowDigest, summary: "引用原工单的固定源码",
            evidence: [{ ref: `repo:${source}`, quote: "approved source" }] }),
          async prepare({ spec: received, sourceHandoff: refresh, upstream: merges, branch, previousFailure, workerOffered, revalidateWorker }, connected, signal) {
            assert.ok(refresh);
            assert.equal(received.baseRevision, baseRevision);
            assert.equal(refresh.refreshRevision, revision);
            assert.deepEqual(merges, [mergeCommit]);
            if (scenario === "recovery-after-worker-failure") assert.equal(previousFailure?.workerStage, "tests");
            if (["transient-review", "recovery-transient-review"].includes(scenario) && !transientReviewThrown) {
              transientReviewThrown = true;
              throw Error("短时读取错误");
            }
            const producers = await refresh.current("main", signal);
            await refresh.review({ original: baseRevision, execution: revision, producers, changedPaths: [source], blobs: [], refreshed: true },
              { [source]: "approved source" }, signal);
            await revalidateWorker?.(signal);
            refresh.ready();
            if (scenario === "recovery-restarted-after-review" && !restartAfterReviewThrown) {
              restartAfterReviewThrown = true;
              throw Error("模拟复核通过后、派发前重启");
            }
            await revalidateWorker?.(signal);
            if (workerOffered) {
              workerOffered("new-attempt-id");
              workerWasOffered = true;
            }
            starts++;
            connected("original-model-session");
            return { workspace: "fixture", base: "main", branch, head: revision, executionRevision: revision };
          },
        });
        try { for (let count = 0; count < 3; count++) { await dispatch.refresh(); await setImmediate(); } }
        finally { await dispatch.close(); }
      }
      const expected = migratedLegacy || ["passed", "restart-before-offer", "transient-review", "recovery-after-worker-failure", "recovery-transient-review",
        "recovery-restarted-after-review", "recovery-legacy-waiting", "recovery-publish-read-retry"].includes(scenario) ? 1 : 0;
      assert.equal(starts, expected);
      assert.equal(publications, expected);
      if (!scenario.startsWith("recovery-")) assert.equal(events.filter(action => action === "woken").length,
        scenario === "restart-before-offer" ? 0 : expected);
      assert.equal(events.filter(action => action === "source-refresh-resumed").length,
        scenario === "restart-before-offer" ? 1 : 0);
      assert.equal(events.filter(action => action === "worker-redispatched").length,
        migratedLegacy || ["recovery-after-worker-failure", "recovery-transient-review", "recovery-restarted-after-review", "recovery-legacy-waiting",
          "recovery-publish-read-retry"].includes(scenario) ? 1 : 0);
      assert.equal(events.filter(action => action === "approved-source-refresh").length,
        ["transient-review", "issue-changed"].includes(scenario) ? 2
          : ["recovery-transient-review", "recovery-restarted-after-review"].includes(scenario) ? 2
            : ["scope-changed", "prior-offer", "recovery-wrong-attempt", "recovery-no-paired-config", "recovery-newer-attempt",
              "recovery-legacy-no-paired-config", "recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted",
              "recovery-legacy-independent", "recovery-pending-revoked"].includes(scenario) ? 0 : 1);
      assert.equal(events.filter(action => action === "worker-retry-queued").length,
        ["recovery-after-worker-failure", "recovery-transient-review", "recovery-source-block", "recovery-publish-read-retry"].includes(scenario) ? 1 : 0);
      assert.equal(events.filter(action => action === "worker-recovery-migrated").length,
        scenario === "recovery-legacy-waiting" ? 1 : 0);
      if (["recovery-legacy-newer-attempt", "recovery-legacy-retry-exhausted", "recovery-legacy-independent",
        "recovery-pending-revoked"].includes(scenario)) {
        assert.equal(starts, 0);
        assert.equal(publications, 0);
        assert.equal(records.get("2")?.phase, "uncertain");
        assert.equal(events.filter(action => action === "worker-recovery-configuration-required").length, 1);
        assert.equal(events.filter(action => action === "worker-retry-resumed").length, 0);
      }
      if (migratedLegacy || ["recovery-after-worker-failure", "recovery-transient-review", "recovery-restarted-after-review", "recovery-legacy-waiting"].includes(scenario)) {
        assert.equal(records.get("2")?.retriedWorkerAttempt, attemptId);
        assert.equal(records.get("2")?.recoveryDispatchAttempt, "new-attempt-id");
        assert.equal(records.get("2")?.pendingWorkerAttempt, undefined);
        assert.equal(records.get("2")?.retryCount, 1);
        assert.equal(records.get("2")?.sourceRefresh?.revision, revision);
      }
      assert.deepEqual(records.get("2")?.approval, approval(downstream));
      assert.equal(records.get("2")?.delivery?.baseRevision, baseRevision);
      if (scenario === "recovery-source-block") {
        assert.equal(records.get("2")?.phase, "uncertain");
        assert.equal(events.filter(action => action === "dependency-source-block").length, 1);
        assert.equal(events.filter(action => action === "worker-retry-resumed").length, 0);
      }
    });
  }
});

test("开 PR 回执丢失后只做回读，指定 PR 关闭重开并合并后才唤醒一次", async () => {
  const specs = parseDeliveryPlan(JSON.stringify({ 1: spec, 2: { ...spec, dependsOn: [1] } }));
  const rows: IssueDetail[] = [1, 2, 3].map(number => ({
    number, title: `Issue ${number}`, url: `https://github.com/a/b/issues/${number}`, state: "OPEN",
    assignees: [], body: "外部正文不进入开发配置", pulls: [],
  }));
  const item = (number: number) => {
    const found = rows.find(row => row.number === number);
    assert.ok(found);
    return found;
  };
  const records = new Map<string, Claim>();
  const steps: { number: number; upstream: string[] }[] = [];
  const pulls = new Map<string, IssuePull>();
  let pushes = 0;
  const tracker: DeliveryTracker = {
    repo: "a/b",
    candidates: async () => rows.filter(row => !row.assignees.length),
    read: async number => structuredClone(item(number)),
    account: async () => "member",
    assign: async (number, login) => { item(number).assignees = [login]; },
    delivery: {
      checkout: async () => { throw Error("仅验证调度。"); },
      find: async branch => structuredClone(pulls.get(branch)),
      publish: async ({ branch, issue }) => {
        pushes++;
        const pull = { number: issue + 100, url: `https://github.com/a/b/pull/${issue + 100}`, state: "OPEN", ci: "SUCCESS" };
        pulls.set(branch, pull);
        if (issue === 1) throw Error("GitHub 回执丢失。");
        return pull;
      },
    },
  };
  const store = { load: () => [...records.values()], save(id: string, row: Claim) { records.set(id, structuredClone(row)); return true; } };
  const open = (activeSpecs = specs) => createIssueDispatch(tracker, store, async () => assert.fail("交付计划不能进入核验分支。"), () => true, 2,
    new Map([["member", tracker]]), {
      specs: activeSpecs, pollMs: 60_000, async prepare({ number, branch, upstream }, connected, _signal, assigned) {
        steps.push({ number, upstream });
        assigned?.({ label: number === 1 ? "primary" : "secondary", active: 0, capacity: 1, reason: "测试账号" });
        connected(`session-${number}`);
        return { workspace: "fixture", branch, base: "main", head: "a".repeat(40) };
      },
    });
  let first = open();
  try {
    await first.claim("a", "member");
    await first.claim("b", "member");
    await setImmediate();
    assert.equal(records.get("1")?.phase, "uncertain");
    assert.equal(records.get("1")?.accountAssignment?.label, "primary");
    assert.equal(records.get("2")?.phase, "waiting");
    await assert.rejects(first.claim("c", "member"), /没有可领取/);
  } finally { await first.close(); }

  const waiting = records.get("2");
  assert.ok(waiting);
  for (const activeSpecs of [new Map([[1, spec]]), parseDeliveryPlan(JSON.stringify({
    1: spec, 2: { ...spec, files: ["tests/only.mts"], dependsOn: [1] },
  })), parseDeliveryPlan(JSON.stringify({ 1: spec, 2: spec }))]) {
    const restarted = open(activeSpecs);
    try {
      await restarted.refresh();
      assert.equal(records.get("2")?.phase, "uncertain");
      assert.equal(steps.length, 1);
    } finally { await restarted.close(); }
    records.set("2", waiting);
  }

  first = open();
  try {
    item(1).pulls = [{ number: 999, url: "https://github.com/a/b/pull/999", state: "MERGED", mergeCommit: "b".repeat(40) }];
    await first.refresh();
    assert.equal(records.get("1")?.phase, "submitted");
    assert.equal(records.get("2")?.phase, "waiting");
    const target = records.get("1")?.target;
    assert.ok(target);
    const pull = pulls.get(target.branch);
    assert.ok(pull);
    for (const state of ["CLOSED", "OPEN"]) {
      pull.state = state;
      await first.refresh();
      assert.equal(records.get("1")?.pull?.state, state);
      assert.equal(records.get("2")?.phase, "waiting");
      assert.equal(steps.length, 1);
    }
    const mergeCommit = "c".repeat(40);
    Object.assign(pull, { state: "MERGED", mergeCommit });
    await Promise.all([first.refresh(), first.refresh()]);
    await setImmediate();
    await first.refresh();
    assert.equal(records.get("2")?.phase, "submitted");
    const items = new Map(first.snapshot(false).items.map(item => [item.number, item]));
    const firstItem = items.get(1);
    const nextItem = items.get(2);
    assert.ok(firstItem && "accountAssignment" in firstItem && firstItem.accountAssignment);
    assert.ok(nextItem && "accountAssignment" in nextItem && nextItem.accountAssignment);
    assert.partialDeepStrictEqual(firstItem.accountAssignment, { label: "primary" });
    assert.partialDeepStrictEqual(nextItem.accountAssignment, { label: "secondary" });
    assert.deepEqual(steps, [{ number: 1, upstream: [] }, { number: 2, upstream: [mergeCommit] }]);
    assert.equal(pushes, 2);
  } finally { await first.close(); }
});
