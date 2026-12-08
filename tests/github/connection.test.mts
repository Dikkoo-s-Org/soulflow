import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGitHubDelivery } from "../../src/connections/github/delivery.mts";
import { createGitHubIssues, matchesGitHubOrigin } from "../../src/connections/github/tracker.mts";

test("GitHub 写操作只允许同一 origin 和连接自身的负责人", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-origin-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args]);
  try {
    git("init", "-q");
    git("remote", "add", "origin", "git@github.com:Example/Project.git");
    assert.equal(await matchesGitHubOrigin(workspace, "example/project"), true);
    const connection = createGitHubIssues(workspace, "example/project", "member");
    await assert.rejects(connection.assign(1, "someone-else"), /账号不符/);
    for (const other of ["https://github.com/example/other.git", "https://example.invalid/example/project.git"]) {
      git("remote", "set-url", "origin", other);
      await assert.rejects(connection.assign(1, "member"), /origin/);
    }
    assert.throws(() => createGitHubIssues(workspace, "example/..", "member"), /仓库/);
    assert.throws(() => createGitHubIssues(workspace, "example/project", ""), /登录名/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("GitHub 通过只读查询回读当前 PR 的合并事实", async () => {
  const repo = "example/project";
  const branch = "feat/12-0123456789ab";
  const head = "a".repeat(40);
  const updatedHead = "b".repeat(40);
  const mergeCommit = "c".repeat(40);
  const pull = {
    number: 12, state: "OPEN", headRefOid: head, baseRefName: "release/next", isDraft: false,
    mergeCommit: null, headRepository: { nameWithOwner: repo },
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: "SUCCESS" } } }] },
  };
  const expected = {
    number: 12, state: "OPEN", url: `https://github.com/${repo}/pull/12`,
    head, baseName: "release/next", draft: false, ci: "SUCCESS",
  };
  const facts = { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: "APPROVED" };
  const requests: string[][] = [];
  const read = (overrides: Record<string, unknown> = {}, knownPull?: number) => {
    const connection = createGitHubDelivery(repo, async args => {
      requests.push(args);
      return JSON.stringify({ data: { repository: { pullRequests: { nodes: [{ ...pull, ...overrides }] } } } });
    }, async () => assert.fail("回读 PR 不应请求 Git 凭据"));
    return connection.find(branch, head, knownPull);
  };

  assert.deepEqual(await read(facts), { ...expected, ...facts });
  const conflicting = { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", reviewDecision: "CHANGES_REQUESTED" };
  assert.deepEqual(await read(conflicting), { ...expected, ...conflicting });
  assert.deepEqual(await read(), expected);
  assert.deepEqual(await read({ mergeable: null, mergeStateStatus: null, reviewDecision: null }), expected);
  assert.deepEqual(await read({ mergeable: "READY", mergeStateStatus: "READY", reviewDecision: "READY" }), expected);
  assert.deepEqual(await read({ mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", reviewDecision: "READY" }), {
    ...expected, mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN",
  });
  const { baseName: _baseName, ...withoutBase } = expected;
  assert.deepEqual(await read({ ...facts, baseRefName: undefined }), withoutBase);
  assert.deepEqual(await read({ ...facts, headRefOid: "invalid" }, pull.number), {
    ...expected, head: "invalid", ci: "NONE",
  });

  assert.deepEqual(await read({ headRefOid: updatedHead, baseRefName: "release/current", isDraft: true,
    mergeable: "UNKNOWN", mergeStateStatus: "DRAFT", reviewDecision: "REVIEW_REQUIRED" }, pull.number), {
    ...expected, head: updatedHead, baseName: "release/current", draft: true, ci: "NONE",
    mergeable: "UNKNOWN", mergeStateStatus: "DRAFT", reviewDecision: "REVIEW_REQUIRED",
  });
  assert.deepEqual(await read({ state: "MERGED", mergeCommit: { oid: mergeCommit } }), {
    ...expected, state: "MERGED", mergeCommit,
  });

  assert.equal(requests.length, 10);
  for (const args of requests) {
    const queryArg = args[2] ?? "";
    assert.deepEqual(args, ["graphql", "-f", queryArg, "-f", "owner=example", "-f", "name=project", "-f", `branch=${branch}`]);
    assert.match(queryArg, /^query=query\(/);
    assert.match(queryArg, /\bnodes\{headRepository\{nameWithOwner\} [^{}]*\bheadRefOid baseRefName mergeable mergeStateStatus reviewDecision\b/);
  }
});
