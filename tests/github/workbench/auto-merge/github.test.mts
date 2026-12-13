import assert from "node:assert/strict";
import { test } from "node:test";
import { createGitHubDelivery } from "../../../../src/connections/github/delivery.mts";
import { readAutoMergePolicy } from "../../../../src/workbench/issue/auto-merge.mts";
import { repo, head, baseHead, merge, policy } from "./fixtures.mts";

test("AC1 AC2 GitHub 读取受保护分支及指定应用的必需检查，用审核 SHA 创建 merge commit", async () => {
  const calls: string[][] = [];
  const ruleCalls: string[][] = [];
  const data = { protected: true, app: 44, head, baseRevision: baseHead, conclusion: "success", missingRules: false,
    base: "main", strict: true, linear: false, rules: [[]] as object[][], failure: undefined as Error | undefined };
  const adapter = createGitHubDelivery(repo, async args => {
    calls.push(args);
    const [endpoint] = args;
    if (endpoint === "--method") {
      if (data.failure) throw data.failure;
      return JSON.stringify({ merged: true, sha: merge });
    }
    if (endpoint?.endsWith("/branches/main")) return JSON.stringify({ name: "main", protected: data.protected, commit: { sha: baseHead } });
    if (endpoint?.includes(`/commits/${head}/statuses`)) return "[[]]";
    if (endpoint?.includes(`/commits/${head}/check-runs`)) return JSON.stringify([{ check_runs: [{ name: "build",
      head_sha: data.head, app: { id: data.app }, status: "completed", conclusion: data.conclusion }] }]);
    if (endpoint?.endsWith("/pulls/19")) return JSON.stringify({ number: 19, state: "open", draft: false, merged: false,
      mergeable: true, mergeable_state: "clean", head: { sha: head, repo: { full_name: repo } },
      base: { ref: data.base, sha: data.baseRevision, repo: { full_name: repo } } });
    throw Error("unexpected GitHub API call");
  }, async () => ({}), { async rulesApi(args) {
    ruleCalls.push(args);
    const [endpoint] = args;
    if (endpoint?.endsWith("/protection")) return JSON.stringify({ url: "https://api.github.com/protection",
      allow_force_pushes: { enabled: false }, required_linear_history: { enabled: data.linear },
      required_status_checks: { strict: data.strict, contexts: ["build"], checks: [{ context: "build", app_id: 44 }] } });
    assert.match(endpoint ?? "", /\/rules\/branches\//);
    if (data.missingRules) throw Error("rules unavailable");
    return JSON.stringify(data.rules);
  } });
  const signal = new AbortController().signal;
  const target = { number: 19, base: "main", head };
  assert.ok(adapter.mergeChecks);
  assert.ok(adapter.merge);
  assert.deepEqual(await adapter.mergeChecks(target, signal), { baseRevision: baseHead });
  assert.deepEqual(ruleCalls, [
    [`repos/${repo}/branches/main/protection`],
    [`repos/${repo}/rules/branches/main?per_page=100`, "--paginate", "--slurp"],
  ]);
  data.strict = false;
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.strict = true;
  data.app = 45;
  assert.equal(await adapter.mergeChecks(target, signal), "pending");
  data.app = 44;
  data.conclusion = "failure";
  assert.equal(await adapter.mergeChecks(target, signal), "failed");
  data.conclusion = "success";
  data.baseRevision = merge;
  assert.equal(await adapter.mergeChecks(target, signal), "changed");
  data.baseRevision = baseHead;
  data.linear = true;
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.linear = false;
  data.rules = [[{ type: "required_linear_history" }]];
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.rules = [[{ type: "pull_request", parameters: { allowed_merge_methods: ["squash"] } }]];
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.rules = [[], [{ type: "merge_queue" }]];
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.missingRules = true;
  assert.equal(await adapter.mergeChecks(target, signal), "unknown");
  data.protected = false;
  assert.equal(await adapter.mergeChecks(target, signal), "unprotected");
  data.base = "release";
  const approved = { ...target, baseRevision: baseHead };
  await assert.rejects(adapter.merge(approved, signal, () => assert.fail("目标变化后不能提交")), /目标已变化/);
  assert.equal(calls.some(args => args[0] === "--method"), false);
  data.base = "main";
  data.baseRevision = merge;
  await assert.rejects(adapter.merge(approved, signal, () => assert.fail("目标提交变化后不能提交")), /目标已变化/);
  data.baseRevision = baseHead;
  assert.equal(await adapter.merge(approved, signal, () => {}), merge);
  assert.deepEqual(calls.at(-1), ["--method", "PUT", `repos/${repo}/pulls/19/merge`, "-f", "merge_method=merge", "-f", `sha=${head}`]);
  data.failure = Object.assign(Error("拒绝合并"), { code: 1, stderr: "gh: Pull Request is not mergeable (HTTP 405)\n" });
  assert.equal(await adapter.merge(approved, signal, () => {}), null);
  data.failure = Error("请求超时");
  await assert.rejects(adapter.merge(approved, signal, () => {}), /超时/);
});

test("自动合并配置默认关闭并要求完整部署范围", () => {
  assert.equal(readAutoMergePolicy(undefined), undefined);
  assert.deepEqual(readAutoMergePolicy(JSON.stringify(policy)), policy);
  assert.deepEqual(readAutoMergePolicy(JSON.stringify({ ...policy, rulesAccount: "rule-reader" })),
    { ...policy, rulesAccount: "rule-reader" });
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ ...policy, rulesAccount: "--invalid" })));
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ repo, base: "main" })));
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ ...policy, branchRestricted: false })));
  assert.throws(() => readAutoMergePolicy(JSON.stringify({ ...policy, base: "main..old" })));
});
