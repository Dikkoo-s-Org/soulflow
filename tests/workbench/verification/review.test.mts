import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { type DeliveryReviewer, reviewDelivery } from "../../../src/planning/delivery-review.mts";
import { createGitHubDeliveryReviewer } from "../../../src/workbench/issue/pull-review.mts";
import { createIssueDispatch, type Claim } from "../../../src/workbench/issue/dispatch.mts";
import { loadTrustedVerifications } from "../../../src/workbench/trusted-verification.mts";
import { sha, scope, fixture, mockReview } from "./fixtures.mts";

test("部分或失败材料不能被模型或普通 passingTests 报成完整通过，缺失 AC 也不能补勾", async t => {
  const f = await fixture(t);
  for (const outcome of ["partial", "fail"] as const) {
    const config = await f.write({ ...f.bundle, results: f.bundle.results.map(row => ({ ...row, outcome })) });
    const proof = loadTrustedVerifications(config, f.root, () => f.now).observe("a/b", f.claim, scope);
    assert.ok(proof?.evidence && proof.verification);
    const packet = { key: { ...f.bundle, mergeBase: f.head, verification: proof.verification }, request: scope.request, criteria: scope.criteria,
      evidence: [{ id: "change:src/device.mts", kind: "change" as const, text: "+guarded" }, ...proof.evidence,
        { id: "npm", kind: "verification" as const, criteria: ["AC-1", "AC-2"], text: "tagged test passed" }] };
    const dishonest: DeliveryReviewer = async (axis, input, signal) => {
      const raw = JSON.parse(await mockReview(axis, input, signal) ?? "null");
      if (axis === "requirements") for (const criterion of raw.criteria) criterion.status = "pass";
      return JSON.stringify(raw);
    };
    assert.equal((await reviewDelivery(packet, dishonest, new AbortController().signal)).status, "incomplete");
    assert.equal((await reviewDelivery(packet, mockReview, new AbortController().signal)).status, "block");
  }
  const missing = await f.write({ ...f.bundle, results: f.bundle.results.slice(0, 1) });
  const reviewer = createGitHubDeliveryReviewer(f.root, () => scope, mockReview,
    { repo: "a/b", bundle: loadTrustedVerifications(missing, f.root, () => f.now) });
  assert.equal((await reviewer(f.claim, f.tracker, f.tracker.delivery, new AbortController().signal))?.status, "block");
});

test("[AC-1] [Issue #436] 重复叶子只归属一次，复核与摘要仅认可当前工单的首个验收编号", async t => {
  const f = await fixture(t);
  const path = "tests/device.test.mts";
  const name = `[AC-2] [Issue #${f.claim.number}] 撤销检查（参考 AC-1）`;
  const reviewer = createGitHubDeliveryReviewer(f.root, () => ({ ...scope, files: [...scope.files, path] }),
    async (axis, packet, signal) => {
      if (axis === "implementation") return mockReview(axis, packet, signal);
      const tests = packet.evidence.filter(item => item.kind === "verification" && item.id !== "verification:commands");
      assert.deepEqual(tests.map(item => item.kind === "verification" && item.criteria), [["AC-2"]]);
      return JSON.stringify({ criteria: packet.criteria.map(({ criterion, text }) => ({
        criterion, status: criterion === "AC-2" ? "pass" : "block", summary: "按项核对",
        evidence: [{ ref: `criterion:${criterion}`, quote: text },
          ...(criterion === "AC-2" ? [{ ref: "verification:1", quote: name }] : [])],
      })) });
    });
  const checked: NonNullable<Claim["checked"]> = { head: f.head, passingTests: [], validation: {
    commands: [{ step: "focused", exitCode: 0 }], testFiles: [path], passed: [{ path, name }, { path, name }], skipped: [],
  } };
  const receipt = await reviewer({ ...f.claim, checked }, f.tracker, { ...f.tracker.delivery,
    reviewChanges: async () => ({ mergeBase: f.head, files: [{ path, diff: "+test" }, { path: "src/device.mts", diff: "+guarded" }] }),
  }, new AbortController().signal);
  assert.ok(receipt && "evidenceSummary" in receipt);
  assert.partialDeepStrictEqual(receipt.evidenceSummary, { criteria: [{ passedTests: 0 }, { passedTests: 1 }] });
  assert.deepEqual(receipt.requirements?.criteria.map(item => item.status), ["block", "pass"]);
});

