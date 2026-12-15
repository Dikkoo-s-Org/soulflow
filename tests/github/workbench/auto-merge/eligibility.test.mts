import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createIssueDispatch } from "../../../../src/workbench/issue/dispatch.mts";
import { baseHead, merge, policy, mergeKey, fixture } from "./fixtures.mts";

test("[AC-2] [Issue #466] 只有受审目标与实时提交一致时才请求合并，头和共同祖先相同也不能沿用旧结论", async () => {
  for (const live of [baseHead, "9".repeat(40)]) {
    const { start, claim, controls, receipts, connection, writes, calls } = fixture();
    assert.ok(claim.pull);
    claim.pull.baseRevision = baseHead;
    Object.assign(receipts.review, { reviewedBaseRevision: baseHead });
    controls.pull.baseRevision = live;
    controls.checks = { baseRevision: live };
    connection.delivery.reviewChanges = async (_pull, _signal, expected) => {
      assert.equal(expected, live);
      return { mergeBase: baseHead, files: [] };
    };
    const workbench = start();
    workbench.recordReview();
    await workbench.sync();
    assert.ok(calls.includes("checks"));
    assert.equal(writes.length, live === baseHead ? 1 : 0);
    assert.equal(calls.includes("auto-merge-reserved"), live === baseHead);
  }
});

test("AC-1 正常 GitHub 交付轮询复用已保存的双项评审，无人工操作完成合并", async t => {
  const { claim, receipts, connection, store, rows, calls } = fixture();
  let saved = claim;
  const dispatch = createIssueDispatch(connection, {
    load: () => [saved],
    save(_id, row, event) {
      saved = row;
      if (event) calls.push(event.details.action);
      return true;
    },
  }, async () => assert.fail("已交付工单不应重新开发"), () => true, 1, new Map(), {
    specs: new Map(), pollMs: 10, conversation: true, requireQuality: true,
    prepare: async () => assert.fail("已交付工单不应重新开发"),
    review: async () => receipts.review,
    reviewScopeCurrent: () => true,
  }, false, undefined, undefined, { policy, connection, store });
  t.after(() => dispatch.close());
  const deadline = Date.now() + 3000;
  while (rows.get(mergeKey)?.merge !== merge && Date.now() < deadline) await delay(10);
  assert.equal(rows.get(mergeKey)?.merge, merge);
  assert.ok(calls.includes("delivery-review-pass"));
  assert.ok(calls.indexOf("delivery-review-pass") < calls.indexOf("auto-merge-reserved"));
  assert.equal(calls.filter(call => call === "merge").length, 1);
});

test("AC1 后台同步保留意图、合并一次并回读合并提交", async () => {
  const { start, calls, rows } = fixture();
  const workbench = start();
  await workbench.recordReview();
  await workbench.sync();
  await workbench.sync();
  assert.deepEqual(calls, ["poll", "find", "checks", "find", "auto-merge-reserved", "auto-merge-submitting",
    "merge", "auto-merge-acknowledged", "find", "auto-merge-confirmed", "poll"]);
  const result = rows.get(mergeKey);
  assert.equal(result?.kind === "intent" && result.merge, merge);
});

test("AC2 必需检查失败或待检、头提交变化、单项评审、过期回执、草稿和未知规则均不写入 GitHub", async t => {
  const cases: Record<string, (input: ReturnType<typeof fixture>) => void> = {
    "检查失败": ({ controls }) => { controls.checks = "failed"; },
    "检查待检": ({ controls }) => { controls.checks = "pending"; },
    "头提交变化": ({ controls }) => { controls.pull.head = "e".repeat(40); },
    "目标分支变化": ({ controls }) => { controls.pull.baseName = "release"; },
    "单项评审": ({ receipts }) => { delete receipts.review.requirements; },
    "外部证据版本变化": ({ receipts }) => { receipts.version = "new-version"; },
    "过期回执": ({ receipts }) => {
      const expired = new Date(0).toISOString();
      receipts.review.key.verification = { digest: "f".repeat(64), integration: baseHead, observedAt: expired, expiresAt: expired };
    },
    "草稿": ({ controls }) => { controls.pull.draft = true; },
    "未知规则": ({ controls }) => { controls.checks = "unknown"; },
    "未受保护": ({ controls }) => { controls.checks = "unprotected"; },
  };
  for (const [name, arrange] of Object.entries(cases)) {
    await t.test(name, async () => {
      const input = fixture();
      const workbench = input.start();
      if (name === "外部证据版本变化") {
        await workbench.recordReview();
        arrange(input);
      } else {
        arrange(input);
        await workbench.recordReview();
      }
      await workbench.sync();
      assert.equal(input.calls.includes("merge"), false);
      assert.equal(input.rows.has(mergeKey), false);
    });
  }
});

test("AC-2 发出合并前工单已关闭则不写入", async () => {
  const { start, calls, controls, rows } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.beforeMerge = () => { controls.issueState = "CLOSED"; };
  await workbench.sync();
  assert.equal(calls.includes("merge"), false);
  assert.equal(rows.get(mergeKey)?.submitted, false);
});

test("AC-2 最后一次读到同一头的 PR 转为草稿时不提交合并", async () => {
  const { start, calls, controls, rows } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.beforeMerge = () => { controls.pull.draft = true; };
  await workbench.sync();
  assert.equal(calls.includes("merge"), false);
  assert.equal(rows.get(mergeKey)?.submitted, false);
});

test("AC-3 GitHub 明确返回未合并时，下次可以重新核对并提交", async () => {
  const { start, calls, controls, rows } = fixture();
  const workbench = start();
  workbench.recordReview();
  controls.rejectMerge = true;
  await workbench.sync();
  assert.equal(rows.get(mergeKey)?.submitted, false);
  controls.rejectMerge = false;
  await workbench.sync();
  assert.equal(calls.filter(call => call === "merge").length, 2);
  assert.equal(rows.get(mergeKey)?.merge, merge);
});
