import assert from "node:assert/strict";
import test from "node:test";
import { gitObjectIdPattern, gitSha1Pattern } from "../../src/connections/git/object-id.mts";
import { createIssueBranch, isIssueBranch } from "../../src/connections/git/issue-branch.mts";
import { workerCommit, workerDigest, workerId } from "../../src/execution/code-worker/protocol.mts";
import { qualityPacket } from "../../src/planning/tickets/quality.mts";
import { readyQualityFlow } from "../fixtures/planning-quality.mts";

test("AC-3 本地 Git 接受完整对象编号，交付回执与摘要遵守各自长度", () => {
  for (const n of [39, 40, 41, 52, 63, 64, 65]) {
    const id = "a".repeat(n);
    assert.equal(gitObjectIdPattern.test(id), n === 40 || n === 64);
    assert.equal(gitSha1Pattern.test(id), n === 40);
    assert.equal(workerCommit.test(id), n === 40);
    assert.equal(workerDigest.test(id), n === 64);
  }
  assert.equal(workerId.test("12345678-abcd-1234-5678-123456789abc"), true);
  assert.equal(workerId.test("a".repeat(36)), false);
  assert.equal(gitObjectIdPattern.test("x".repeat(40)), false);
});

test("AC-3 交付分支只能用于对应工单，恢复时仍识别原分支", () => {
  for (const branch of [createIssueBranch(12), "feat/12-123456789abc"]) {
    assert.equal(isIssueBranch(branch, 12), true);
    assert.equal(isIssueBranch(branch, 1), false);
    assert.equal(isIssueBranch(`${branch}a`), false);
    assert.equal(isIssueBranch(`other/${branch}`), false);
  }
});

test("AC-3 验收上限在复核入口生效，拒绝不完整的 Git 编号", async () => {
  const flow = await readyQualityFlow();
  const section = flow.outputs.flatMap(output => output.artifacts).find(item => item.kind === "requirements")
    ?.sections.find(item => item.title === "验收条件");
  assert.ok(section);
  const packet = (count: number, revision = "a".repeat(40)) => {
    const criteria = Array.from({ length: count }, (_, i) => `AC-${i + 1}`);
    section.text = criteria.map(id => `${id} 可见结果`).join("\n");
    return qualityPacket(flow, revision, "batch", [{ id: "T", title: "验证", instructions: "检查结果", paths: [],
      dependsOn: [], criteria, validation: criteria.map(criterion => ({ criterion, procedure: "检查", expected: "一致" })) }]);
  };
  assert.equal(packet(24).planning.criteria.length, 24);
  assert.throws(() => packet(25), /验收项或仓库版本不匹配/);
  assert.throws(() => packet(1, "a".repeat(48)), /验收项或仓库版本不匹配/);
});
