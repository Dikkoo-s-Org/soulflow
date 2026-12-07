import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { IssuePull } from "../src/connections/issue-tracker.mts";
import { checkoutReviewedIssueBase, } from "../src/execution/issue-delivery.mts";
import { codeReviewOptions, createLocalDispatch, type Run } from "../src/execution/local-dispatch.mts";
import { contentDigest, } from "../src/execution/code-worker-protocol.mts";
import { currentDevelopmentPlan } from "../src/planning/conversation-flow.mts";
import { id, base, revision, memory, queueRepo, queueOwner, workerTimeout, fileFor, fileText, type QueuePrepare, queueDevice, nextOffer, acceptOffer, finishOffer, queueFixture } from "./fixtures/worker-receipt-recovery.mts";

test("AC-4 就绪设备仍须等待上游 PR 合并且源码来自默认分支历史", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-queue-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Queue Fixture", "-c", "user.email=queue@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (message: string) => {
    git("commit", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-b", "main");
    const parentPath = fileFor(1);
    const changedText = fileText.replace("false", "true");
    await mkdir(join(workspace, "src"));
    await writeFile(join(workspace, parentPath), fileText);
    git("add", parentPath);
    const original = commit("approved base");
    git("switch", "--detach", original);
    await writeFile(join(workspace, parentPath), changedText);
    git("add", parentPath);
    const outside = commit("outside default branch");
    git("switch", "main");
    const merged = commit("inside default branch");
    for (const scenario of ["open-pull", "local-patch-approved", "outside-history", "merged"] as const) {
      await t.test(scenario === "local-patch-approved" ? "AC-4 上游本地补丁通过审批，下游仍无派单" : scenario, async () => {
        git("switch", "--detach", merged);
        const fixture = await queueFixture([2], original);
        const parent = fixture.claim(1), child = fixture.claims.get("2");
        assert.ok(child?.delivery);
        fixture.claims.set("2", { ...child, delivery: { ...child.delivery, dependsOn: [1] } });
        const mergeCommit = scenario === "outside-history" ? outside : merged;
        if (scenario === "local-patch-approved") {
          fixture.claims.set("1", { ...parent, phase: "done", checked: { head: outside, passingTests: ["AC-4 fixture"] } });
        } else {
          const pull: IssuePull = { number: 11, url: `https://github.com/${queueRepo}/pull/11`, head: outside, baseName: "main",
            ...(scenario === "open-pull" ? { state: "OPEN" } : { state: "MERGED", mergeCommit }) };
          fixture.claims.set("1", { ...parent, phase: "submitted", target: { branch: "feat/parent", head: outside }, pull, pulls: [pull] });
          const issue = fixture.issues.get(1);
          assert.ok(issue);
          fixture.issues.set(1, { ...issue, pulls: [pull] });
        }
        const session = fixture.open({ async checkout(request) {
          await checkoutReviewedIssueBase(async args => git(...args), request.spec, request.upstream);
          return git("rev-parse", "HEAD");
        } });
        const device = queueDevice("b");
        const polling = new AbortController();
        const poll = session.workers.poll(device, polling.signal);
        try {
          await session.dispatch.refresh();
          await setImmediate();
          if (scenario === "local-patch-approved") {
            assert.deepEqual(session.prepares, []);
            assert.equal(fixture.claims.get("2")?.phase, "waiting");
            assert.equal(fixture.attempts.size, 0);
            assert.equal(session.workers.hasAvailableDevice(queueRepo, 2, fixture.flow.id), true);
            const plan = currentDevelopmentPlan(fixture.flow);
            assert.ok(plan);
            const patch = git("diff", original, outside, "--", parentPath) + "\n";
            const patchPath = join(workspace, "local-review.patch");
            await writeFile(patchPath, patch);
            const patchSha256 = contentDigest(patch);
            const job = { title: "本机补丁", instructions: "更新测试文件", sources: [], criteria: ["AC-4"] };
            const run: Run = { id: id(10), flowId: fixture.flow.id, plan, status: "paused", kind: "code", revision: original, jobs: [
              { ...job, id: "T1", status: "ready", dependsOn: [], patchPath,
                artifact: { id: id(11), patchSha256, upstream: [], changes: [{ path: parentPath,
                  before: contentDigest(fileText), after: contentDigest(changedText), mode: 0o100644 }] } },
              { ...job, id: "T2", status: "queued", dependsOn: ["T1"] },
            ] };
            const checkpoint = memory(new Map([[run.id, run]]));
            const audit: unknown[] = [];
            const local = createLocalDispatch(workspace, 1, { store: { ...checkpoint, save(key, value, event) {
              if (event?.kind === "dispatch.reviewed") audit.push(event.details);
              return checkpoint.save(key, value);
            } } });
            try {
              assert.equal(await local.review(id(11), { review: codeReviewOptions[0] }, [fixture.flow], queueOwner), 200);
              assert.equal(checkpoint.load()[0]?.jobs[0]?.artifact?.review, "accepted");
              assert.deepEqual(audit, [{ jobId: "T1", artifactId: id(11), patchSha256, plan, revision: original,
                decision: "accepted", actor: queueOwner }]);
              assert.deepEqual(fixture.issues.get(1)?.pulls, []);
              await session.dispatch.refresh();
              await setImmediate();
              assert.equal(session.workers.hasAvailableDevice(queueRepo, 2, fixture.flow.id), true);
            } finally { await local.close(); }
          }
          if (scenario === "merged") {
            const offer = await nextOffer(poll);
            assert.deepEqual(offer.work, fixture.work(2, merged, [merged]));
            assert.equal(await acceptOffer(session.workers, device, offer), 200);
            finishOffer(session.workers, device, offer);
            await setImmediate();
            assert.deepEqual(fixture.accepted, [offer.id]);
            assert.deepEqual(fixture.writes, [2]);
            assert.equal(fixture.attempts.size, 1);
          } else {
            assert.deepEqual(session.prepares, scenario === "outside-history" ? [2] : []);
            assert.equal(fixture.claims.get("2")?.phase, scenario === "outside-history" ? "deliveryFailed" : "waiting");
            assert.equal(fixture.attempts.size, 0);
            assert.deepEqual(fixture.writes, []);
            polling.abort();
            assert.deepEqual(await poll, { status: 200, offer: null });
          }
        } finally { polling.abort(); await session.close(); }
      });
    }
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test("AC-4 本机、旧调用方、普通重试和待发布工单沿用原入口", async t => {
  for (const scenario of ["local", "missing-query", "retry", "prepared"] as const) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([2]);
      const claim = fixture.claims.get("2");
      assert.ok(claim);
      if (scenario === "retry") {
        fixture.claims.set("2", { ...claim, phase: "deliveryFailed", failure: { stage: "tests", reason: "check-failed" } });
      }
      if (scenario === "prepared") {
        fixture.claims.set("2", { ...claim, phase: "readyToPublish", prepared: {
          workspace: "saved-workspace", branch: "feat/saved", head: revision, base: "main", executionRevision: base,
        } });
      }
      const session = fixture.open({ query: scenario !== "missing-query",
        ...(scenario === "prepared" ? { delivery: { prepare: async () => assert.fail("待发布工单复用原产物") } } : {}),
        ...(scenario === "local" ? { delivery: { executionMode: "local" as const, async prepare(request: QueuePrepare) {
          assert.equal(request.requireDevice, undefined);
          return { workspace: "local-workspace", branch: request.branch, head: revision, base: "main", executionRevision: base };
        } } } : {}),
      });
      try {
        await session.dispatch.refresh();
        await setImmediate();
        if (scenario === "missing-query" || scenario === "retry") {
          assert.deepEqual(session.prepares, [2]);
          assert.equal(fixture.claims.get("2")?.phase, scenario === "retry" ? "developing" : "waitingDevice");
          if (scenario === "retry") assert.equal(fixture.claims.get("2")?.retryCount, 1);
          assert.equal(fixture.attempts.size, 0);
          const device = queueDevice("b");
          const offer = await nextOffer(session.workers.poll(device, AbortSignal.timeout(workerTimeout)));
          assert.deepEqual(offer.work, fixture.work(2));
          assert.equal(await acceptOffer(session.workers, device, offer), 200);
          finishOffer(session.workers, device, offer);
          await setImmediate();
          assert.equal(fixture.attempts.size, 1);
        } else {
          assert.equal(fixture.attempts.size, 0);
          if (scenario === "prepared") assert.deepEqual(fixture.claims.get("2")?.target, { branch: "feat/saved", head: revision, base: "main" });
        }
        assert.deepEqual(fixture.writes, [2]);
        assert.deepEqual(fixture.waiting, []);
      } finally { await session.close(); }
    });
  }
});
