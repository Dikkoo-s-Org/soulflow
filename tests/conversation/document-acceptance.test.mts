import assert from "node:assert/strict";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import { storedFlowField } from "../../src/planning/conversation/checkpoint.mts";
import { planConversationDelivery } from "../../src/planning/conversation/delivery-loop.mts";
import { readGitHubSelection } from "../../src/planning/github-selection.mts";
import { checkDocumentAcceptance, projectArtifact, readDocumentEvidence } from "../../src/planning/conversation/phase-output.mts";
import type { Flow } from "../../src/planning/conversation/state.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { storedProposalField } from "../../src/workbench/conversation/proposal.mts";
import { passingQualityReview, readyQualityFlow } from "../fixtures/planning-quality.mts";
import { available, makeIssue, readable, up } from "./fixtures/batch.mts";

const header = "### S4 按原编号验收并收集交付证据\n\n| 编号 | 操作与异常场景 | 预期结果 | 验证证据 |\n| --- | --- | --- | --- |";
const rows = ["打开对话", "重复读取", "补齐回执", "切换成员"].map((action, index) =>
  `| AC-${index + 1} | ${action} | 展示对应结果 | 运行记录 |`);
const ids = ["AC-1", "AC-2", "AC-3", "AC-4"];
const read = (text: string) => readDocumentEvidence([{ title: "开发计划", text }]);
const lines = ids.map(id => `${id}：操作后核对结果`).join("\n");

test("[#619 AC-1] 验收表与逐行计划顺序一致，经过检查点恢复仍绑定原版 PRD", async t => {
  const flow = await readyQualityFlow();
  const artifacts = flow.outputs.flatMap(output => output.artifacts);
  const prd = artifacts.find(item => item.kind === "prd");
  const plan = artifacts.find(item => item.kind === "development-plan");
  assert.ok(prd && plan);
  Object.assign(prd, readDocumentEvidence([{ title: "PRD", text: lines }]));
  Object.assign(plan, checkDocumentAcceptance({ ...plan, ...read([header, ...rows].join("\r\n")) }, artifacts));
  assert.deepEqual(plan.acceptanceIds, ids);
  assert.deepEqual(plan.acceptanceIds, read(lines).acceptanceIds);
  assert.deepEqual(plan.evidenceDiagnostics, []);
  const store = openActivityStore(":memory:");
  t.after(() => store.close());
  const checkpoint = store.checkpoint<{ flow: Flow }>("flows");
  assert.ok(checkpoint.save(flow.id, { flow }));
  const restored = checkpoint.load(storedFlowField)[0]?.flow.outputs.flatMap(output => output.artifacts);
  const current = restored?.find(item => item.kind === "development-plan");
  assert.ok(current && restored);
  assert.deepEqual(projectArtifact(current).acceptanceIds, ids);
  assert.deepEqual(checkDocumentAcceptance(current, restored).evidenceDiagnostics, []);
  const legacy = { ...current, acceptanceIds: [], evidenceDiagnostics: ids.map(id =>
    ({ code: "acceptance-mismatch" as const, id, sectionIndex: 0 })) };
  assert.deepEqual(projectArtifact(legacy).acceptanceIds, []);
  assert.deepEqual(projectArtifact(legacy).evidenceDiagnostics, legacy.evidenceDiagnostics);
  const { acceptanceIds: _ids, ...old } = current;
  assert.deepEqual(projectArtifact(old).acceptanceIds, ids);
  old.sections = [{ title: "开发计划", text: "AC-3：恢复" }];
  assert.deepEqual(projectArtifact(old).acceptanceIds, ["AC-3"]);
});

