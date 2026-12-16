import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { DeliveryTracker } from "../../../src/connections/issue-tracker.mts";
import { createGitHubDeliveryReviewer } from "../../../src/workbench/issue/pull-review.mts";
import { createIssueDispatch, type Claim } from "../../../src/workbench/issue/dispatch.mts";
import { scope, fixture, mockReview, replayBundle } from "./fixtures.mts";
import { createIssueDeliveryReviews } from "../../../src/workbench/issue/reviews.mts";

test("[AC-3] [Issue #436] 旧通过只留历史，开放任务补审一次，已合并任务和旧阻塞不重跑", async t => {
  const f = await fixture(t);
  const { pull, number } = f.claim;
  assert.ok(pull);
  const config = await f.write();
  const tracker: DeliveryTracker = { ...f.tracker, repairIssues: {
    comment: async () => assert.fail(), commentsWithMarker: async () => [], close: async () => assert.fail(),
    containsCommit: async () => assert.fail(),
  } };
  const claims = new Map([[number, f.claim]]);
  let calls = 0;
  const open = () => createIssueDeliveryReviews({
    claims, repo: f.tracker.repo, signal: new AbortController().signal, maxActive: 1,
    delivery: { reviewScopeCurrent: () => true, review: createGitHubDeliveryReviewer(f.root, () => scope, (...args) => {
      calls++;
      return mockReview(...args);
    }, { repo: f.tracker.repo, configs: [config], now: () => f.now }) },
    connectionFor: () => tracker, log: () => true, permits: () => true, syncDelivery: async () => assert.fail(),
    save: claim => { claims.set(number, structuredClone(claim)); return true; },
  });
  async function poll(claim: Claim, retry = true) {
    claims.set(number, structuredClone(claim));
    const service = open();
    service.queueReview(claim, tracker, tracker.delivery, retry);
    await Promise.all(service.pending());
    const saved = claims.get(number);
    assert.ok(saved);
    return saved;
  }
  const fresh = await poll(f.claim);
  const row = fresh.deliveryReviews?.[0];
  assert.ok(row && row.receipt.status === "pass");
  const legacy = { observed: row.observed, receipt: row.receipt };
  const historical: Claim = { ...fresh, deliveryReviews: [legacy] };
  const merged = await poll({ ...historical, pull: { ...pull, state: "MERGED", mergeCommit: f.integration } });
  assert.equal(open().currentDeliveryReview(merged), undefined);
  const summary = open().reviewStatus("flow", "member", true)[0];
  assert.deepEqual(summary?.reviews.map(item => [item.status, item.current]), [["pass", false]]);
  assert.equal(summary?.acceptRepairs, undefined);
  await poll({ ...historical, state: "CLOSED" });
  const blocked = await poll({ ...historical, deliveryReviews: [{ ...legacy, receipt: { ...row.receipt, status: "block" } }] });
  assert.equal(open().currentDeliveryReview(blocked)?.status, "block");
  assert.equal(calls, 2);
  const reopened = await poll(historical);
  const restored = await poll(reopened);
  assert.equal(calls, 4);
  assert.equal(open().currentDeliveryReview(restored)?.status, "pass");
  assert.deepEqual(open().reviewStatus("flow", "member")[0]?.reviews.map(item => item.current), [false, true]);

  const batch = { id: "repair", actor: "member", flowId: "flow", planId: "plan", version: 1, drafts: [] };
  const pending: Claim = { ...merged, pull: { ...pull, state: "MERGED", ci: "SUCCESS", mergeCommit: f.integration },
    reviewRepairs: [{ id: "repair", head: f.head, decision: "approved", at: 1, issue: 9, completedHead: f.head,
      publication: { batch, root: "repair", pull: pull.number, files: [...scope.files] } }] };
  await poll(pending, false);
  assert.equal(calls, 4);
  assert.equal(open().reviewStatus("flow", "member", true)[0]?.acceptRepairs, undefined);
  const rechecked = await poll(pending);
  await poll(rechecked);
  assert.equal(calls, 6);
  assert.equal(open().reviewStatus("flow", "member", true)[0]?.acceptRepairs?.head, f.head);
});

