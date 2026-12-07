import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import { issueRevision, type DeliveryTracker, type IssueDetail, } from "../../src/connections/issue-tracker.mts";
import { IssueDeliverySourcesChanged } from "../../src/delivery/execution-contracts.mts";
import { proveRefreshedSources } from "../../src/execution/issue/source-handoff.mts";
import { checkoutReviewedIssueBase } from "../../src/execution/issue/deliver.mts";
import { createConversationFlows, } from "../../src/planning/conversation/flow.mts";
import { createDecisionDemo, } from "../../src/workbench/decisions/demo.mts";
import { qualityPacket, reviewQuality } from "../../src/planning/tickets/quality.mts";
import { createIssueDevelopment } from "../../src/workbench/issue/development.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { createMembers } from "../../src/workbench/members.mts";
import { createPlanRevision } from "../../src/workbench/plan-revision.mts";
import { createWorkbenchRequestHandler } from "../../src/workbench/http/router.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";

test("源码交接放行回执", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-handoff-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "workbench.sqlite");
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: directory, encoding: "utf8", timeout: 10_000 })
    .replace(/\n$/, "");
  const source = "api.mts";
  const consumer = "consumer.test.mts";
  const unchangedSource = "stable.mts";
  git("init", "-q", "--initial-branch=main");
  await writeFile(join(directory, source), "export const ready = false;\n");
  await writeFile(join(directory, consumer), "import './api.mts';\n");
  await writeFile(join(directory, unchangedSource), "export const stable = true;\n");
  git("add", source, consumer, unchangedSource);
  git("commit", "-qm", "freeze approved sources");
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "upstream");
  await writeFile(join(directory, source), "export const ready = true;\n");
  git("commit", "-qam", "deliver upstream interface");
  const head = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  git("merge", "-q", "--no-ff", "--no-edit", "upstream");
  const mergeCommit = git("rev-parse", "main");
  const repo = "fixture/handoff";
  const owner = "implementer";
  const batch = randomUUID();
  const signal = new AbortController().signal;
  const draft = { id: "T1", title: "源码交接", instructions: "复核接口", paths: [source], dependsOn: [], criteria: ["AC-1"], validation };
  const flow = await readyQualityFlow();
  const { policy, flowDigest, batchDigest } = await reviewQuality(qualityPacket(flow, base, batch, [draft]),
    { id: batch, base, items: [draft] }, passingQualityReview, signal);
  const approval = { flowId: flow.id, planId: `${flow.id}/development-plan`, version: 2, quality: { policy, flowDigest, batchDigest } };
  const makeIssue = (number: number, pulls: IssueDetail["pulls"] = []): IssueDetail => ({ number, title: `工单 ${number}`, body: "验证交接",
    url: `https://github.com/${repo}/issues/${number}`, state: "OPEN", assignees: [owner], pulls });
  const merged = { number: 101, url: `https://github.com/${repo}/pull/101`, state: "MERGED", baseName: "main", head, mergeCommit } as const;
  const upstreamIssue = makeIssue(1, [merged]);
  const downstreamIssue = makeIssue(2);
  const legacyIssue = makeIssue(3);
  const makeClaim = (issue: IssueDetail, phase: Claim["phase"]): Claim => ({ ...issue, phase, syncedAt: Date.now(), requestId: batch,
    claimedBy: owner, account: owner, approval: { ...approval, issueRevision: issueRevision(issue) } });
  const upstream: Claim = { ...makeClaim(upstreamIssue, "submitted"), pull: merged, target: { branch: "upstream", head, base: "main" },
    delivery: { instructions: draft.instructions, files: [source, unchangedSource], dependsOn: [], baseRevision: base } };
  const spec = { instructions: "验证已合并的接口", files: [consumer], sourcePaths: [source], sourceFrom: [{ issue: 1, path: source }],
    dependsOn: [1], baseRevision: base };
  const downstream: Claim = { ...makeClaim(downstreamIssue, "checkingSources"), delivery: spec };
  const patchHead = "c".repeat(40);
  const tracker: DeliveryTracker = {
    repo, candidates: async () => [], account: async () => owner,
    read: async number => structuredClone(number === 1 ? upstreamIssue : number === 3 ? legacyIssue : downstreamIssue),
    assign: async () => assert.fail("交接无需重新指派"),
    delivery: {
      checkout: async () => assert.fail("夹具已准备 Git 工作区"),
      find: async (_branch, _head, knownPull) => knownPull === merged.number ? merged : undefined,
      publish: async () => ({ number: 102, url: `https://github.com/${repo}/pull/102`, state: "OPEN", baseName: "main", head: patchHead }),
    },
  };
  const area = `github-issues:${repo}`;

  await t.test("AC-1：复核后才保存放行回执，重复调用与授权失效不写入回执", async subtest => {
    const audit = openActivityStore(database);
    const checkpoint = audit.checkpoint<Claim>(area);
    try {
      assert.ok(checkpoint.save("1", upstream));
      type DeliveryOptions = NonNullable<Parameters<typeof createIssueDevelopment>[0]["delivery"]>;
      type FailedAttempt = NonNullable<ReturnType<NonNullable<DeliveryOptions["failedWorkerAttempt"]>>>;
      async function run(initial: Claim, { revoke = false, upstreamRevision, changeDuringReview, checkpointName = area, recovery,
        preparedUpstreamIssue }: {
        revoke?: boolean; upstreamRevision?: string; checkpointName?: string;
        changeDuringReview?: "remote" | "both";
        recovery?: { attemptId: string; offerId: string; invalidateBeforeReady: boolean };
        preparedUpstreamIssue?: IssueDetail;
      } = {}) {
        const store = audit.checkpoint<Claim>(checkpointName);
        const recoverDeviceTestAttempts = new Set(recovery ? [recovery.attemptId] : []);
        assert.ok(initial.delivery);
        assert.ok(store.save(String(initial.number), initial));
        const claims = new Map([[upstream.number, upstream], [initial.number, initial]]);
        const saved: { action: string | undefined; claim: Claim }[] = [];
        let inScope = true;
        let liveUpstreamIssue = preparedUpstreamIssue ?? upstreamIssue;
        let recheckError: unknown;
        let readyError: unknown;
        let readyStarted = 0;
        let readyFinished = 0;
        const connection: DeliveryTracker = {
          ...tracker,
          read: async number => number === upstream.number ? structuredClone(liveUpstreamIssue) : tracker.read(number),
        };
        function reviseApproval(revision: string) {
          assert.ok(upstream.approval);
          claims.set(upstream.number, { ...upstream, approval: { ...upstream.approval, issueRevision: revision } });
        }
        if (preparedUpstreamIssue) reviseApproval(issueRevision(preparedUpstreamIssue));
        function save(claim: Claim, action?: string) {
          assert.ok(store.save(String(claim.number), claim));
          claims.set(claim.number, claim);
          saved.push({ action, claim: structuredClone(claim) });
        }
        const develop = createIssueDevelopment({ claims, abortSignal: signal, connectionFor: () => connection, permits: () => true,
          stillAssignee: (claim, issue) => issue.assignees.includes(claim.account), recordDeferredCleanup() {},
          save, saveStoppedAndRetry: (_owner, stopped, action) => save(stopped, action),
          delivery: { specs: new Map(), pollMs: 60_000, reviewScopeCurrent: () => inScope,
            ...(recovery ? {
              sourceRefresh: { issue: initial.number, revision: mergeCommit, attemptId: recovery.attemptId } as NonNullable<DeliveryOptions["sourceRefresh"]>,
              hasWorkerAttempt: () => true,
              failedWorkerAttempt: () => ({ id: recovery.attemptId } as FailedAttempt),
              recoverDeviceTestAttempts,
            } : {}),
            async reviewSourceHandoff(_claim, proof) {
              if (changeDuringReview) {
                liveUpstreamIssue = { ...upstreamIssue, body: "复核期间更新上游工单描述" };
                const revision = issueRevision(liveUpstreamIssue);
                assert.notEqual(revision, upstream.approval?.issueRevision);
                if (changeDuringReview === "both") reviseApproval(revision);
              }
              return { ticket: draft.id, revision: proof.execution, paths: proof.blobs.map(blob => blob.path),
                sourceDigest: "a".repeat(64), status: "pass", summary: "已核对合并接口", evidence: [{ ref: `repo:${source}`, quote: "ready = true" }] };
            },
            async prepare({ branch, spec, sourceHandoff, requireDevice, revalidateWorker, workerOffered }) {
              assert.ok(sourceHandoff);
              if (sourceHandoff.reuseApprovedRevision) {
                assert.ok(recovery && requireDevice && revalidateWorker && workerOffered);
                assert.equal(sourceHandoff.refreshRevision, mergeCommit);
                const producers = await sourceHandoff.current("main", signal);
                const proof = await proveRefreshedSources(async args => git(...args), base, mergeCommit,
                  [...spec.files, ...(spec.sourcePaths ?? [])], undefined, [mergeCommit], producers);
                assert.deepEqual(proof, initial.sourceHandoff?.proof);
                await revalidateWorker(signal);
                if (recovery.invalidateBeforeReady) recoverDeviceTestAttempts.delete(recovery.attemptId);
              } else {
                const proof = await checkoutReviewedIssueBase(async args => git(...args), spec, [mergeCommit],
                  () => sourceHandoff.current("main", signal));
                if (proof) {
                  const sources = Object.fromEntries(proof.blobs.map(({ path }) => [path, git("show", `${proof.execution}:${path}`)]));
                  await sourceHandoff.review(proof, sources, signal);
                  try {
                    assert.deepEqual(await sourceHandoff.current("main", signal), proof.producers);
                  } catch (error) {
                    recheckError = error;
                    throw error;
                  }
                }
              }
              if (upstreamRevision !== undefined) reviseApproval(upstreamRevision);
              inScope = !revoke;
              readyStarted = Date.now();
              try { sourceHandoff.ready(); }
              catch (error) { readyError = error; throw error; }
              readyFinished = Date.now();
              assert.throws(() => sourceHandoff.ready(), IssueDeliverySourcesChanged);
              if (recovery) {
                assert.ok(workerOffered);
                workerOffered(recovery.offerId);
              }
              return { workspace: directory, branch, base: "main", head: patchHead, executionRevision: mergeCommit };
            },
          },
        });
        await develop(initial, initial.delivery, [mergeCommit]);
        return { saved, recheckError, readyError, readyStarted, readyFinished, final: claims.get(initial.number) };
      }

      const released = await run(downstream);
      const [reviewed, transition] = released.saved;
      assert.equal(reviewed?.action, "dependency-source-pass");
      assert.equal(reviewed.claim.phase, "checkingSources");
      assert.equal(reviewed.claim.sourceHandoff?.finding.revision, mergeCommit);
      assert.equal(Object.hasOwn(reviewed.claim, "handoffRelease"), false);
      assert.equal(transition?.action, "woken");
      assert.equal(transition.claim.phase, "developing");
      const receipt = transition.claim.handoffRelease;
      assert.ok(receipt?.id);
      assert.ok(receipt.releasedAt >= released.readyStarted && receipt.releasedAt <= released.readyFinished);
      assert.deepEqual(receipt, { id: receipt.id, releasedAt: receipt.releasedAt, planVersion: 2,
        upstream: [{ issue: 1, pull: merged.number, mergeCommit }], executionRevision: mergeCommit });
      assert.deepEqual(released.saved.map(entry => entry.action), ["dependency-source-pass", "woken", "local-check-complete", "checked", "published"]);
      for (const entry of released.saved.slice(1)) assert.deepEqual(entry.claim.handoffRelease, receipt);
      assert.equal(released.final?.phase, "submitted");
      assert.deepEqual(checkpoint.load().find(claim => claim.number === downstream.number)?.handoffRelease, receipt);

      await subtest.test("恢复待发布提交时只沿用仍匹配原上游版本的复核", async () => {
        const checked = released.saved.find(entry => entry.action === "local-check-complete")?.claim;
        assert.ok(checked?.prepared && checked.sourceHandoff);

        const preparedCheckpoint = audit.checkpoint<Claim>("prepared-handoff");
        assert.ok(preparedCheckpoint.save(String(checked.number), checked));
        const [resumed] = preparedCheckpoint.load();
        assert.ok(resumed?.prepared && resumed.sourceHandoff);
        const unchanged = await run(resumed, { checkpointName: "prepared-handoff-unchanged" });
        assert.deepEqual(unchanged.saved.map(entry => entry.action), ["checked", "published"]);
        assert.equal(unchanged.final?.phase, "submitted");

        const changedIssue = { ...upstreamIssue, body: "本地检查完成后更新上游工单" };
        assert.notEqual(issueRevision(changedIssue), issueRevision(upstreamIssue));
        const changed = await run(resumed, { checkpointName: "prepared-handoff-changed", preparedUpstreamIssue: changedIssue });
        const { upstreamIssueRevisions: _binding, ...legacyHandoff } = checked.sourceHandoff;
        const legacy = await run({ ...checked, sourceHandoff: legacyHandoff }, { checkpointName: "prepared-handoff-legacy" });
        for (const stopped of [changed, legacy]) {
          assert.deepEqual(stopped.saved.map(entry => entry.action), ["quality-source-changed"]);
          assert.equal(stopped.final?.phase, "uncertain");
          assert.equal(stopped.final?.target, undefined);
          assert.deepEqual(stopped.final?.prepared, checked.prepared);
          assert.deepEqual(stopped.final?.handoffRelease, receipt);
        }
      });

      const blocked = await run(reviewed.claim, { revoke: true, checkpointName: "revoked-handoff" });
      assert.ok(blocked.readyError instanceof IssueDeliverySourcesChanged);
      assert.deepEqual(blocked.saved.map(entry => entry.action), ["dependency-source-pass", "quality-source-changed"]);
      assert.equal(blocked.final?.phase, "uncertain");
      assert.ok(blocked.saved.every(entry => !Object.hasOwn(entry.claim, "handoffRelease")));
      assert.equal(Object.hasOwn(audit.checkpoint<Claim>("revoked-handoff").load()[0] ?? {}, "handoffRelease"), false);

      await subtest.test("AC-1：上游批准版本在再次读取后、放行前变化时拒绝放行且不写入回执", async () => {
        const upstreamRevision = issueRevision({ ...upstreamIssue, body: "更新上游工单描述" });
        assert.notEqual(upstreamRevision, upstream.approval?.issueRevision);
        const checkpointName = "revised-upstream-handoff";
        const revised = await run(downstream, { upstreamRevision, checkpointName });
        assert.ok(revised.readyError instanceof IssueDeliverySourcesChanged);
        assert.deepEqual(revised.saved.map(entry => entry.action), ["dependency-source-pass", "quality-source-changed"]);
        assert.equal(revised.final?.phase, "uncertain");
        assert.ok(revised.saved.every(entry => !Object.hasOwn(entry.claim, "handoffRelease")));
        const [stored] = audit.checkpoint<Claim>(checkpointName).load();
        assert.ok(stored);
        assert.equal(stored.phase, "uncertain");
        assert.equal(Object.hasOwn(stored, "handoffRelease"), false);
      });

      async function assertRecheckRejected(changeDuringReview: "remote" | "both") {
        const checkpointName = `changed-upstream-handoff-${changeDuringReview}`;
        const result = await run(downstream, { changeDuringReview, checkpointName });
        assert.ok(result.recheckError instanceof IssueDeliverySourcesChanged);
        assert.equal(result.readyStarted, 0);
        assert.deepEqual(result.saved.map(entry => entry.action), ["dependency-source-pass", "quality-source-changed"]);
        assert.equal(result.final?.phase, "uncertain");
        assert.ok(result.saved.every(({ claim }) => !Object.hasOwn(claim, "handoffRelease")));
        const [stored] = audit.checkpoint<Claim>(checkpointName).load();
        assert.ok(stored);
        assert.equal(stored.phase, "uncertain");
        assert.equal(Object.hasOwn(stored, "handoffRelease"), false);
      }

      await subtest.test("AC-1：复核期间仅远端 Issue 正文变化，重新读取拒绝放行且不写入回执", async () => {
        await assertRecheckRejected("remote");
      });

      await subtest.test("AC-1：复核期间本地批准版本与远端 Issue 同步更新，重新读取拒绝放行且不写入回执", async () => {
        await assertRecheckRejected("both");
      });

      const unchanged = await run({ ...downstream, delivery: {
        ...spec, sourcePaths: [unchangedSource], sourceFrom: [{ issue: 1, path: unchangedSource }],
      } }, { checkpointName: "unchanged-handoff" });
      assert.equal(unchanged.saved[0]?.action, "woken");
      assert.equal(unchanged.final?.phase, "submitted");
      assert.equal(unchanged.final.handoffReleaseNotRequired, true);
      assert.ok(unchanged.saved.every(entry => !Object.hasOwn(entry.claim, "handoffRelease")));

      const handoff = transition.claim.sourceHandoff;
      const approved = transition.claim.approval;
      assert.ok(handoff && approved);
      const originalAttempt = randomUUID();
      const attemptId = randomUUID();
      const amendmentId = randomUUID();
      const recoveryClaim: Claim = {
        ...transition.claim,
        phase: "checkingSources",
        sourceHandoff: { ...handoff, proof: { ...handoff.proof, refreshed: true } },
        sourceRefresh: { revision: mergeCommit, state: "reviewing", woken: true, amendmentId },
        pendingWorkerAttempt: attemptId,
        recoveryDispatchAttempt: attemptId,
        retriedWorkerAttempt: originalAttempt,
        recoveredWorkerAttempts: [originalAttempt],
        retryCount: 1,
        failure: { stage: "tests", reason: "check-failed" },
        prePrAmendments: [{
          id: amendmentId, flowId: approved.flowId, actor: owner, requestId: batch, issue: downstream.number,
          version: approved.version, issueRevision: approved.issueRevision, attemptId: originalAttempt,
          blockedRevision: mergeCommit, revision: mergeCommit, testFiles: [consumer], validation,
          approvedAt: receipt.releasedAt - 1,
        }],
      };

      await subtest.test("AC-1：恢复尝试仍有效时跳过交接复核并沿用原放行回执", async () => {
        const checkpointName = "reused-handoff";
        const offerId = randomUUID();
        const result = await run(recoveryClaim, { checkpointName, recovery: { attemptId, offerId, invalidateBeforeReady: false } });
        assert.ifError(result.readyError);
        assert.deepEqual(result.saved.map(entry => entry.action), [
          "source-refresh-reviewed", "worker-redispatched", "local-check-complete", "checked", "published",
        ]);
        const [ready, offered] = result.saved;
        assert.equal(ready?.claim.phase, "developing");
        assert.equal(ready?.claim.sourceRefresh?.state, "passed");
        assert.equal(offered?.claim.recoveryDispatchAttempt, offerId);
        assert.equal(offered?.claim.pendingWorkerAttempt, undefined);
        for (const { claim } of result.saved) {
          assert.deepEqual(claim.handoffRelease, receipt);
          assert.deepEqual(claim.sourceHandoff, recoveryClaim.sourceHandoff);
        }
        const [stored] = audit.checkpoint<Claim>(checkpointName).load();
        assert.equal(stored?.phase, "submitted");
        assert.deepEqual(stored?.handoffRelease, receipt);
      });

      await subtest.test("AC-1：恢复尝试在放行前失效时停止派发并保留原放行回执", async () => {
        const checkpointName = "invalidated-recovery-handoff";
        const result = await run(recoveryClaim, { checkpointName,
          recovery: { attemptId, offerId: randomUUID(), invalidateBeforeReady: true } });
        assert.ok(result.readyError instanceof IssueDeliverySourcesChanged);
        assert.deepEqual(result.saved.map(entry => entry.action), ["quality-source-changed"]);
        assert.equal(result.final?.phase, "uncertain");
        assert.equal(result.final?.pendingWorkerAttempt, attemptId);
        assert.equal(result.final?.recoveryDispatchAttempt, attemptId);
        assert.equal(result.final?.target, undefined);
        assert.deepEqual(result.final?.handoffRelease, receipt);
        const [stored] = audit.checkpoint<Claim>(checkpointName).load();
        assert.equal(stored?.phase, "uncertain");
        assert.deepEqual(stored?.handoffRelease, receipt);
        assert.deepEqual(stored?.sourceHandoff, recoveryClaim.sourceHandoff);
      });

      assert.ok(checkpoint.save("3", { ...makeClaim(legacyIssue, "uncertain"), delivery: spec, sourceHandoff: reviewed.claim.sourceHandoff }));
    } finally { audit.close(); }
  });

  await t.test("AC-2：认领成员通过 GET 重读并重开恢复，其他成员与旧认领省略回执", async subtest => {
    const ownerKey = randomUUID();
    const reviewerKey = randomUUID();
    const basic = (login: string, key: string) => `Basic ${Buffer.from(`${login}:${key}`).toString("base64")}`;
    const ownerHeader = basic(owner, ownerKey);
    const otherHeader = basic("reviewer", reviewerKey);
    const memberFor = createMembers({ implementer: ownerKey, reviewer: reviewerKey });
    async function open() {
      const audit = openActivityStore(database);
      const checkpoint = audit.checkpoint<Claim>(area);
      const github = createIssueDispatch(tracker, checkpoint, async () => assert.fail("读取列表无需执行"), audit.record, 1);
      const server = createServer();
      const address = "127.0.0.1";
      const demo = createDecisionDemo();
      const flows = createConversationFlows(async () => undefined, 1);
      const planRevision = createPlanRevision({ flows, dispatch: undefined, acceptance: undefined,
        issuePlanning: undefined, replanEnabled: false, record: audit.record });
      const inputLimits = { promptMaxLength: 2_000, answerMaxLength: 2_000 };
      const options = {
        address, getAddress: () => server.address(), github, audit, memberFor, demo, flows, planRevision,
        inbox: demo, inputLimits, codexLimit: 1,
        workspace: undefined, codex: undefined, dispatch: undefined, acceptance: undefined,
        issuePlanning: undefined, issueAmendments: undefined, remoteLink: undefined,
        snapshot: () => ({ ...demo.snapshot(), inputLimits, flows: [], dispatches: [], phases: [],
          githubEnabled: true, acceptanceNoteMaxLength: 2_000, planMaxLength: 2_000 }),
        dispatchStatus: () => undefined, replanFeedback: () => undefined,
      } satisfies Parameters<typeof createWorkbenchRequestHandler>[0];
      server.on("request", createWorkbenchRequestHandler(options));
      server.listen(0, address);
      await once(server, "listening");
      const endpoint = server.address();
      assert.ok(endpoint && typeof endpoint !== "string");
      return {
        persisted: () => checkpoint.load().find(claim => claim.number === downstream.number)?.handoffRelease,
        async read(header: string, number = downstream.number) {
          const response = await fetch(`http://${address}:${endpoint.port}/api/github/issues`, { headers: { Authorization: header } });
          assert.equal(response.status, 200);
          const { items } = await response.json() as { items: { number: number; handoffRelease?: Claim["handoffRelease"] }[] };
          const issue = items.find(item => item.number === number);
          assert.ok(issue);
          return issue;
        },
        async close() {
          const closed = once(server, "close");
          server.close();
          server.closeAllConnections();
          try { await Promise.all([closed, github.close()]); }
          finally { audit.close(); }
        },
      };
    }

    const initial = await open();
    const expected = initial.persisted();
    const observed = await (async () => {
      try { return [(await initial.read(ownerHeader)).handoffRelease, (await initial.read(ownerHeader)).handoffRelease]; }
      finally { await initial.close(); }
    })();
    assert.ok(expected);
    assert.deepEqual(observed, [expected, expected]);
    const reopened = await open();
    try {
      const restored = (await reopened.read(ownerHeader)).handoffRelease;
      assert.deepEqual(reopened.persisted(), expected);
      assert.deepEqual(restored, expected);
      const otherHasRelease = Object.hasOwn(await reopened.read(otherHeader), "handoffRelease");
      const legacyHasRelease = Object.hasOwn(await reopened.read(ownerHeader, legacyIssue.number), "handoffRelease");
      assert.equal(otherHasRelease, false);
      assert.equal(legacyHasRelease, false);
      subtest.diagnostic(JSON.stringify({ observed, restored, otherHasRelease, legacyHasRelease }));
    } finally { await reopened.close(); }
  });
});