test("[#619 AC-2] 引用、样例、空行、代码和其他表格不能补齐缺项，额外定义仍可定位", () => {
  const text = [header, rows[0], rows[2], rows[3], "| AC-2 | | | |", "| AC-5 | 检查 | 新增 | 日志 |", "",
    "正文引用 AC-2。", "AC-2 见 AC-1。", "", "    AC-2：缩进代码", "", "~~~md", "AC-2：代码", header, rows[1], "~~~",
    "", "| 编号 | 依赖 |", "| --- | --- |", "| AC-2 | AC-1 |", "", "> AC-2：引文", "",
    "AC-2：参见 AC-1", "", "例如：", "AC-2：样例", "", "正文 `跨行", "AC-2：代码`", "",
    "## 示例", "AC-2：示例文本", "", header, rows[1]].join("\n");
  const prd = { kind: "prd" as const, id: "prd", version: 1, upstream: [], ...read(lines) };
  const plan = checkDocumentAcceptance({ kind: "development-plan", id: "plan", version: 1,
    upstream: [{ id: prd.id, version: 1 }], ...read(text) }, [prd]);
  assert.deepEqual(plan.acceptanceIds, ["AC-1", "AC-3", "AC-4", "AC-5"]);
  assert.deepEqual(plan.evidenceDiagnostics?.map(item => item.id), ["AC-2", "AC-5"]);
});

test("[#619 AC-1] 旧列表、标题和强调标记保留编号，示例章节结束后恢复读取", () => {
  assert.deepEqual(read("## 示例\nAC-5：反例\n\n## 验收\n### AC-1 标题\n- **AC-2**：结果\n- [AC-3] 条件\n\n1. AC-4：验证").acceptanceIds, ids);
});

test("[#619 AC-2] 表格单元格须有实际验收内容，示例、排期和引用不构成验收", () => {
  const simple = "| 编号 | 操作 | 预期 |\n| --- | --- | --- |";
  for (const text of [
    "    AC-2：仅为缩进代码",
    "示例：\n\n- AC-1：示例1\n- AC-2：示例2",
    `以下为示例\n\n${simple}\n| AC-2 | 操作 | 结果 |`,
    "| 编号 | 操作人 | 预期日期 |\n| --- | --- | --- |\n| AC-2 | 甲 | 待定 |",
    `${simple}\n| AC-2 | 参见 AC-1 | 同 AC-1 |`,
    `${simple}\n| AC-2 | 见 AC-1 | 同上 |`,
    `${simple}\n| AC-2 | 参见 **AC-1** | 同 **AC-1** |`,
    `${simple}\n| AC-2 | <!-- 操作 --> | <!-- 预期 --> |`,
    `下方仅为格式说明。\n例如：\n\n${simple}\n| AC-2 | 操作 | 结果 |`,
    `## **示例**\n${simple}\n| AC-2 | 操作 | 结果 |`,
    `## **交叉引用**\n${simple}\n| AC-2 | 操作 | 结果 |`,
    "## 示例：验收写法\nAC-2：这里只是示例",
    "## 验收示例（仅供参考）\nAC-2：这里只是示例",
    "例如以下写法：\nAC-2：这里只是示例",
    "AC-2：见 [AC-1](#ac-1)\nAC-2：参见 `AC-1`\n[AC-2](#ac-2) 引文",
  ]) assert.deepEqual(read(text).acceptanceIds, [], text);
  assert.deepEqual(read("AC-1（异常）点击查看\nAC-2：参考资料加载成功").acceptanceIds, ["AC-1", "AC-2"]);
  assert.deepEqual(read(`打开示例文件。\n\n${simple}\n| AC-1 | 打开 | 加载成功 |`).acceptanceIds, ["AC-1"]);
});

