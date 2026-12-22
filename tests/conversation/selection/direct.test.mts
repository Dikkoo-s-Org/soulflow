import assert from "node:assert/strict";
import test from "node:test";
import { sha256Hex } from "../../../src/integrity/sha256.mts";
import { prepareDirectPlan } from "../../../src/planning/conversation/phase-io.mts";
import type { Flow } from "../../../src/planning/conversation/state.mts";
import { createGitHubSelector } from "../../../src/planning/github-selection.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { acceptanceCriteria, planningDigest, qualityPacket } from "../../../src/planning/tickets/quality.mts";
import { readyQualityFlow } from "../../fixtures/planning-quality.mts";
import { makeIssue } from "../fixtures/batch.mts";

const revision = "a".repeat(40);
const issue = makeIssue(42, [
  "开发目标：查询订单", "允许修改：src/orders.mts",
  "AC-1：查询存在的订单 → 返回订单状态", "AC-2：查询不存在的订单 → 返回未找到",
].join("\n"));
const expected = [
  { id: "AC-1", text: "AC-1：查询存在的订单 → 返回订单状态" },
  { id: "AC-2", text: "AC-2：查询不存在的订单 → 返回未找到" },
];

function frozenFlow() {
  const flow: Flow = { id: "orders", requestedBy: "member", title: "订单查询", prompt: "请开发工单 #42",
    status: "ready", outputs: [], source: { id: "orders/request", version: 1, kind: "request", upstream: [] },
    project: { github: { status: "read", repo: "a/b" }, plan: { status: "read" },
      issueCandidates: snapshotIssueCandidates([issue]), repository: { revision, commits: [] } } };
  const prepared = prepareDirectPlan(flow, sha256Hex("项目计划"), issue.number);
  assert.ok(prepared?.direct.material);
  return { ...flow, ...prepared };
}

test("[Issue #623] [AC-1] 直读验收取自验证步骤，缺少依据时不采纳展示正文", () => {
  const flow = frozenFlow();
  const material = flow.direct.material;
  assert.ok(material);
  assert.deepEqual(acceptanceCriteria({ ...flow, outputs: [] }), expected);
  const missing = structuredClone(flow);
  delete missing.direct.material;
  assert.deepEqual(acceptanceCriteria(missing), []);
  assert.equal(planningDigest(missing), undefined);
  assert.deepEqual(acceptanceCriteria({ ...flow, direct: { ...flow.direct, blocked: "需核对来源" } }), []);
  material.validation.reverse();
  assert.deepEqual(acceptanceCriteria(flow), [expected[1], expected[0]]);
  assert.equal(planningDigest(flow), undefined);
});

test("[Issue #623] [AC-2] 冻结工单选单与复核逐项一致，原文或快照变化使旧依据失效", async () => {
  const flow = frozenFlow();
  const selector = createGitHubSelector(".", { timeoutMs: 1000 },
    async () => [{ path: "src/orders.mts", size: 10 }], async () => assert.fail("完整工单无需模型选单"));
  const select = (input: Flow, candidate = issue) => selector(input, "项目计划", [candidate], new AbortController().signal);
  const result = await select(flow);
  assert.ok(Array.isArray(result) && result.length === 1);
  const item = result[0];
  assert.ok(item);
  assert.deepEqual(item.criteria, ["AC-1", "AC-2"]);
  assert.deepEqual(item.validation, [
    { criterion: "AC-1", procedure: "查询存在的订单", expected: "返回订单状态" },
    { criterion: "AC-2", procedure: "查询不存在的订单", expected: "返回未找到" },
  ]);
  const ticket = { ...item, id: String(item.number), paths: item.files, dependsOn: item.dependsOn.map(String),
    issue: { revision: item.revision, text: item.issueText } };
  const packet = (input: Flow) => qualityPacket(input, revision, "orders", [ticket]);
  const reviewed = packet(flow);
  assert.deepEqual(reviewed.planning.criteria, expected);
  assert.equal(reviewed.references["criterion:AC-2"], expected[1]?.text);
  assert.ok(planningDigest(flow));
  await assert.rejects(select(flow, { ...issue, body: `${issue.body}\n新增范围` }), /原始开发依据/);
  const changed = structuredClone(flow);
  const step = changed.direct.material?.validation[0];
  assert.ok(step);
  step.expected = "其他结果";
  for (const altered of [changed, { ...flow, outputs: [] }]) {
    assert.equal(planningDigest(altered), undefined);
    assert.throws(() => packet(altered), /原始开发依据/);
    await assert.rejects(select(altered), /冻结/);
  }
});

test("[Issue #623] [AC-3] 普通规划保留原始验收文字和按行编号", async () => {
  const flow = await readyQualityFlow();
  assert.equal(flow.direct, undefined);
  assert.deepEqual(acceptanceCriteria(flow), [{ id: "AC-1", text: "重复确认同一份纪要时只发送一次待办" }]);
  assert.ok(planningDigest(flow));
});
