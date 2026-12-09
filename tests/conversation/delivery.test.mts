import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, } from "../../src/connections/issue-tracker.mts";
import { createCodexTicketSourceReviewer } from "../../src/workbench/review-adapters/quality.mts";
import { currentDevelopmentPlan, } from "../../src/planning/conversation/flow.mts";
import { createPlanningFileCatalog } from "../../src/connections/git/sources.mts";
import { createGitHubSelector, readGitHubSelection } from "../../src/planning/github-selection.mts";
import { qualityPacket, reviewQuality } from "../../src/planning/tickets/quality.mts";
import type { TicketSourcePacket } from "../../src/planning/tickets/quality/source-review.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import type { Claim, } from "../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { makeIssue, available, route, readable, up, down } from "./fixtures/batch.mts";

test("实际源码复核请求逐上游收到已核验的指定交接凭据", async () => {
  const flow = await readyQualityFlow();
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const original = "a".repeat(40), execution = "b".repeat(40), id = randomUUID();
  const first = "src/first.mts", second = "src/second.mts";
  const paths = [first, second];
  const drafts = [
    { id: "T1", title: "上游一", instructions: "实现第一处接口", paths: [first], dependsOn: [], criteria: ["AC-1"], validation },
    { id: "T2", title: "上游二", instructions: "实现第二处接口", paths: [second], dependsOn: [], criteria: ["AC-1"], validation },
    { id: "T3", title: "下游", instructions: "关联 PR #119 已合并，仅参考。", paths: down.files,
      sources: paths, dependsOn: ["T1", "T2"], criteria: ["AC-1"], validation },
  ];
  const signal = new AbortController().signal;
  const quality = await reviewQuality(qualityPacket(flow, original, id, drafts),
    { id, base: original, items: drafts, sourceHandoff: true }, passingQualityReview, signal);
  const approval = { flowId: flow.id, planId: plan.id, version: plan.version, issueRevision: issueRevision(makeIssue(13)), quality };
  const proposal: IssueProposal = { ...approval, id, actor: "member", base: original, items: [], drafts, sourceHandoff: true,
    published: [11, 12, 13], status: "submitted", createdAt: 1, approvedAt: 2 };
  const claim: Claim = { ...makeIssue(13), syncedAt: 0, phase: "checkingSources", requestId: id,
    claimedBy: "member", account: "member", approval };
  const producers = paths.map((path, i) => ({ issue: 11 + i, pull: 110 + i, head: String(i + 1).repeat(40),
    merge: String(i + 3).repeat(40), baseName: "main", files: [path], sources: [path] }));
  const proof = { original, execution, producers, changedPaths: paths, blobs: [] };
  const text = "核对本次规范源码";
  const sources = Object.fromEntries([...paths, ...down.files].map(path => [path, text]));
  let calls = 0;
  let outputStatus = "pass";
  let checkedPacket: TicketSourcePacket | undefined;
  const trustedHandoff = /工作台已回读 handoff\.verifiedUpstream.*默认分支第一父历史/;
  const reviewer = createCodexTicketSourceReviewer("fixture", undefined, 1000, options => {
    calls++;
    const packet: TicketSourcePacket = JSON.parse(options.untrustedContext ?? "");
    assert.equal(packet.revision, execution);
    if (calls <= 3) {
      assert.match(options.prompt, trustedHandoff);
      assert.match(options.prompt, /不要求工单正文重复附上 GitHub 回执、批次复核或授权凭据/);
      assert.match(options.prompt, /有具体源码或验收冲突时返回 block/);
      assert.equal(packet.handoff?.original, original);
      assert.deepEqual(packet.handoff.verifiedUpstream, producers.map(({ issue, pull, merge, sources }) =>
        ({ issue, pull, mergeCommit: merge, paths: sources })));
      checkedPacket = packet;
    } else {
      assert.doesNotMatch(options.prompt, trustedHandoff);
    }
    return { close() {}, finished: Promise.resolve("completed"), output: () => JSON.stringify({
      status: outputStatus, summary: "核对固定凭据", evidence: [{ ref: `repo:${first}`, quote: text }],
    }) };
  });
  const unexpected = async () => assert.fail("源码复核不能改变原授权或发布状态");
  const service = createConversationDelivery({ permits: () => true, suggest: unexpected, claimApproved: unexpected },
    { load: () => [proposal], save: () => assert.fail("源码复核不能改写原批次") },
    unexpected, passingQualityReview, unexpected, {
      draft: unexpected, publish: unexpected, connection: () => undefined, sourceReview: { concurrency: 1, reviewer },
    });
  try {
    await assert.rejects(service.reviewHandoff(claim, flow, proof, sources, signal), /缺少已变更交接路径的逐字依据/);
    assert.equal(calls, 2);
    outputStatus = "block";
    assert.equal((await service.reviewHandoff(claim, flow, proof, sources, signal)).status, "block");
    assert.equal(calls, 3);
    await assert.rejects(service.reviewHandoff(claim, flow, { ...proof, producers: producers.slice(0, 1) }, sources, signal),
      /依赖合并改变了已校验的源码/);
    assert.equal(calls, 3);
    assert.ok(checkedPacket?.handoff);
    const { handoff, ...beforeHandoff } = checkedPacket;
    await reviewer(beforeHandoff, signal);
    await reviewer({ ...beforeHandoff, handoff: { ...handoff, verifiedUpstream: [] } }, signal);
    assert.equal(calls, 5);
  } finally { await service.close(); }
});

