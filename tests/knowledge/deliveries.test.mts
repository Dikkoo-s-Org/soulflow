import assert from "node:assert/strict";
import test from "node:test";
import type { Claim } from "../../src/delivery/issue/state.mts";
import { deliveryFacts } from "../../src/workbench/issue/experience.mts";
import { createIssueDispatch } from "../../src/workbench/issue/dispatch.mts";
import { workerScope } from "../../src/workbench/issue/recovery/worker.mts";
import { deviceWaitBinding } from "../../src/delivery/device-wait.mts";
import { fixture } from "../github/workbench/auto-merge/fixtures.mts";

const head = "a".repeat(40);
const file = "src/demo.mts";
const pull = { number: 13, state: "MERGED", url: "", ci: "SUCCESS", head, mergeCommit: "b".repeat(40) };
function claim(number: number): Claim {
  return { number, state: "CLOSED", title: "private title", url: "", pull, pulls: [pull], phase: "submitted",
    syncedAt: 10, claimedBy: "personal", requestId: "request", account: "owner", assignees: ["owner"],
    approval: { planId: "plan", flowId: "flow", version: 1, issueRevision: "rev" },
    delivery: { files: [file, "../private"], createFiles: ["tests/demo.mts"], instructions: "private input", dependsOn: [] } };
}
const history = () => ({ binding: "valid", evidence: { head, pull: 13, ciPassed: true }, takeovers: [],
  events: [{ legacy: true as const, action: "failed", failure: { stage: "tests", reason: "check-failed" } },
    { action: "failed", failure: { stage: "patch", reason: "apply" } }] as const });

test("[AC-1] [Issue #576] 交付事实只含可核验字段，旧失败不归因，失效即移除", () => {
  const item = claim(1);
  const [fact] = deliveryFacts([item], history);
  assert.ok(fact);
  assert.deepEqual(fact.files, [file, "tests/demo.mts"]);
  assert.deepEqual(fact.failures, ["补丁校验与应用 · 补丁应用失败"]);
  assert.equal(fact.legacy, true);
  assert.equal(fact.reviewPassed, false);
  assert.doesNotMatch(JSON.stringify(fact), /private/);
  for (const evidence of [undefined, { head, pull: 13, ciPassed: false }, { head, pull: 14, ciPassed: true },
    { head: "d".repeat(40), pull: 13, ciPassed: true }]) {
    assert.deepEqual(deliveryFacts([item], () => ({ ...history(), evidence })), []);
  }
  for (const change of [{ state: "OPEN" }, { mergeCommit: "" }, { ci: "PENDING" }]) {
    assert.deepEqual(deliveryFacts([{ ...item, pull: { ...pull, ...change } }], history), []);
  }
  assert.deepEqual(deliveryFacts([item], () => undefined), []);
});

test("[AC-1] [Issue #576] 双审与接手独立核验，部分核实及旧头都不算同版接手", () => {
  const verification = { account: "verified", approval: "verified", pull: "verified",
    from: "verified", head: "verified", scope: "verified" } as const;
  const ended = { at: 5, head, verification, outcome: "completed" } as const;
  const row = { id: "id", binding: "valid", kind: "codex", actor: "personal", account: "owner", pull: 13,
    started: { at: 1, verification }, ended } as const;
  const [fact] = deliveryFacts([claim(1)], () => ({ ...history(), evidence: { ...history().evidence, reviewPassed: true },
    takeovers: [row, { ...row, ended: { ...ended, head: "f".repeat(40) } },
      { ...row, ended: { ...ended, verification: { ...verification, scope: "unknown" } } }] }));
  assert.equal(fact?.reviewPassed, true);
  assert.deepEqual(fact.takeovers, ["Codex · 完成"]);
});

test("[AC-2] [Issue #576] 仅为同账号有效授权的未交付单推荐至多三项不同先例", () => {
  const target = claim(20);
  target.state = "OPEN";
  delete target.pull;
  target.pulls = [];
  target.delivery = { files: [file], instructions: "", dependsOn: [] };
  const other = { ...target, number: 22, delivery: { ...target.delivery, files: ["src/other.mts"] } };
  const sources = [1, 2, 3, 4, 5].map(n => ({ ...claim(n), pull: { ...pull, number: Math.min(4, n) } }));
  const rows = deliveryFacts([...sources, target, other,
    { ...target, number: 23, account: "different" }, { ...target, number: 24, claimedBy: "member" },
    { ...target, number: 25, observedIssueRevision: "changed" }, { ...target, number: 26 },
    { ...claim(27), claimedBy: "member" }], n => n === 26 ? undefined
    : { ...history(), evidence: { ...history().evidence, pull: Math.min(4, n) } });
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.flatMap(row => row.matches), Array(3).fill({ issue: 20, files: [file] }));
});

