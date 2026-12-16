import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { DeliveryTracker, IssuePull } from "../../../src/connections/issue-tracker.mts";
import type { DeliveryReviewer } from "../../../src/planning/delivery-review.mts";
import { createGitHubDeliveryReviewer } from "../../../src/workbench/issue/pull-review.mts";
import { createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { loadTrustedVerifications } from "../../../src/workbench/trusted-verification.mts";
import { scope, fixture, mockReview, replayBundle } from "./fixtures.mts";

test("旧包不阻塞新提交的正常复核，复核中材料变化不能保存旧通过结果", async t => {
  const f = await fixture(t), config = await f.write();
  const bundle = loadTrustedVerifications(config, f.root, () => f.now);
  const reviewer = createGitHubDeliveryReviewer(f.root, () => scope, mockReview, { repo: "a/b", bundle });
  assert.ok(f.claim.pull);
  const pull = { ...f.claim.pull, head: f.integration };
  const changed = { ...f.claim, pull };
  const tracker: DeliveryTracker = { ...f.tracker, read: async () => ({ ...await f.tracker.read(7), pulls: [pull] }),
    delivery: { ...f.tracker.delivery, find: async () => pull } };
  const receipt = await reviewer(changed, tracker, tracker.delivery, new AbortController().signal);
  assert.equal(receipt?.status, "block");
  assert.equal(receipt?.key.head, f.integration);
  assert.equal(receipt?.key.verification, undefined);
  const duringReview = createGitHubDeliveryReviewer(f.root, () => scope, async (axis, packet, signal) => {
    if (axis === "implementation") await writeFile(join(f.root, "evidence/observations.txt"), "changed during review");
    return mockReview(axis, packet, signal);
  }, { repo: "a/b", bundle });
  assert.equal(await duringReview(f.claim, f.tracker, f.tracker.delivery, new AbortController().signal), undefined);
});

test("[AC-3] [Issue #535] 复核期间材料变化、到期或换头均使已送审的同头回放失效", async t => {
  const f = await fixture(t);
  const bundle = replayBundle(f.bundle);
  const config = await f.write(bundle);
  const path = join(f.root, "evidence/observations.txt");
  const original = f.claim.pull;
  assert.ok(original);
  for (const scenario of ["materials", "expiry", "head"] as const) {
    let now = f.now;
    let pull: IssuePull = original;
    const axes: string[] = [];
    await writeFile(path, "RAW_FILE_FIXTURE_NEVER_SENT");
    const trusted = loadTrustedVerifications(config, f.root, () => now);
    const review = createGitHubDeliveryReviewer(f.root, () => scope, async (axis, packet, signal) => {
      axes.push(axis);
      assert.equal(packet.key.verification?.digest, config.sha256);
      if (axis === "implementation") {
        if (scenario === "materials") await writeFile(path, "回放核验后被替换");
        if (scenario === "expiry") now = Date.parse(bundle.expiresAt);
        if (scenario === "head") pull = { ...original, head: f.integration };
      }
      return mockReview(axis, packet, signal);
    }, { repo: "a/b", bundle: trusted, now: () => now });
    const tracker = { ...f.tracker, read: async (number: number) => ({ ...await f.tracker.read(number), pulls: [pull] }) };
    const remote = { ...tracker.delivery, find: async () => pull };
    assert.equal(await review(f.claim, tracker, remote, new AbortController().signal), undefined, scenario);
    assert.ok(axes.includes("implementation"));
    if (scenario === "expiry") assert.deepEqual(axes, ["implementation"]);
    assert.equal(trusted.observe("a/b", { ...f.claim, pull }, scope, true)?.evidence, undefined, scenario);
  }
});

test("[AC-3] [Issue #535] 差异读取期间换头不送审，重试或纠正前失效不再发送", async t => {
  const f = await fixture(t);
  const bundle = replayBundle(f.bundle);
  const config = await f.write(bundle);
  const original = f.claim.pull;
  assert.ok(original);
  for (const scenario of ["head", "retry", "correction"] as const) {
    let now = f.now;
    let pull: IssuePull = original;
    const remote = { ...f.tracker.delivery, find: async () => pull,
      reviewChanges: async () => {
        if (scenario === "head") pull = { ...original, head: f.integration };
        return { mergeBase: f.head, files: [{ path: "src/device.mts", diff: "+guarded" }] };
      } };
    const calls = new Set<string>();
    const review = createGitHubDeliveryReviewer(f.root, () => scope, async (axis, packet, signal) => {
      if (calls.has(axis)) calls.add("重复发送");
      calls.add(axis);
      const raw = await mockReview(axis, packet, signal);
      if (scenario === "retry" && axis === "implementation") {
        now = Date.parse(bundle.expiresAt);
        return "{";
      }
      if (scenario === "correction" && axis === "requirements") {
        await writeFile(join(f.root, "evidence/observations.txt"), "已更换");
        return raw?.replace("夹具观测", "不存在的引文");
      }
      return raw;
    }, { repo: "a/b", configs: config, now: () => now });
    assert.equal(await review(f.claim, f.tracker, remote, new AbortController().signal), undefined);
    assert.equal(calls.size, scenario === "head" ? 0 : 2);
  }
});

async function checkVerificationExpiry(t: TestContext, source: "configs" | "bundle") {
  const f = await fixture(t);
  let stored = f.claim, calls = 0, now = f.now;
  let wallNow = f.now;
  t.mock.method(Date, "now", () => wallNow);
  const clock = () => now;
  const run: DeliveryReviewer = (axis, packet, signal) => { calls++; return mockReview(axis, packet, signal); };
  for (const generation of [0, 1, 2]) {
    const config = generation ? await f.write({ ...f.bundle, results: f.bundle.results.map(row => ({ ...row,
      outcome: generation === 1 ? "partial" : "pass", facts: `${row.facts}，版本 ${generation}` })) }) : undefined;
    const bundle = config && source === "bundle" ? loadTrustedVerifications(config, f.root, clock) : undefined;
    const reviewer = createGitHubDeliveryReviewer(f.root, () => scope, run, bundle
      ? { repo: "a/b", bundle, now: clock }
      : config ? { repo: "a/b", configs: config, now: clock } : undefined);
    const build = () => createIssueDispatch(f.tracker, { load: () => [stored], save(_id, value) { stored = value; return true; } },
      async () => assert.fail(), () => true, 1, new Map(), { specs: new Map(), conversation: true, pollMs: 60_000, prepare: async () => assert.fail(),
        review: reviewer, reviewScopeCurrent: () => true });
    let dispatch = build();
    try {
      await dispatch.refresh();
      for (let n = 0; n < 100 && stored.deliveryReviews?.length !== generation + 1; n++) await delay(10);
      assert.equal(stored.deliveryReviews?.length, generation + 1);
      assert.equal(stored.deliveryReviews?.at(-1)?.receipt.status, generation === 2 ? "pass" : "block");
      assert.equal(new Set(stored.deliveryReviews?.map(row => row.receipt.packetId)).size, generation + 1);
      await dispatch.refresh(); await dispatch.close();
      dispatch = build(); await dispatch.refresh();
      assert.equal(calls, (generation + 1) * 2);
      const history = dispatch.reviewStatus("flow", "member")[0]?.reviews;
      assert.equal(history?.filter(row => row.current).length, 1);
      assert.equal(history?.at(-1)?.current, true);
      if (generation === 2 && config) {
        const expiry = Date.parse(f.bundle.expiresAt);
        const status = () => dispatch.reviewStatus("flow", "member")[0];
        const proofRow = () => status()?.reviews.find(row => row.key.verification?.digest === config.sha256);
        if (bundle) {
          const legacyReviewer = createGitHubDeliveryReviewer(f.root, () => scope, run, { repo: "a/b", bundle });
          const { createIssueDeliveryReviews } = await import("../../../src/workbench/issue/reviews.mts");
          const legacy = createIssueDeliveryReviews({
            claims: new Map([[stored.number, stored]]), delivery: { review: legacyReviewer, reviewScopeCurrent: () => true },
            repo: f.tracker.repo, signal: new AbortController().signal, maxActive: 1, connectionFor: () => f.tracker,
            save: () => assert.fail(), log: () => true, permits: () => true, syncDelivery: async () => assert.fail(),
          });
          wallNow = expiry + 1;
          try {
            assert.equal(legacy.currentDeliveryReview(stored)?.key.verification?.digest, config.sha256);
            const current = legacy.reviewStatus("flow", "member")[0]?.reviews.find(row => row.current);
            assert.equal(current?.key.verification?.digest, config.sha256);
            assert.equal(current?.verificationExpired, undefined);
            assert.equal(calls, 6);
          } finally { wallNow = f.now; }
        }
        for (const offset of [-1, 0, 1]) {
          now = expiry + offset;
          assert.equal(status()?.head, f.head);
          assert.equal(proofRow()?.key.head, f.head);
          assert.equal(proofRow()?.current, offset < 0);
          assert.equal(proofRow()?.verificationExpired, offset < 0 ? undefined : true);
          assert.equal(status()?.verificationInactive, offset < 0 ? undefined : true);

          const expectedCount = offset < 0 ? 3 : 4;
          await dispatch.refresh();
          for (let n = 0; n < 100 && stored.deliveryReviews?.length !== expectedCount; n++) await delay(10);
          const active = status()?.reviews.find(row => row.current);
          assert.ok(active);
          assert.equal(active.status, offset < 0 ? "pass" : "block");
          assert.equal(active.key.verification?.digest, offset < 0 ? config.sha256 : undefined);
          await dispatch.refresh();
          assert.equal(stored.deliveryReviews?.length, expectedCount);
          assert.equal(status()?.reviews.find(row => row.current)?.packetId, active.packetId);
          assert.equal(calls, offset < 0 ? 6 : 8);
        }

        now = expiry - 1;
        assert.equal(proofRow()?.current, true);
        await writeFile(join(f.root, "evidence/observations.txt"), "同一提交的证明材料被篡改");
        assert.equal(proofRow()?.current, false);
        assert.equal(proofRow()?.verificationExpired, undefined);
        assert.equal(status()?.verificationInactive, true);
        await dispatch.refresh();
        await dispatch.refresh();
        assert.equal(stored.deliveryReviews?.length, 4);
        assert.equal(calls, 8);
        assert.equal(status()?.reviews.find(row => row.current)?.status, "block");
        assert.deepEqual(dispatch.reviewStatus("flow", "other"), []);
      }
    } finally { await dispatch.close(); }
  }
}

for (const source of ["configs", "bundle"] as const) {
  test(`[AC-2] [Issue #383] ${source} 接入按有效期停用证明并复用回执，区分材料篡改`,
    t => checkVerificationExpiry(t, source));
}