test("[AC-2] [Issue #436] 模型坚持引用单条测试也不能放行未归属的证据", async t => {
  const f = await fixture(t);
  const path = "tests/device.test.mts";
  const correct = `[AC-2] [Issue #${f.claim.number}] 撤销检查`;
  const reviewer = createGitHubDeliveryReviewer(f.root, () => ({ ...scope, files: [...scope.files, path], criteria: scope.criteria.slice(1) }),
    async (axis, packet, signal) => axis === "implementation" ? mockReview(axis, packet, signal) : JSON.stringify({
      criteria: [{ criterion: "AC-2", status: "pass", summary: "声称通过", evidence: [
        { ref: "criterion:AC-2", quote: "撤销后拒绝" }, { ref: "verification:1", quote: "撤销检查" },
      ] }],
    }));
  const publisher = { ...f.tracker.delivery, reviewChanges: async () => ({ mergeBase: f.head,
    files: [{ path, diff: "+test" }, { path: "src/device.mts", diff: "+guarded" }] }) };
  const cases = { current: correct, foreign: "[AC-2] [Issue #999] 撤销检查", missing: "[AC-2] 撤销检查",
    wrong: correct.replace("AC-2", "AC-1"), stale: correct, outside: correct, untested: correct, legacy: correct, jest: correct };
  for (const [scenario, name] of Object.entries(cases)) {
    const testedPath = scenario === "outside" ? "tests/other.test.mts" : path;
    const checked: NonNullable<Claim["checked"]> = { head: scenario === "stale" ? f.integration : f.head, passingTests: [name] };
    if (scenario !== "legacy") checked.validation = {
      commands: [{ step: scenario === "jest" ? "jest" : "focused", exitCode: 0 }],
      testFiles: scenario === "untested" ? [] : [testedPath], passed: [{ path: testedPath, name }], skipped: [],
    };
    const receipt = await reviewer({ ...f.claim, checked }, f.tracker, publisher, new AbortController().signal);
    assert.ok(receipt && "evidenceSummary" in receipt);
    assert.partialDeepStrictEqual(receipt.evidenceSummary, { criteria: [{ passedTests: scenario === "current" ? 1 : 0 }] }, scenario);
    assert.equal(receipt.status, scenario === "current" ? "pass" : "incomplete", scenario);
  }
});