test("[AC-2] [Issue #576] 续修和已应用补批测试可匹配，变更修订后不沿用", () => {
  const item = claim(1);
  item.reviewTestFiles = ["tests/review.mts"];
  item.prePrAmendments = [{ id: "extra", issue: 1, actor: "personal", requestId: "request", flowId: "flow",
    version: 1, issueRevision: "rev", approvedAt: 1, attemptId: "attempt", revision: head, blockedRevision: "old",
    testFiles: ["tests/extra.mts"], validation: [] }];
  item.sourceRefresh = { revision: head, state: "passed", amendmentId: "extra" };
  const target = claim(2);
  target.state = "OPEN";
  delete target.pull;
  target.pulls = [];
  const files = ["tests/review.mts", "tests/extra.mts"];
  target.delivery = { files, instructions: "", dependsOn: [] };
  const match = () => deliveryFacts([item, target], history)[0]?.matches[0]?.files;
  assert.deepEqual(match(), ["tests/extra.mts", "tests/review.mts"]);
  item.sourceRefresh.revision = "changed";
  assert.deepEqual(match(), ["tests/review.mts"]);
});

test("[AC-2] [Issue #576] 已关闭未合并的 PR 不阻止仍开放工单匹配", () => {
  const target = claim(2);
  target.state = "OPEN";
  target.pull = { number: 26, state: "CLOSED", url: "" };
  target.pulls = [target.pull];
  const matches = () => deliveryFacts([claim(1), target], history)[0]?.matches;
  assert.equal(matches()?.[0]?.issue, 2);
  target.pull.state = "OPEN";
  assert.deepEqual(matches(), []);
  target.pull.state = "CLOSED";
  target.pulls.push(pull);
  assert.deepEqual(matches(), []);
});

test("[AC-2] [Issue #576] 仅远端正文变化后刷新，即移除原先例且不派发", async () => {
  const { claim: source, connection } = fixture();
  assert.ok(source.pull);
  source.claimedBy = "personal";
  source.pull = { ...source.pull, state: "MERGED", mergeCommit: "c".repeat(40) };
  source.pulls = [source.pull];
  source.state = "CLOSED";
  const target: Claim = { ...source, number: 8, phase: "deliveryFailed", state: "OPEN", pulls: [] };
  delete target.pull;
  delete target.target;
  connection.read = async number => ({ ...(number === 8 ? target : source), body: number === 8 ? "Changed" : "Add feature" });
  const service = createIssueDispatch(connection, { load: () => [source, target], save: () => true },
    async () => assert.fail("不可认领"), () => true, 1, new Map(), {
      specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
      prepare: async () => assert.fail("不可启动"),
    });
  try {
    const read = () => service.deliveryFacts(connection.repo)[0]?.matches;
    assert.deepEqual(service.deliveryFacts("other/repo"), []);
    assert.equal(read()?.[0]?.issue, 8);
    await service.refresh();
    assert.deepEqual(read(), []);
  } finally { await service.close(); }
});

test("[AC-1] [Issue #580] 设备等待阶段匹配同一批个人工单，过期审批和其他身份不读", async () => {
  const { claim: source, connection } = fixture();
  assert.ok(source.pull);
  source.claimedBy = "personal";
  source.pull = { ...source.pull, state: "MERGED", mergeCommit: "c".repeat(40) };
  source.pulls = [source.pull];
  source.state = "CLOSED";
  const target: Claim = { ...source, number: 8, phase: "waitingDevice", state: "OPEN", pulls: [] };
  delete target.pull;
  delete target.target;
  target.deviceWait = { version: 1, binding: deviceWaitBinding(connection.repo, target) };
  const proof = workerScope(connection.repo, target);
  assert.ok(proof);
  const service = createIssueDispatch(connection, { load: () => [source, target], save: () => true },
    async () => assert.fail("不可认领"), () => true, 1, new Map([["personal", connection]]), {
      executionMode: "device", hasAnyWorkerAttempt: () => false,
      specs: new Map(), conversation: true, pollMs: 60_000, reviewScopeCurrent: () => true,
      prepare: async () => assert.fail("不可启动"),
    });
  try {
    assert.deepEqual(service.developmentPrecedents(8, { ...proof, repo: "other/project" }), []);
    assert.deepEqual(service.developmentPrecedents(8, { ...proof, issueRevision: "changed" }), []);
    assert.deepEqual(service.developmentPrecedents(8, proof), [{
      head: source.pull.head, merge: source.pull.mergeCommit, files: source.delivery?.files,
    }]);
  } finally { await service.close(); }
});