test("[AC-3] [Issue #535] 同头补证重启复核，两份新结论和旧缺证回执可回读", async t => {
  const f = await fixture(t);
  const config = await f.write(replayBundle(f.bundle));
  let stored = f.claim;
  const calls: { axis: string; digest: string | undefined; facts: string[] }[] = [];
  const open = (withProof: boolean) => {
    const review = createGitHubDeliveryReviewer(f.root, () => scope, (axis, packet, signal) => {
      calls.push({ axis, digest: packet.key.verification?.digest, facts: packet.evidence
        .filter(item => item.id.startsWith("verification:run:")).map(item => item.text) });
      return mockReview(axis, packet, signal);
    }, withProof ? { repo: f.tracker.repo, configs: [config], now: () => f.now } : undefined);
    return createIssueDispatch(f.tracker, {
      load: () => [structuredClone(stored)], save(_id, value) { stored = structuredClone(value); return true; },
    }, async () => assert.fail(), () => true, 1, new Map(), { specs: new Map(), conversation: true, pollMs: 60_000,
      prepare: async () => assert.fail(), review, reviewScopeCurrent: () => true });
  };
  const poll = async (withProof: boolean, length: number) => {
    const dispatch = open(withProof);
    try {
      await dispatch.refresh();
      for (let n = 0; n < 100 && stored.deliveryReviews?.length !== length; n++) await delay(10);
      const reviews = dispatch.reviewStatus("flow", "member")[0]?.reviews;
      assert.equal(reviews?.length, length);
      return reviews;
    } finally { await dispatch.close(); }
  };
  const [blocked] = await poll(false, 1);
  assert.ok(blocked?.current && blocked.status === "block");
  assert.equal(blocked.key.verification, undefined);
  const [old, current] = await poll(true, 2);
  assert.ok(old && current);
  assert.deepEqual(old, { ...blocked, current: false });
  assert.ok(current.current && current.status === "pass");
  assert.equal(current.key.head, blocked.key.head);
  assert.equal(current.key.verification?.digest, config.sha256);
  assert.notEqual(current.packetId, old.packetId);
  assert.equal(current.implementation?.status, "pass");
  assert.deepEqual(current.requirements?.criteria.map(row => row.status), ["pass", "pass"]);
  assert.equal(calls.length, 4);
  const without = calls.filter(call => call.digest === undefined);
  const withProof = calls.filter(call => call.digest === config.sha256);
  assert.deepEqual(without.map(call => call.facts), [[], []]);
  assert.deepEqual(withProof.map(call => call.axis).sort(), ["implementation", "requirements"]);
  assert.equal(withProof[0]?.facts.length, 2);
  assert.deepEqual(withProof[0]?.facts, withProof[1]?.facts);
  assert.deepEqual(await poll(true, 2), [old, current]);
  assert.equal(calls.length, 4);
});

