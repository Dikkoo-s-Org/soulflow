import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { openActivityStore } from "../../src/audit/store.mts";
import { issueRevision, type DeliveryTracker, type IssueDetail } from "../../src/connections/issue-tracker.mts";
import { IssueDeliveryFailed } from "../../src/delivery/execution-contracts.mts";
import { contentDigest } from "../../src/execution/code-worker/protocol.mts";
import { applyLocalCandidate } from "../../src/execution/candidate/local-recovery.mts";
import { matchesLocalCandidate, readApprovedLocalCandidates } from "../../src/workbench/issue/recovery/local-candidate.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";

test("本机候选在固定 Git 基线上应用，拒绝改动、链接、额外文件及模式变化", async t => {
  for (const scenario of ["valid", "changed", "link", "scope", "mode", "base", "added", "redacted"]) {
    await t.test(scenario, async st => {
      const root = await mkdtemp(join(tmpdir(), "souflow-local-candidate-"));
      st.after(() => rm(root, { recursive: true, force: true }));
      const source = join(root, "source");
      await mkdir(join(source, "src"), { recursive: true });
      const git = async (...args: string[]) => execFileSync("git", ["-C", source, "-c", "core.hooksPath=/dev/null",
        "-c", "core.fileMode=true", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
      const approved = "src/approved.mts";
      const extra = "src/extra.mts";
      await git("init", "-q");
      const original = "export const value = 1;\n";
      const update = scenario === "redacted" ? "export const value = '[已隐藏凭据]';\n" : "export const value = 2;\n";
      await writeFile(join(source, approved), original);
      await writeFile(join(source, extra), original);
      await git("add", "--", approved, extra);
      await git("commit", "-qm", "baseline");
      const revision = (await git("rev-parse", "HEAD")).trim();
      await writeFile(join(source, approved), update);
      if (scenario === "scope") await writeFile(join(source, extra), update);
      if (scenario === "mode") await chmod(join(source, approved), 0o755);
      const added = "src/added.mts";
      if (scenario === "added") {
        await writeFile(join(source, added), update);
        await git("add", "--", added);
      }
      const patch = await git("diff", "--binary", "HEAD", "--");
      await git("restore", "--staged", "--worktree", "--", "src");
      const patchFile = join(root, "candidate.patch");
      await writeFile(patchFile, scenario === "changed" ? patch + "\n" : patch);
      const selection = join(root, "selected.patch");
      if (scenario === "link") await symlink(patchFile, selection);
      const applied = applyLocalCandidate(root, source, revision, { sha256: contentDigest(patch),
        revision: scenario === "base" ? "a".repeat(40) : revision, patchFile: scenario === "link" ? selection : patchFile },
      [approved, added], args => git(...args), new AbortController().signal);
      if (scenario === "valid") {
        assert.deepEqual(await applied, [approved]);
        assert.equal(await readFile(join(source, approved), "utf8"), update);
      } else {
        await assert.rejects(applied, (error: unknown) => error instanceof IssueDeliveryFailed && error.failure.stage === "patch");
      }
    });
  }
});

test("原工单复验在调度前消费，已检查提交可以跨重启发布", async t => {
  const repo = "fixture/recovery";
  const issueNumber = 7;
  const login = "member";
  const baseline = "b".repeat(40);
  const head = "c".repeat(40);
  const issue: IssueDetail = { number: issueNumber, title: "复验", body: "原范围", state: "OPEN", assignees: [login], pulls: [],
    url: new URL(`/${repo}/issues/${issueNumber}`, "https://github.com").href };
  const flowId = randomUUID();
  const approval = { flowId, planId: `${flowId}/development-plan`, version: 2, issueRevision: issueRevision(issue),
    quality: { policy: 1, flowDigest: "d".repeat(64), batchDigest: "e".repeat(64) } };
  const failure = { stage: "tests", reason: "check-failed", isolation: { step: "quality", outcome: "exit", exitCode: 1 } } as const;
  const seed: Claim = { ...issue, approval, requestId: randomUUID(), claimedBy: login, account: login, syncedAt: Date.now(),
    phase: "deliveryFailed", retryCount: 1, sessionId: randomUUID(), failure,
    delivery: { files: ["src/approved.mts"], instructions: "批准的修改", dependsOn: [], baseRevision: baseline } };
  assert.ok(seed.sessionId);
  const digest = "f".repeat(64);

  for (const scenario of ["direct", "resume", "failure", "abort", "changed", "revoked", "device", "mismatch", "storage"] as const) {
    await t.test(scenario, async st => {
      const root = await mkdtemp(join(tmpdir(), "souflow-recovery-state-"));
      st.after(() => rm(root, { recursive: true, force: true }));
      const db = join(root, "audit.sqlite");
      const scope = `github-issues:${repo}`;
      const configured = { repo, issue: issueNumber, requestId: seed.requestId, flowId, planId: approval.planId, version: approval.version,
        issueRevision: approval.issueRevision, sessionId: scenario === "mismatch" ? randomUUID() : seed.sessionId,
        revision: baseline, sha256: digest, patchFile: join(root, "candidate.patch") };
      const config = readApprovedLocalCandidates(JSON.stringify([configured]));
      if (scenario === "direct") {
        const planId = `${flowId}/requirements`;
        const candidate = readApprovedLocalCandidates(JSON.stringify([{ ...configured, planId }])).get(issueNumber);
        assert.ok(candidate);
        assert.equal(matchesLocalCandidate(repo, seed, candidate), false);
        assert.ok(matchesLocalCandidate(repo, { ...seed, approval: { ...approval, planId } }, candidate));
        assert.throws(() => readApprovedLocalCandidates(JSON.stringify([{ ...configured, planId: `${randomUUID()}/requirements` }])));
      }
      assert.throws(() => readApprovedLocalCandidates(JSON.stringify([configured, configured])));
      let captures = 0;
      let publishes = 0;
      let stopReadback = false;
      let authorized = true;
      const tracker: DeliveryTracker = {
        repo, candidates: async () => [], assign: async () => assert.fail("无需重新认领"),
        account: async () => { if (stopReadback) throw Error("GitHub 暂时不可读"); return login; },
        read: async () => scenario === "changed" ? { ...issue, body: "范围已经变化" } : issue,
        delivery: { checkout: async () => assert.fail("使用隔离测试执行器"), find: async () => undefined,
          async publish(candidate) {
            assert.equal(candidate.issue, issueNumber);
            assert.equal(candidate.head, head);
            publishes++;
            return { number: 8, url: new URL(`/${repo}/pull/8`, "https://github.com").href, state: "OPEN", head };
          } },
      };
      const initial = openActivityStore(db);
      assert.ok(initial.checkpoint<Claim>(scope).save(String(issueNumber), seed));
      initial.close();

      async function run(useConfig: boolean) {
        const audit = openActivityStore(db);
        const checkpoint = audit.checkpoint<Claim>(scope);
        const dispatch = createIssueDispatch(tracker, {
          ...checkpoint,
          save: (id, claim, event) => scenario === "storage" && claim.localCandidateRecovery ? false : checkpoint.save(id, claim, event),
        }, async () => assert.fail("无需重开模型"), audit.record, 1, new Map([[login, tracker]]), {
          specs: new Map(), conversation: true, requireQuality: true, executionMode: "local", pollMs: 60_000,
          hasAnyWorkerAttempt: () => scenario === "device", reviewScopeCurrent: () => authorized,
          ...(useConfig ? { localCandidates: config } : {}),
          async prepare(input, _connected, signal) {
            captures++;
            assert.deepEqual(checkpoint.load()[0]?.localCandidateRecovery, { revision: baseline, sha256: digest });
            assert.equal(input.localCandidate?.sha256, digest);
            assert.deepEqual(input.spec, seed.delivery);
            if (scenario === "failure") throw new IssueDeliveryFailed(failure);
            if (scenario === "abort") await new Promise<void>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
            stopReadback = scenario === "resume";
            authorized = scenario !== "revoked";
            return { workspace: root, branch: input.branch, base: "main", head, executionRevision: baseline,
              checked: { head, passingTests: [] } };
          },
        });
        try {
          if (scenario === "storage") await assert.rejects(dispatch.refresh(), /无法保存/);
          else for (let count = 0; count < 3; count++) {
            await dispatch.refresh();
            await setImmediate();
          }
        } finally { await dispatch.close(); }
        const current = checkpoint.load()[0];
        const events = [...audit.readBusinessDetails("github.issue", `${repo}#${issueNumber}`)] as { action: string; localCandidate?: unknown }[];
        audit.close();
        return { current, events: events.filter(event => event.action === "local-candidate-recheck") };
      }

      const first = await run(true);
      if (scenario === "resume") assert.equal(first.current?.phase, "readyToPublish");
      stopReadback = false;
      const second = await run(scenario !== "resume");
      const zeroChecks = ["changed", "device", "mismatch", "storage"].includes(scenario);
      assert.equal(captures, zeroChecks ? 0 : 1);
      assert.equal(publishes, ["direct", "resume"].includes(scenario) ? 1 : 0);
      assert.equal(second.current?.requestId, seed.requestId);
      assert.deepEqual(second.current?.approval, seed.approval);
      assert.equal(second.events.length, ["device", "mismatch", "storage"].includes(scenario) ? 0 : 1);
      if (second.events.length) assert.deepEqual(second.events[0]?.localCandidate, { revision: baseline, sha256: digest });
      if (scenario === "abort") assert.equal(second.current?.phase, "uncertain");
    });
  }
});