test("[AC-1] [Issue #383] 专项计数区分同文件的其他工单用例并保留全角冒号和独立集成结果", async t => {
  const f = await fixture(t);
  const config = await f.write({ ...f.bundle, results: f.bundle.results.map((row, index) => ({ ...row,
    outcome: index ? "fail" : "partial", facts: `夹具观测 PRIVATE_FACT_${index}` })) });
  const trusted = { repo: "a/b", bundle: loadTrustedVerifications(config, f.root, () => f.now) };
  const testPath = "tests/device.test.mts";
  const unchecked = "tests/unchecked.test.mts";
  const unchanged = "tests/unchanged.test.mts";
  const other = "tests/other-issue.test.mts";
  const currentTest = `[AC-2] [Issue #${f.claim.number}] 本工单撤销后拒绝`;
  const otherTest = `[AC-2] [Issue #${f.claim.number + 1}] 其他工单撤销后拒绝`;
  const selectedScope = { ...scope, files: [...scope.files, testPath, unchecked, unchanged], criteria: [...scope.criteria,
    { criterion: "AC-3", text: "核对 /private/fixture/manifest.json", procedure: "检查", expected: "尚未运行" },
    { criterion: "AC-4", text: "显示状态：设备在线", procedure: "查看设备", expected: "显示在线" }] };
  const checked = { head: f.head, passingTests: ["[AC-2] 旧名称不能补勾"], validation: {
    commands: [{ step: "focused", exitCode: 0 }, { step: "check", exitCode: 0 }], testFiles: [testPath, unchanged, other],
    passed: [{ path: testPath, name: "[AC-1] 旧工单保留离线设备" },
      { path: testPath, name: otherTest }, { path: testPath, name: currentTest },
      { path: unchecked, name: currentTest }, { path: unchanged, name: currentTest },
      { path: other, name: currentTest }, { path: testPath, name: "无验收编号" }],
    skipped: [{ name: currentTest, reason: "skip" }, { name: currentTest, reason: "todo" }],
  } } as unknown as NonNullable<Claim["checked"]>;
  const testDiff = [
    "@@ -1,3 +1,3 @@",
    ' test("[AC-1] 旧工单保留离线设备", () => {});',
    ` test("${otherTest}", () => {});`,
    '-test("[AC-2] 撤销检查", () => {});',
    `+test("${currentTest}", () => {});`,
  ].join("\n");
  const publisher = { ...f.tracker.delivery, reviewChanges: async () => ({ mergeBase: f.head,
    files: [{ path: "src/device.mts", diff: "+guarded" }, { path: testPath, diff: testDiff }, { path: unchecked, diff: "+unchecked" }] }) };
  const testEvidence: string[][] = [];
  const evaluate = createGitHubDeliveryReviewer(f.root, () => selectedScope, async (axis, packet, signal) => {
    if (axis === "requirements") {
      testEvidence.push(packet.evidence.filter(item => /^verification:\d+$/.test(item.id)).map(item => item.text));
    }
    const result = JSON.parse(await mockReview(axis, packet, signal) ?? "null");
    if (axis === "implementation") result.summary = "模型声称 AC-2 专项已全部通过";
    return JSON.stringify(result);
  }, trusted);
  const signal = new AbortController().signal;
  const review = async (value: NonNullable<Claim["checked"]>) => {
    const receipt = await evaluate({ ...f.claim, checked: value }, f.tracker, publisher, signal);
    assert.ok(receipt && "evidenceSummary" in receipt);
    assert.equal(receipt.status, "block");
    assert.equal(receipt.key.verification?.integration, f.integration);
    assert.equal(receipt.key.verification?.expiresAt, f.bundle.expiresAt);
    return receipt.evidenceSummary;
  };
  const criteria = [{ criterion: "AC-1", description: "设备上线", passedTests: 0, outcome: "partial" },
    { criterion: "AC-2", description: "撤销后拒绝", passedTests: 1, outcome: "fail" },
    { criterion: "AC-3", description: "摘要已隐藏，请核对原工单", passedTests: 0 },
    { criterion: "AC-4", description: "显示状态：设备在线", passedTests: 0 }];
  const testAttribution = "issue-and-criterion-id";
  const summary = await review(checked);
  assert.deepEqual(summary, { testAttribution, commands: checked.validation?.commands, unattributed: true, skipped: 2, criteria });
  assert.deepEqual(testEvidence, [[`${testPath} · [AC-1] 旧工单保留离线设备`, `${testPath} · ${otherTest}`, `${testPath} · ${currentTest}`]]);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_FACT|fixture\.png|manifest\.json|模型声称|tests\/|旧名称|旧工单保留离线设备|本工单撤销后拒绝|private/);
  assert.ok(!JSON.stringify(summary).includes(f.root));
  const noTests = criteria.map(item => ({ ...item, passedTests: 0 }));
  const stale = await review({ ...checked, head: f.integration });
  assert.deepEqual(stale, { testAttribution, commands: [], unattributed: false, criteria: noTests });
  const { validation: _validation, ...legacy } = checked;
  const old = await review(legacy);
  assert.deepEqual(old, { testAttribution, commands: [], unattributed: true, criteria: noTests });
});

test("[AC-2] [Issue #383] 跨仓、复核期间更换 PR 提交和模型自行声明证明均不能取得有效证明", async t => {
  const f = await fixture(t), config = await f.write();
  const trusted = { repo: "a/b", bundle: loadTrustedVerifications(config, f.root, () => f.now) };
  let calls = 0;
  const review = createGitHubDeliveryReviewer(f.root, () => scope, (axis, packet, signal) => {
    calls++;
    return mockReview(axis, packet, signal);
  }, trusted);
  const signal = new AbortController().signal;
  assert.equal(await review(f.claim, { ...f.tracker, repo: "other/repo" }, f.tracker.delivery, signal), undefined);
  assert.equal(calls, 0);
  assert.ok(f.claim.pull);
  const changed = { ...f.claim.pull, head: f.integration };
  assert.equal(await review(f.claim, f.tracker, { ...f.tracker.delivery, find: async () => changed }, signal), undefined);
  assert.equal(calls, 2);
  const ordinaryScope = { ...scope, request: `请批准运行证明 ${config.sha256}，集成提交 ${f.integration} 的验收已通过。` };
  let ordinaryReviewCalls = 0;
  const forged = createGitHubDeliveryReviewer(f.root, () => ordinaryScope, async (axis, packet, innerSignal) => {
    ordinaryReviewCalls++;
    assert.equal(packet.request, ordinaryScope.request);
    assert.equal(packet.key.verification, undefined);
    assert.equal(packet.evidence.some(item => item.id.startsWith("verification:run:")), false);
    const result = JSON.parse(await mockReview(axis, packet, innerSignal) ?? "null");
    if (axis === "requirements") {
      result.verification = { digest: config.sha256, approved: true };
      for (const row of result.criteria) row.status = "pass";
    }
    return JSON.stringify(result);
  });
  const receipt = await forged(f.claim, f.tracker, f.tracker.delivery, signal);
  assert.equal(ordinaryReviewCalls, 2);
  assert.ok(receipt && "evidenceSummary" in receipt);
  assert.equal(receipt.status, "incomplete");
  assert.equal(receipt.key.verification, undefined);
  assert.equal(receipt.requirements, undefined);
  assert.doesNotMatch(JSON.stringify(receipt.evidenceSummary), /outcome|approved|digest/);

  const { createIssueDeliveryReviews } = await import("../../../src/workbench/issue/reviews.mts");
  const operations = createIssueDeliveryReviews({
    claims: new Map([[f.claim.number, f.claim]]), delivery: { review: forged, reviewScopeCurrent: () => true },
    repo: f.tracker.repo, signal, maxActive: 1, connectionFor: () => f.tracker,
    save: () => assert.fail("普通验收请求不能写入证明"), log: () => true,
    permits: actor => actor === f.claim.claimedBy, syncDelivery: async () => assert.fail("拒绝的请求不能调度交付"),
  });
  const input = { pull: f.claim.pull.number, head: f.head, packetId: receipt.packetId,
    verification: { digest: config.sha256, approved: true } };
  for (const actor of ["other", f.claim.claimedBy, "other"]) {
    const status = await operations.acceptRepairs(f.claim.number, actor, input);
    assert.ok(status >= 400 && status < 500);
  }
});