test("[AC-2] [Issue #383] 双包摘要随回执保存恢复，重启或调换顺序不重跑，换版只重跑对应工单", async t => {
  const a = await fixture(t), b = await fixture(t, 17);
  a.git("fetch", "-q", b.root, b.integration);
  const configA = await a.write(), configB = await b.write();
  const stored = new Map([a, b].map(f => [f.claim.number, f.claim]));
  const calls: string[] = [];
  const receipts = (f: typeof a) => stored.get(f.claim.number)?.deliveryReviews ?? [];
  const selected = (number: number) => number === a.claim.number ? a : b;
  const tracker: DeliveryTracker = { ...a.tracker, read: number => selected(number).tracker.read(number),
    delivery: { ...a.tracker.delivery,
      find: (...args) => (args[1] === a.head ? a : b).tracker.delivery.find(...args),
      reviewChanges: async (pull, signal) => {
        const publisher = (pull.head === a.head ? a : b).tracker.delivery;
        assert.ok(publisher.reviewChanges);
        return publisher.reviewChanges(pull, signal);
      } } };
  const build = (configs: [typeof configA, typeof configB]) => {
    const reviewer = createGitHubDeliveryReviewer(a.root, () => scope, (axis, packet, signal) => {
      calls.push(`${packet.key.issue}:${axis}`);
      return mockReview(axis, packet, signal);
    }, { repo: "a/b", configs, now: () => a.now });
    return createIssueDispatch(tracker, { load: () => [...stored.values()].map(value => JSON.parse(JSON.stringify(value)) as Claim),
      save(_id, value) { stored.set(value.number, JSON.parse(JSON.stringify(value)) as Claim); return true; } },
      async () => assert.fail(), () => true, 2, new Map(), { specs: new Map(), conversation: true, pollMs: 60_000,
        prepare: async () => assert.fail(), review: reviewer, reviewScopeCurrent: () => true });
  };
  async function poll(configs: [typeof configA, typeof configB], expectedA: number) {
    const dispatch = build(configs);
    try {
      await dispatch.refresh();
      for (let n = 0; n < 100 && (receipts(a).length !== expectedA || receipts(b).length !== 1); n++) await delay(10);
      await dispatch.refresh();
      assert.equal(receipts(a).length, expectedA);
      assert.equal(receipts(b).length, 1);
      const reviews = dispatch.reviewStatus("flow", "member");
      assert.equal(reviews.length, 2);
      assert.ok(reviews.every(issue => issue.reviews.filter(row => row.current).length === 1));
      assert.deepEqual(dispatch.reviewStatus("flow", "other"), []);
      for (const entry of reviews) {
        const source = selected(entry.number);
        const current = entry.reviews.find(row => row.current);
        assert.ok(current?.evidenceSummary);
        assert.equal(current.key.issue, source.claim.number);
        assert.equal(current.key.head, source.head);
        assert.equal(current.key.verification?.integration, source.integration);
        assert.equal(current.key.verification?.expiresAt, source.bundle.expiresAt);
        assert.equal(entry.issueUrl, source.claim.url);
        assert.deepEqual(current.evidenceSummary.criteria.map(item => [item.criterion, item.passedTests, item.outcome]),
          [["AC-1", 0, "pass"], ["AC-2", 0, "pass"]]);
        assert.equal(entry.reviews.length, source === a ? expectedA : 1);
        assert.ok(entry.reviews.every(row => row.evidenceSummary && row.key.issue === source.claim.number));
        assert.doesNotMatch(JSON.stringify(current.evidenceSummary), /fixture\.png|manifest\.json|夹具观测|RAW_FILE_FIXTURE/);
      }
      const { renderDeliveryReviews } = await import(new URL("../../../src/workbench/public/quality-details.mjs", import.meta.url).href);
      const drafts: string[] = [];
      const node = () => ({ dataset: {}, append() {}, replaceChildren() {},
        set value(text: string) { drafts.push(text); }, addEventListener() { assert.fail("补证不能触发审批"); } });
      renderDeliveryReviews(node(), node, "flow", reviews, () => assert.fail());
      assert.equal(drafts.length, 2);
      for (const [index, entry] of reviews.entries()) {
        const draft = drafts[index];
        const source = selected(entry.number);
        const other = source === a ? b : a;
        assert.ok(draft);
        assert.ok(draft.includes(`Issue #${entry.number} · PR #${entry.pull} · 计划 v1`));
        assert.ok(draft.includes(source.head) && draft.includes(source.integration));
        assert.ok(!draft.includes(other.head) && !draft.includes(other.integration));
        assert.match(draft, /AC-1 · 验收要求摘要 · 设备上线/);
        assert.match(draft, /AC-2 · 验收要求摘要 · 撤销后拒绝/);
        assert.equal(draft.match(/受控集成结果 · 通过/g)?.length, 2);
        assert.doesNotMatch(draft, /fixture\.png|manifest\.json|夹具观测|RAW_FILE_FIXTURE/);
      }
    } finally { await dispatch.close(); }
  }
  await poll([configA, configB], 1);
  const beforeA = receipts(a)[0]?.receipt, beforeB = receipts(b)[0]?.receipt;
  assert.equal(beforeA?.status, "pass");
  assert.equal(beforeB?.status, "pass");
  await poll([configA, configB], 1);
  await poll([configB, configA], 1);
  assert.equal(calls.length, 4);
  const nextA = await a.write({ ...a.bundle, results: a.bundle.results.map(result => ({ ...result, facts: `${result.facts}，新记录` })) });
  await poll([nextA, configB], 2);
  for (const axis of ["implementation", "requirements"]) {
    assert.equal(calls.filter(call => call === `${a.claim.number}:${axis}`).length, 2);
    assert.equal(calls.filter(call => call === `${b.claim.number}:${axis}`).length, 1);
  }
  assert.deepEqual(receipts(a)[0]?.receipt, beforeA);
  assert.deepEqual(receipts(b)[0]?.receipt, beforeB);
  assert.equal(receipts(a)[1]?.receipt.key.verification?.digest, nextA.sha256);
});
