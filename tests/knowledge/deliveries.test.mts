import assert from "node:assert/strict";
import test from "node:test";
import type { Claim } from "../../src/delivery/issue/state.mts";
import { deliveryFacts } from "../../src/workbench/issue/experience.mts";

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