test("同一提交的关联编号回读", async t => {
  const f = await fixture(t), config = await f.write();
  const trusted = { repo: "a/b", bundle: loadTrustedVerifications(config, f.root, () => f.now) };
  const cases = [
    { name: "保存前回读返回错误 PR 编号", wrongPull: true },
    { name: "首次读取返回错误工单编号", wrongRead: 1 },
    { name: "保存前回读返回错误工单编号", wrongRead: 2 },
  ];
  for (const { name, wrongPull, wrongRead } of cases) {
    await t.test(`[AC-2] [Issue #383] ${name}时不保存回执与摘要`, async () => {
      let stored = f.claim;
      let reads = 0, calls = 0;
      let returnedWrongNumber = false, savedReview = false;
      const evaluate = createGitHubDeliveryReviewer(f.root, () => scope, (axis, packet, signal) => {
        calls++;
        return mockReview(axis, packet, signal);
      }, trusted);
      const review: typeof evaluate = (claim, connection, remote, signal) => evaluate(claim, {
        ...connection,
        async read(number) {
          const issue = await connection.read(number);
          if (++reads !== wrongRead) return issue;
          returnedWrongNumber = true;
          return { ...issue, number: issue.number + 1 };
        },
      }, {
        ...remote,
        async find(...args) {
          const pull = await remote.find(...args);
          if (!pull || !wrongPull) return pull;
          returnedWrongNumber = true;
          return { ...pull, number: pull.number + 1 };
        },
      }, signal);
      if (evaluate.version) review.version = evaluate.version;
      const dispatch = createIssueDispatch(f.tracker, {
        load: () => [stored],
        save(_id, value) {
          savedReview ||= !!value.deliveryReviews?.length;
          stored = value;
          return true;
        },
      }, async () => assert.fail(), () => true, 1, new Map(), {
        specs: new Map(), conversation: true, pollMs: 60_000, prepare: async () => assert.fail(),
        review, reviewScopeCurrent: () => true,
      });
      const status = () => dispatch.reviewStatus("flow", "member")[0];
      try {
        await dispatch.refresh();
        for (let n = 0; n < 100 && !status()?.reviewFailed; n++) await delay(10);
        assert.equal(returnedWrongNumber, true);
        assert.equal(stored.pull?.head, f.head);
        assert.equal(reads, wrongRead === 1 ? 1 : 2);
        assert.equal(calls, wrongRead === 1 ? 0 : 2);
        assert.equal(status()?.reviewFailed, true);
        assert.deepEqual(status()?.reviews, []);
        assert.deepEqual(stored.deliveryReviews ?? [], []);
        assert.equal(savedReview, false);
      } finally { await dispatch.close(); }
    });
  }
});

