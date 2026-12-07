import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, type IssueDetail, type IssuePull } from "../../src/connections/issue-tracker.mts";
import type { DeliveryReviewReceipt } from "../../src/planning/delivery-review.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../../src/workbench/issue/publication.mts";
import { canManageRepairIssues, closeAcceptedRepairIssues, reusableRepair } from "../../src/workbench/issue/repair/lifecycle.mts";

async function exerciseRepairLifecycle(changeLinkedComment = false) {
  const heads = ["a", "b", "c", "d"].map(char => char.repeat(40));
  const hash = "e".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const mergeBase = "f".repeat(40);
  const files = ["src/main.mts"];
  let pull: IssuePull = { number: 53, state: "OPEN", url: "https://github.com/a/b/pull/53", head: heads[0] ?? "",
    baseName: "main", ci: "SUCCESS" };
  const original: IssueDetail = { number: 47, state: "OPEN", url: "https://github.com/a/b/issues/47",
    title: "核对收件回执", body: "保存任务回执。", assignees: ["member"], pulls: [pull] };
  const revision = issueRevision(original);
  let stored: Claim = { ...original, pull, target: { branch: "fix/receipt", head: pull.head ?? "", base: "main" },
    requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    delivery: { files, instructions: "核对回执", dependsOn: [], baseRevision: mergeBase },
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality } };
  const issues = new Map<number, IssueDetail>();
  const comments: { number: number; body: string }[] = [];
  const closed: number[] = [];
  const journal = new Map<string, IssuePublication>();
  const events: string[] = [];
  const tracker: DeliveryTracker = {
    repo: "a/b", candidates: async () => [], account: async () => "member", assign: async () => assert.fail(),
    async read(number) {
      if (number === original.number) return { ...original, state: pull.state === "MERGED" ? "CLOSED" : "OPEN", pulls: [pull] };
      const issue = issues.get(number);
      assert.ok(issue);
      return issue;
    },
    creation: {
      async create({ title, body }) {
        const number = issues.size + 66;
        issues.set(number, { number, title, body, state: "OPEN", url: `https://github.com/a/b/issues/${number}`, assignees: [], pulls: [] });
        return number;
      },
      findCreated: async marker => [...issues.values()].filter(issue => issue.body.includes(marker)).map(issue => issue.number),
    },
    repairIssues: {
      async comment(number, body) {
        comments.push({ number, body });
        throw Error("评论已写入，回执丢失");
      },
      commentsWithMarker: async (number, marker) => comments.filter(row => row.number === number && row.body.includes(marker)).map(row => row.body),
      async close(number) {
        const issue = issues.get(number);
        assert.ok(issue);
        issues.set(number, { ...issue, state: "CLOSED" });
        closed.push(number);
        if (closed.length === 1) throw Error("关单已写入，回执丢失");
      },
      containsCommit: async (head, ancestor) => heads.indexOf(ancestor) < heads.indexOf(head),
    },
    delivery: {
      checkout: async () => assert.fail(), publish: async () => assert.fail("续修不得创建新 PR"),
      checkoutPublished: async () => assert.fail(), reviewChanges: async () => assert.fail(),
      find: async () => pull,
      async updatePublished({ head, pull: number }) {
        assert.equal(number, 53);
        pull = { ...pull, head };
        return pull;
      },
    },
  };
  const findings = ["保存失败后保留原回执", "保存失败后的重试应对账", "独立的状态显示问题"];
  const legacy = { id: hash, head: mergeBase, decision: "approved" as const, at: 0, issue: 145 };
  assert.equal(canManageRepairIssues({ ...stored, reviewRepairs: [legacy] }, tracker), false);
  const open = () => createIssueDispatch(tracker, { load: () => [stored], save(_key, value, event) {
    stored = structuredClone(value);
    const details = event?.details;
    if (details && "action" in details && typeof details.action === "string") events.push(details.action);
    return true;
  } }, async () => assert.fail(), () => true, 1, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000,
    publishRepair: createPlannedIssuePublication({ load: () => [...journal.values()], save(key, value) { journal.set(key, value); return true; } }),
    async prepare({ branch, spec }) {
      assert.deepEqual(spec.files, files);
      const linked = comments[0];
      if (changeLinkedComment && pull.head === heads[1] && linked) linked.body = `${linked.body}\n在续修执行期间被编辑`;
      const head = heads[heads.indexOf(pull.head ?? "") + 1];
      assert.ok(head);
      return { workspace: "fixture", branch, base: "main", head, checked: { head, passingTests: ["AC-1 核对回执"] } };
    },
    async review(claim): Promise<DeliveryReviewReceipt> {
      const head = claim.pull?.head;
      assert.ok(head);
      const finding = findings[heads.indexOf(head)];
      const passed = { status: "pass" as const, summary: "实测通过", evidence: [] };
      return { packetId: head.padEnd(64, "0"), key: { repo: tracker.repo, issue: original.number, issueRevision: revision, pull: pull.number,
        head, mergeBase, plan: { id: "plan", version: 1, quality } },
        status: finding ? "block" : "pass", implementation: finding ? { ...passed, status: "block", summary: finding } : passed,
        requirements: { criteria: [{ ...passed, criterion: "AC-1" }] } };
    },
  });
  const settle = async (condition: () => boolean) => {
    for (let i = 0; i < 20 && !condition(); i++) await setImmediate();
    assert.ok(condition());
  };
  const approve = async (service: ReturnType<typeof open>, option: string) => {
    await service.refresh();
    await settle(() => service.repairCards("member").length === 1);
    const card = service.repairCards("member")[0];
    assert.ok(card);
    assert.equal(service.answerRepair(card.id, "other", { authorization: option }), 409);
    assert.equal(service.answerRepair(card.id, "member", { authorization: option }), 200);
  };
  const first = open();
  try {
    await approve(first, "授权创建修复 Issue 并续修");
    await settle(() => stored.reviewFix?.state === "complete");
    assert.match(issues.get(66)?.title ?? "", /保存失败后保留原回执/);
    const prior = stored.reviewRepairs?.[0];
    assert.ok(prior?.publication);
    const proposed = { id: "fixture", batch: prior.publication.batch,
      fix: { issue: original.number, pull: pull.number, head: pull.head ?? "", base: "main", instructions: "补文件",
        files: [...files, "tests/new.test.mts"] } };
    assert.equal(reusableRepair(stored, proposed), undefined);
    await approve(first, "授权复用修复 Issue 并续修");
    await settle(() => stored.reviewFix?.state === "failed");
    assert.equal(issues.size, 1);
    assert.equal(comments.length, 1);
    assert.equal(comments[0]?.number, 66);
    assert.match(comments[0]?.body ?? "", /续修已授权[\s\S]*固定提交 b{40}[\s\S]*保存失败后的重试/);
    assert.deepEqual(closed, []);
  } finally { await first.close(); }
  const restored = open();
  try {
    await restored.refresh();
    if (changeLinkedComment) {
      await settle(() => stored.reviewRepairs?.[1]?.issue === 66
        && (stored.reviewFix?.state === "failed" || stored.reviewFix?.state === "complete"));
      assert.equal(stored.reviewFix?.state, "failed");
      assert.equal(pull.head, heads[1]);
      assert.equal(stored.reviewRepairs?.[1]?.completedHead, undefined);
      assert.deepEqual(closed, []);
      return;
    }
    await settle(() => stored.reviewFix?.state === "complete");
    assert.equal(comments.length, 1);
    assert.deepEqual(stored.reviewRepairs?.map(row => row.issue), [66, 66]);
    await approve(restored, "作为独立问题另开 Issue 并续修");
    await settle(() => !!stored.reviewRepairs?.[2]?.completedHead);
    assert.match(issues.get(67)?.title ?? "", /独立的状态显示问题/);
    assert.deepEqual(stored.reviewRepairs?.map(row => row.issue), [66, 66, 67]);
    assert.equal(restored.reviewStatus("flow", "reviewer", true)[0]?.acceptRepairs, undefined);
    pull = { ...pull, state: "MERGED", mergeCommit: mergeBase };
    await restored.refresh();
    await settle(() => !!restored.reviewStatus("flow", "reviewer", true)[0]?.acceptRepairs);
    assert.equal(restored.reviewStatus("flow", "member")[0]?.acceptRepairs, undefined);
    assert.deepEqual(closed, []);
    const target = restored.reviewStatus("flow", "reviewer", true)[0]?.acceptRepairs;
    assert.ok(target);
    assert.equal(await restored.acceptRepairs(47, "reviewer", { ...target, head: heads[0] }), 409);
    assert.equal(await restored.acceptRepairs(47, "reviewer", target), 200);
    await settle(() => closed.length === 1);
    await restored.refresh();
    assert.equal(await restored.acceptRepairs(47, "reviewer", target), 200);
    assert.deepEqual(closed, [66, 67]);
    assert.deepEqual(stored.repairAcceptance?.closedIssues, [66, 67]);
    assert.equal(events.filter(event => event === "repair-acceptance-confirmed").length, 1);
    const accepted = stored.repairAcceptance;
    const adapter = tracker.repairIssues;
    assert.ok(accepted && adapter);
    const incomplete = stored.reviewRepairs?.map(row => {
      if (row.head !== heads[1]) return row;
      const { completedHead: _completedHead, ...pending } = row;
      return pending;
    }) ?? [];
    // 第一个修复单还有一轮未完成。第二个修复提交若不在最终头中，也不应关单。
    const final = "0".repeat(40);
    const merged = { ...pull, head: final };
    await closeAcceptedRepairIssues({ ...stored, reviewRepairs: incomplete,
      repairAcceptance: { ...accepted, head: final, closedIssues: [] } }, merged,
    { ...tracker, repairIssues: { ...adapter, containsCommit: async () => false } }, new AbortController().signal,
    () => assert.fail("无交付证据的修复单不可关单"));
  } finally { await restored.close(); }
}

test("同一 PR 续修复用 Issue，评论回执恢复后不重发，验收后关闭已解决的修复单", () => exerciseRepairLifecycle());

test("复用修复单的评论在执行期间变化时不能发布", () => exerciseRepairLifecycle(true));