test("只选择真实候选及冻结路径，保留 Issue 声明的前置", () => {
  const issues = [makeIssue(1), makeIssue(2, "依赖 https://github.com/a/b/issues/1 合并。")];
  const read = (value: unknown[]) => readGitHubSelection(JSON.stringify({ issues: value }), issues, available, ["AC-1"], readable);
  assert.deepEqual(read([up, down]).map(item => item.dependsOn), [[], [1]]);
  assert.deepEqual(read([up])[0]?.sourcePaths, [route]);
  for (const bad of [
    [{ ...up, number: 999 }], [{ ...up, files: ["src/not-at-this-version.mts"] }],
    [up, { ...down, files: up.files }], [up, { ...down, dependsOn: [] }],
    [{ ...up, validation: [] }],
    [{ ...up, files: [route] }], [{ ...up, sourcePaths: ["../.env"] }], [{ ...up, sourcePaths: [route, route] }],
    [{ ...up, dependsOn: [2] }, down],
  ]) assert.throws(() => read(bad));
});

test("保留 Issue 正文中用井号声明的依赖，拒绝遗漏该依赖的选单", () => {
  const issues = [makeIssue(1), makeIssue(2, "- 依赖 #1")];
  const read = (value: unknown[]) => readGitHubSelection(JSON.stringify({ issues: value }), issues, available, ["AC-1"], readable);

  assert.deepEqual(read([up, down])[1]?.dependsOn, [1]);
  assert.throws(() => read([up, { ...down, dependsOn: [] }]));
});

test("现有 Issue 遗漏验收时允许原发起者重规划，旧未授权失败也能恢复", async () => {
  const flow = await readyQualityFlow("推进设备接入");
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const item = makeIssue(1);
  const oldError = "工单校验未通过：uncovered:AC-2。";
  const legacy = { id: "old", flowId: flow.id, actor: "member", planId: plan.id, version: plan.version,
    base: "a".repeat(40), items: [], status: "uncertain" as const, error: oldError, createdAt: 1 };
  const saved = new Map<string, IssueProposal>([
    [legacy.id, legacy],
    ["approved", { ...legacy, id: "approved", actor: "other", approvedAt: 2 }],
  ]);
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [item],
    claimApproved: async () => assert.fail("缺少验收覆盖不得认领"),
  }, { load: () => [...saved.values()], save(id, proposal) { saved.set(id, structuredClone(proposal)); return true; } },
  async () => readGitHubSelection(JSON.stringify({ issues: [up] }), [item], available, ["AC-1", "AC-2"], readable),
  async () => assert.fail("结构检查失败时不得进入内容复核"), async () => ({}));
  try {
    assert.equal(saved.get("approved")?.status, "uncertain");
    assert.equal(service.replanFeedback(flow, "other"), undefined);
    assert.equal(service.replanFeedback(flow, "member")?.batchId, "old");
    assert.match(service.replanFeedback(flow, "member")?.findings ?? "", /未覆盖验收项 AC-2/);
    assert.deepEqual(service.cards([flow], "member"), []);

    const next = { ...flow, outputs: flow.outputs.map(output => ({ ...output, artifacts: output.artifacts
      .filter(artifact => artifact.kind !== "ticket-drafts")
      .map(artifact => artifact.id === plan.id ? { ...artifact, version: plan.version + 1 } : artifact) })) };
    assert.equal(service.begin(next, "当前计划"), true);
    await setImmediate();
    const status = service.statuses([next], "member")[0];
    assert.equal(status?.status, "blocked");
    assert.match(status?.error ?? "", /未覆盖验收项 AC-2/);
    assert.notEqual(service.replanFeedback(next, "member")?.batchId, "old");
    assert.deepEqual(service.cards([next], "member"), []);
  } finally { await service.close(); }
});