test("[#619 AC-3] 上游缺项在选单前阻断，重启不重试，修订计划后才重新选单", async t => {
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const documents = flow.outputs.flatMap(output => output.artifacts);
  const plan = documents.find(item => item.kind === "development-plan");
  const prd = documents.find(item => item.kind === "prd");
  assert.ok(plan && prd);
  Object.assign(prd, readDocumentEvidence([{ title: "PRD", text: "AC-1：核对结果" }]));
  Object.assign(plan, checkDocumentAcceptance({ ...plan, ...read("正文参考 AC-1。") }, documents));
  const store = openActivityStore(":memory:");
  t.after(() => store.close());
  const checkpoint = store.checkpoint<IssueProposal>("proposals");
  const suggest = t.mock.fn(async () => []);
  const unexpected = t.mock.fn(async () => assert.fail("未授权任何外部操作"));
  const open = () => createConversationDelivery({ permits: () => true, suggest, claimApproved: unexpected },
    checkpoint, unexpected, unexpected, unexpected);
  const service = open();
  assert.ok(service.begin(flow, "项目计划"));
  await service.close();
  const [blocked] = checkpoint.load(storedProposalField);
  assert.equal(blocked?.status, "blocked");
  assert.match(blocked.error ?? "", /开发计划.*AC-1.*原对话.*修改计划/);
  const restored = open();
  assert.equal(restored.begin(flow, "项目计划", true), false);
  assert.equal(suggest.mock.callCount(), 0);
  assert.deepEqual(restored.cards([flow], "member"), []);
  flow.planHistory = [structuredClone(plan)];
  Object.assign(plan, { version: 2, ...read([header, rows[0]].join("\n")) });
  flow.outputs = flow.outputs.filter(output => !output.artifacts.some(item => item.kind === "ticket-drafts"));
  assert.ok(restored.begin(flow, "项目计划"));
  await restored.close();
  assert.equal(suggest.mock.callCount(), 1);
  assert.equal(unexpected.mock.callCount(), 0);
  assert.deepEqual(checkpoint.load(storedProposalField).find(item => item.id === blocked.id), blocked);
});

test("[#619 AC-3] 旧待授权批次重启即拒绝旧卡，已有授权的恢复记录不变", async t => {
  const flow = await readyQualityFlow();
  const base = "a".repeat(40);
  flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const documents = flow.outputs.flatMap(output => output.artifacts);
  const plan = documents.find(item => item.kind === "development-plan");
  const prd = documents.find(item => item.kind === "prd");
  assert.ok(plan && prd);
  Object.assign(prd, readDocumentEvidence([{ title: "PRD", text: "AC-1：核对结果" }]));
  Object.assign(plan, checkDocumentAcceptance({ ...plan, ...read("未列验收。") }, documents));
  const store = openActivityStore(":memory:");
  t.after(() => store.close());
  const checkpoint = store.checkpoint<IssueProposal>("proposals");
  const unexpected = t.mock.fn(async () => assert.fail("不应启动下游任务"));
  const issue = makeIssue(1);
  const proposal: IssueProposal = { id: "legacy", actor: "member", flowId: flow.id, planId: plan.id,
    version: plan.version, base, createdAt: 1, items: [], status: "selecting" };
  // 旧版本可对缺项计划完成下游复核。构造真实的同版回执，避免因摘要错误而误过。
  await planConversationDelivery({ proposal, flow, snapshot: structuredClone(flow), planText: "项目计划", reuse: false,
    suggest: async () => [issue], select: async () => readGitHubSelection(JSON.stringify({ issues: [up] }), [issue], available, ["AC-1"], readable),
    review: passingQualityReview, readSources: async (_, paths) => Object.fromEntries(paths.map(path => [path, "源码"])),
    planned: undefined, signal: new AbortController().signal, publicationValidator: () => assert.fail(),
    save: next => checkpoint.save(next.id, next), track() {} });
  const [prior] = checkpoint.load(storedProposalField);
  assert.equal(prior?.status, "pending");
  const open = () => createConversationDelivery({ permits: () => true, suggest: unexpected, claimApproved: unexpected },
    checkpoint, unexpected, unexpected, unexpected);
  const restored = open();
  assert.deepEqual(restored.cards([flow], "member"), []);
  assert.equal(await restored.answer(prior.id, "member", {}, [flow]), 409);
  assert.ok(restored.begin(flow, "项目计划"));
  assert.match(restored.statuses([flow], "member")[0]?.error ?? "", /修改计划/);
  await restored.close();
  const approved = { ...prior, approvedAt: 2, status: "uncertain" as const };
  assert.ok(checkpoint.save(prior.id, approved));
  const recovery = open();
  assert.equal(recovery.begin(flow, "项目计划"), false);
  await recovery.close();
  assert.deepEqual(checkpoint.load(storedProposalField), [approved]);
  assert.equal(unexpected.mock.callCount(), 0);
});
