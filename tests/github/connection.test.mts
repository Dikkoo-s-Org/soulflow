import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { createGitHubDelivery } from "../../src/connections/github/delivery.mts";
import { createGitHubIssues, matchesGitHubOrigin, verifyGitHubRepositoryTransfer } from "../../src/connections/github/tracker.mts";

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

test("仓库迁移核对 GitHub ID 后保留本机仓库标识，并按新地址回读", { skip: process.platform === "win32" }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-repo-transfer-"));
  const env = process.env;
  t.after(async () => { process.env = env; await rm(workspace, { recursive: true, force: true }); });
  const previous = "previous/project";
  const current = "current/renamed";
  execFileSync("git", ["init", "-q", workspace]);
  execFileSync("git", ["-C", workspace, "remote", "add", "origin", `https://github.com/${previous}.git`]);
  const gh = join(workspace, "gh");
  await writeFile(gh, `#!/bin/sh
case "$*" in
  *previous:repository*) printf '%s\\n' "$SOUFLOW_TEST_TRANSFER_RESPONSE";;
  *owner=current*name=renamed*number=7*) printf '%s\\n' '{"data":{"repository":{"issue":{"number":7,"title":"验收","body":"正文","state":"OPEN","assignees":{"nodes":[]},"closedByPullRequestsReferences":{"nodes":[]}}}}}';;
  *) exit 1;;
esac
`, { mode: 0o700 });
  process.env = { ...env, PATH: [workspace, env.PATH].join(delimiter) };
  const identity = (previousId: string, currentId: string) => {
    process.env.SOUFLOW_TEST_TRANSFER_RESPONSE = JSON.stringify({ data: {
      previous: { id: previousId }, current: { id: currentId, nameWithOwner: current },
    } });
  };
  identity("one", "two");
  await assert.rejects(verifyGitHubRepositoryTransfer(workspace, previous, current), /同一仓库/);
  identity("", "");
  await assert.rejects(verifyGitHubRepositoryTransfer(workspace, previous, current), /同一仓库/);
  identity("one", "one");
  const remoteRepo = await verifyGitHubRepositoryTransfer(workspace, previous, current);
  const connection = createGitHubIssues(workspace, previous, undefined, { remoteRepo });
  assert.equal(connection.repo, previous);
  assert.equal(connection.remoteRepo, current);
  const issue = await connection.read(7);
  assert.equal(issue.url, `https://github.com/${current}/issues/7`);
  assert.equal(issue.previousUrl, `https://github.com/${previous}/issues/7`);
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