test("GitHub 选单验收映射错误时，在同一冻结资料内只修正一次", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-selection-repair-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const path of [...up.files, route]) {
    await mkdir(join(repo, dirname(path)), { recursive: true });
    await writeFile(join(repo, path), "export const valid = true;\n");
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo }).toString().trim();
  git("init", "-q");
  git("add", "src");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: git("rev-parse", "HEAD"), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const signal = new AbortController().signal;
  const issue = makeIssue(1);
  async function select(second: typeof up, first: typeof up = { ...up, validation: [] }) {
    const calls: { prompt: string; context?: string }[] = [];
    const selector = createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async (options, suppliedSignal, timeoutMs) => {
      assert.equal(suppliedSignal, signal);
      assert.equal(timeoutMs, 2000);
      calls.push({ prompt: options.prompt, ...(options.untrustedContext ? { context: options.untrustedContext } : {}) });
      const candidate = calls.length === 1 ? first : second;
      return JSON.stringify({ intent: "existing", issues: [candidate] });
    });
    const result = await selector(flow, "已冻结的计划正文", [issue], signal).catch((error: unknown) => error);
    return { result, calls };
  }
  const repaired = await select(up);
  assert.ok(Array.isArray(repaired.result));
  assert.equal(repaired.calls.length, 2);
  assert.equal(repaired.calls[0]?.context, repaired.calls[1]?.context);
  assert.match(repaired.calls[1]?.prompt ?? "", /工单 #1.*AC-1/);
  assert.equal(repaired.result[0]?.validation[0]?.criterion, "AC-1");

  const step = validation[0];
  assert.ok(step);
  const wrongId = { ...up, validation: [{ ...step, criterion: "AC-01" }] };
  const rejected = await select(wrongId);
  assert.equal(rejected.calls.length, 2);
  assert.match(String(rejected.result), /工单 #1.*AC-1/);

  const copiedNumber = await select(up, { ...wrongId, criteria: ["AC-01"] });
  assert.equal(copiedNumber.calls.length, 2);
  assert.match(copiedNumber.calls[1]?.prompt ?? "", /工单 #1 验收编号必须从本轮资料原样选择：AC-1/);
  assert.ok(Array.isArray(copiedNumber.result));

  const outsideScope = await select(up, { ...up, number: 99 });
  assert.equal(outsideScope.calls.length, 1);
  assert.match(String(outsideScope.result), /不在本轮候选资料/);

  await t.test("候选只覆盖部分验收时可转入新工单，二次漏项保持拦截", async () => {
    const section = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
      ?.sections.find(item => item.title === "验收条件");
    assert.ok(section);
    section.text += "\n新人在自己的设备完成登录与配对";
    const incomplete = { intent: "existing", issues: [up] };
    const allCriteria = { ...up, criteria: ["AC-1", "AC-2"], validation: [...validation,
      { criterion: "AC-2", procedure: "从新设备登录", expected: "可以完成配对" }] };
    for (const [second, expected] of [
      [{ intent: "new", issues: [] }, "new"],
      [{ intent: "existing", issues: [allCriteria] }, "existing"],
      [incomplete, "blocked"],
      [{ intent: "none", issues: [] }, "blocked"],
    ] as const) {
      const calls: Parameters<NonNullable<Parameters<typeof createGitHubSelector>[3]>>[0][] = [];
      const selector = createGitHubSelector(repo, { timeoutMs: 2000, newIssues: true }, createPlanningFileCatalog(repo), async options => {
        calls.push(options);
        const reply = calls.length === 1 ? incomplete : second;
        return JSON.stringify(reply);
      });
      const selected = await selector(flow, "已冻结的计划正文", [issue], signal).catch((error: unknown) => error);
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.untrustedContext, calls[1]?.untrustedContext);
      assert.match(calls[1]?.prompt ?? "", /现有 Issue 未覆盖 AC-2.*intent=new/);
      if (expected === "new") assert.equal(selected, "new");
      else if (expected === "existing") {
        assert.ok(Array.isArray(selected));
        assert.deepEqual(selected[0]?.criteria, ["AC-1", "AC-2"]);
      } else assert.match(String(selected), /未覆盖验收项 AC-2/);
    }
  });
});
