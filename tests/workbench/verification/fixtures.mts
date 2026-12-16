import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueRevision, type DeliveryTracker, type IssueDetail } from "../../../src/connections/issue-tracker.mts";
import type { DeliveryReviewer, DeliveryReviewScope } from "../../../src/planning/delivery-review.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { verificationCriterionDigest, type VerificationBundle } from "../../../src/workbench/trusted-verification.mts";

export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
export const scope: DeliveryReviewScope = { request: "夹具需求", files: ["src/device.mts"], criteria: [
  { criterion: "AC-1", text: "设备上线", procedure: "启动设备", expected: "显示在线" },
  { criterion: "AC-2", text: "撤销后拒绝", procedure: "撤销再连接", expected: "拒绝连接" },
] };

// 以下仅为可复现的测试夹具，不作为实际双机验收材料。
export async function fixture(t: { after: (fn: () => Promise<void>) => void }, number = 7) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "souflow-verification-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  await mkdir(join(root, "src")); await mkdir(join(root, "docs"));
  await writeFile(join(root, "AGENTS.md"), "夹具规则"); await writeFile(join(root, "docs/engineering-quality.md"), "夹具检查");
  await writeFile(join(root, "src/device.mts"), `guarded ${number}`);
  git("init", "-q"); git("add", "."); git("commit", "-qm", "fixture business");
  const head = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "fixture integration");
  const integration = git("rev-parse", "HEAD");
  const pull = { number: number + 1, head, state: "OPEN", url: `https://github.com/a/b/pull/${number + 1}`, baseName: "main" };
  const issue: IssueDetail = { number, title: `夹具工单 ${number}`, body: "夹具验收", assignees: ["member"], state: "OPEN", pulls: [pull],
    url: `https://github.com/a/b/issues/${number}` };
  const plan = { id: "plan", version: 1, quality: { policy: 1, flowDigest: sha("flow"), batchDigest: sha("batch") } };
  const claim: Claim = { ...issue, pull, phase: "submitted", syncedAt: 0, requestId: "approved", account: "member", claimedBy: "member",
    target: { branch: `feat/${number}-fixture`, head, base: "main" }, observedIssueRevision: issueRevision(issue), observedReviewLink: true,
    approval: { flowId: "flow", planId: plan.id, version: plan.version, quality: plan.quality, issueRevision: issueRevision(issue) },
    delivery: { baseRevision: head, files: [...scope.files], dependsOn: [], instructions: "原范围" } };
  const tracker: DeliveryTracker = { repo: "a/b", account: async () => "member", read: async () => issue, candidates: async () => [],
    assign: async () => assert.fail(), delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(),
      find: async () => pull, reviewChanges: async () => ({ mergeBase: head, files: [{ path: "src/device.mts", diff: "+guarded" }] }) } };
  await mkdir(join(root, "evidence"));
  await writeFile(join(root, "evidence/fixture.png"), "BINARY_IMAGE_FIXTURE_NEVER_SENT");
  await writeFile(join(root, "evidence/observations.txt"), "RAW_FILE_FIXTURE_NEVER_SENT");
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  const bundle: VerificationBundle = { version: 1, repo: "a/b", issue: number, issueRevision: issueRevision(issue), pull: pull.number, head, plan, integration,
    observedAt: "2026-11-28T09:00:00.000Z", expiresAt: "2026-11-29T09:00:00.000Z", verifiedBy: "测试夹具维护者", environment: "模拟双设备", publicSafe: true,
    files: [{ path: "evidence/fixture.png", sha256: sha("BINARY_IMAGE_FIXTURE_NEVER_SENT") },
      { path: "evidence/observations.txt", sha256: sha("RAW_FILE_FIXTURE_NEVER_SENT") }],
    results: scope.criteria.map(criterion => ({ criterion: criterion.criterion, criterionDigest: verificationCriterionDigest(criterion), outcome: "pass",
      facts: `夹具观测 ${number}：${criterion.expected}`, files: ["evidence/fixture.png", "evidence/observations.txt"] })) };
  const write = async (value: VerificationBundle = bundle) => {
    const bytes = JSON.stringify(value);
    const config = { path: join(root, "manifest.json"), sha256: sha(bytes) };
    await writeFile(config.path, bytes);
    return config;
  };
  return { root, git, head, integration, claim, tracker, bundle, now, write };
}

export function replayBundle(bundle: Extract<VerificationBundle, { version: 1 }>): Extract<VerificationBundle, { version: 2 }> {
  const { environment, ...base } = bundle;
  return { ...base, version: 2, results: bundle.results.map(result => ({
    ...result, testedCommit: bundle.head, runType: "isolated-replay", commands: ["node --test fixture.test.mts"],
    environment, coverage: "complete", scope: "公开夹具覆盖本项操作和预期", limitations: "仅使用隔离夹具数据",
  })) };
}

export const mockReview: DeliveryReviewer = async (axis, packet) => axis === "implementation"
  ? JSON.stringify({ status: "pass", summary: "夹具实现核对", evidence: [{ ref: "change:src/device.mts", quote: "guarded" }] })
  : JSON.stringify({ criteria: packet.criteria.map(criterion => {
    const proof = packet.evidence.find(e => e.kind === "verification" && e.criteria.includes(criterion.criterion));
    return { criterion: criterion.criterion, status: proof?.kind === "verification" && proof.outcome === "pass" ? "pass" : "block",
      summary: "夹具逐项核对", evidence: [{ ref: `criterion:${criterion.criterion}`, quote: criterion.text },
        ...(proof ? [{ ref: proof.id, quote: "夹具观测" }] : [])] };
  }) });