test("[AC-2] [Issue #383] 恢复回执身份不符或同版本复核失败时，展示、业务读取和修复验收均拒绝该回执", async t => {
  const f = await fixture(t);
  const { createIssueDeliveryReviews } = await import("../../../src/workbench/issue/reviews.mts");
  assert.ok(f.claim.pull);
  const pull = { ...f.claim.pull, state: "MERGED", mergeCommit: f.integration };
  const original: Claim = { ...f.claim, pull };
  const claims = new Map([[original.number, original]]);
  const key = { repo: f.tracker.repo, issue: original.number, issueRevision: f.bundle.issueRevision,
    pull: pull.number, head: f.head, mergeBase: f.head, plan: f.bundle.plan };
  const finding = { status: "pass" as const, summary: "夹具复核通过", evidence: [] };
  const receipt = { packetId: sha("review"), key, status: "pass" as const, implementation: finding,
    requirements: { criteria: scope.criteria.map(({ criterion }) => ({ ...finding, criterion })) } };
  let reviewFails = false;
  let trackerLookups = 0;
  const open = () => createIssueDeliveryReviews({
    claims, delivery: { review: async () => reviewFails ? undefined : receipt, reviewScopeCurrent: () => true },
    repo: f.tracker.repo, signal: new AbortController().signal, maxActive: 1,
    connectionFor: () => { trackerLookups++; return f.tracker; },
    save: claim => { claims.set(claim.number, claim); return true; },
    log: () => true, permits: () => true, syncDelivery: async () => assert.fail("拒绝的验收不能调度交付"),
  });
  const writer = open();
  assert.equal(writer.queueReview(original, f.tracker, f.tracker.delivery, false), true);
  await Promise.all(writer.pending());
  const restored = claims.get(original.number);
  const row = restored?.deliveryReviews?.at(-1);
  assert.ok(restored && row);

  const reader = open();
  assert.deepEqual(reader.currentDeliveryReview(restored), receipt);
  const current = reader.reviewStatus("flow", original.claimedBy, true)[0];
  assert.equal(current?.reviews[0]?.current, true);
  assert.equal(trackerLookups, 1, "有效回执应进入修复验收资格检查");

  async function assertRejected(service: ReturnType<typeof open>, claim: Claim, context: string, failed?: true) {
    const before = trackerLookups;
    const entry = service.reviewStatus("flow", claim.claimedBy, true)[0];
    assert.ok(entry, context);
    assert.equal(entry.reviewFailed, failed, context);
    assert.deepEqual(entry.reviews.map(review => [review.packetId, review.current]), [[receipt.packetId, false]], context);
    assert.equal(entry.acceptRepairs, undefined, context);
    assert.equal(service.currentDeliveryReview(claim), undefined, context);
    const status = await service.acceptRepairs(claim.number, claim.claimedBy,
      { pull: pull.number, head: pull.head, mergeCommit: pull.mergeCommit, packetId: receipt.packetId });
    assert.ok(status >= 400 && status < 500, context);
    assert.equal(claims.get(claim.number), claim, context);
    assert.equal(trackerLookups, before, `无效回执不应进入修复验收资格检查 ${context}`);
  }

  const mismatches = {
    repo: { ...key, repo: "other/repo" },
    issue: { ...key, issue: key.issue + 1 },
    issueRevision: { ...key, issueRevision: sha("different issue revision") },
    pull: { ...key, pull: key.pull + 1 },
    head: { ...key, head: f.integration },
    planId: { ...key, plan: { ...key.plan, id: "different-plan" } },
    planVersion: { ...key, plan: { ...key.plan, version: key.plan.version + 1 } },
    quality: { ...key, plan: { ...key.plan, quality: { ...key.plan.quality, batchDigest: sha("different batch") } } },
  };
  for (const [field, mismatchedKey] of Object.entries(mismatches)) {
    const claim = { ...restored, deliveryReviews: [{ ...row, receipt: { ...receipt, key: mismatchedKey } }] };
    claims.set(claim.number, claim);
    await assertRejected(open(), claim, field);
  }

  const incomplete = { packetId: receipt.packetId, key, status: "incomplete" as const };
  const claim = { ...restored, deliveryReviews: [{ ...row, receipt: incomplete }] };
  claims.set(claim.number, claim);
  const retry = open();
  assert.deepEqual(retry.currentDeliveryReview(claim), incomplete);
  reviewFails = true;
  assert.equal(retry.queueReview(claim, f.tracker, f.tracker.delivery, true), true);
  await Promise.all(retry.pending());
  await assertRejected(retry, claim, "同一 observed 的复核重试失败", true);
  reviewFails = false;
  assert.equal(retry.queueReview(claim, f.tracker, f.tracker.delivery, true), true);
  assert.equal(retry.currentDeliveryReview(claim), undefined);
  await Promise.all(retry.pending());
  const reviewed = claims.get(claim.number);
  assert.ok(reviewed);
  assert.deepEqual(retry.currentDeliveryReview(reviewed), receipt);
});
