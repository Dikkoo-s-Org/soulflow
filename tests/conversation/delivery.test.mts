import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { issueRevision } from "../../src/connections/issue-tracker.mts";
import { createCodexTicketSourceReviewer } from "../../src/workbench/review-adapters/quality.mts";
import { currentDevelopmentPlan } from "../../src/planning/conversation/flow.mts";
import { qualityPacket, reviewQuality } from "../../src/planning/tickets/quality.mts";
import type { TicketSourcePacket } from "../../src/planning/tickets/quality/source-review.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import type { Claim } from "../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { makeIssue, down } from "./fixtures/batch.mts";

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
