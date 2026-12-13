import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { type DeliveryTracker, issueRevision, type IssueDetail, type IssuePull } from "../../../src/connections/issue-tracker.mts";
import { contentDigest } from "../../../src/execution/code-worker/protocol.mts";
import { IssueDeliveryFailed, } from "../../../src/execution/issue/deliver.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../../../src/workbench/issue/publication.mts";
import { approvedRepairFiles, repairFromReceipt } from "../../../src/workbench/issue/repair/proposal.mts";
import { spec } from "../../fixtures/github/delivery.mts";

test("批准关联修复后安全回读建单结果，只续修同一 PR 并复核最新提交", async () => {
  const head = "a".repeat(40);
  const revised = "b".repeat(40);
  const mergeBase = "c".repeat(40);
  const hash = "d".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  let pull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const original: IssueDetail = { number: 47, url: "https://github.com/a/b/issues/47", state: "OPEN", title: "重连时保存审计",
    body: "两次存储失败后只产生一条审计。", assignees: ["member"], pulls: [pull] };
  const revision = issueRevision(original);
  const writes: string[] = [];
  let accountReads = 0;
  let prepareAttempts = 0;
  let publishedRepair: IssueDetail | undefined;
  const rows = new Map<string, IssuePublication>();
  let stored: Claim = { ...original, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    target: { branch: "feat/47-original", head, base: "main" }, delivery: { ...spec, baseRevision: mergeBase },
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality } };
  const testFiles = ["tests/receipt.test.mts", "tests/dispatch.test.mts"];
  stored.sourceRefresh = { revision: mergeBase, state: "passed", amendmentId: "amendment" };
  stored.prePrAmendments = [{ id: "amendment", actor: "member", flowId: "flow", requestId: "approved", issue: 47,
    version: 1, issueRevision: revision, attemptId: "worker", blockedRevision: head, revision: mergeBase,
    testFiles, validation: [], approvedAt: 1 }];
  assert.deepEqual(approvedRepairFiles({ ...stored, claimedBy: "other" }), spec.files);
  assert.deepEqual(approvedRepairFiles({ ...stored, sourceRefresh: { ...stored.sourceRefresh, state: "blocked" } }), spec.files);
  assert.deepEqual(approvedRepairFiles({ ...stored, sourceRefresh: { ...stored.sourceRefresh, amendmentId: "other" } }), spec.files);
  const tracker: DeliveryTracker = {
    repo: "a/b", candidates: async () => [],
    async account() { return ++accountReads === 2 ? "other-account" : "member"; },
    assign: async () => assert.fail("续修沿用原工单和原 PR"),
    async read(number) {
      if (number === original.number) return { ...original, pulls: [pull] };
      assert.equal(number, publishedRepair?.number);
      assert.ok(publishedRepair);
      return publishedRepair;
    },
    creation: {
      async create({ title, body }, account) {
        assert.equal(account, "member");
        writes.push("创建修复单");
        publishedRepair = { number: 66, url: "https://github.com/a/b/issues/66", title, body, state: "OPEN", assignees: [], pulls: [] };
        throw Error("GitHub 建单后响应断开。");
      },
      async findCreated(marker) { return publishedRepair?.body.split("\n").includes(marker) ? [publishedRepair.number] : []; },
    },
    delivery: {
      checkout: async () => assert.fail(), publish: async () => assert.fail("不得创建新 PR"),
      checkoutPublished: async () => assert.fail("测试使用固定工作区"),
      find: async () => pull, reviewChanges: async () => assert.fail("测试使用已核对的复核回执"),
      async updatePublished({ from, head: proposed, pull: number }) {
        assert.equal(from, head);
        assert.equal(number, 53);
        writes.push("更新原 PR");
        pull = { ...pull, head: proposed };
        return pull;
      },
    },
  };
  const reviewed: string[] = [];
  const candidatePatch = "diff --git a/src/main.mts b/src/main.mts\n";
  const open = () => createIssueDispatch(tracker, { load: () => [stored], save(_key, value) { stored = structuredClone(value); return true; } },
    async () => assert.fail(), () => true, 1, new Map([["member", tracker]]), {
      specs: new Map(), conversation: true, pollMs: 60_000,
      publishRepair: createPlannedIssuePublication({ load: () => [...rows.values()], save(key, value) { rows.set(key, value); return true; } }),
      async prepare({ reviewTarget, spec: fix, number, branch, previousCandidate, previousFailure }) {
        assert.deepEqual(reviewTarget, { branch: "feat/47-original", head, base: "main" });
        assert.equal(number, 47);
        assert.deepEqual(fix.files, [...spec.files, ...testFiles]);
        assert.match(fix.instructions, /两次数据库写入失败/);
        assert.equal(stored.reviewRepairs?.[0]?.issue, 66);
        prepareAttempts++;
        if (prepareAttempts === 1) {
          throw new IssueDeliveryFailed({ stage: "tests", reason: "check-failed",
            isolation: { step: "quality", outcome: "exit", exitCode: 2, diagnostics: ["tests/main.test.mts:4:2 TS2322"] },
            candidateDigest: hash, candidateFiles: [{ path: "src/main.mts", before: "e".repeat(64), after: "f".repeat(64), mode: 0o100644 },
            ], candidatePatch, candidatePatchDigest: contentDigest(candidatePatch) });
        }
        assert.deepEqual(previousFailure?.isolation?.diagnostics, ["tests/main.test.mts:4:2 TS2322"]);
        assert.doesNotMatch(fix.instructions, /diff --git/);
        assert.deepEqual(previousCandidate, { patch: candidatePatch, sha256: contentDigest(candidatePatch) });
        writes.push("开发并测试");
        return { workspace: "fixture", branch, base: "main", head: revised, checked: { head: revised, passingTests: ["[AC-1] 只记一条"] } };
      },
      async review(claim) {
        const current = claim.pull?.head;
        assert.ok(current);
        reviewed.push(current);
        const blocked = current === head;
        return {
          packetId: hash, key: { repo: "a/b", issue: 47, issueRevision: revision, pull: 53, head: current,
            mergeBase, plan: { id: "plan", version: 1, quality } }, status: blocked ? "block" : "pass",
          implementation: { status: blocked ? "block" : "pass", summary: "核对连续两次数据库写入失败", evidence: [] },
          requirements: { criteria: [] },
        };
      },
    });
  const first = open();
  try {
    await first.refresh();
    await setImmediate();
    const card = first.repairCards("member")[0];
    assert.ok(card);
    assert.match(card.prompt, /原工单 #47 · 原 PR #53/);
    assert.ok(card.prompt.includes(`允许修改 ${[...spec.files, ...testFiles].join("、")}`));
    assert.deepEqual(first.repairCards("other"), []);
    const answer = { authorization: "授权创建修复 Issue 并续修" };
    assert.equal(first.answerRepair(card.id, "other", answer), 409);
    assert.equal(first.answerRepair(card.id, "member", { authorization: "允许改所有文件" }), 422);
    assert.deepEqual(writes, []);
    assert.equal(first.answerRepair(card.id, "member", answer), 200);
    assert.equal(first.answerRepair(card.id, "member", answer), 409);
    await setImmediate();
    assert.deepEqual(writes, []);
    assert.equal(rows.size, 0);
    assert.equal(stored.reviewFix?.state, "failed");
    await first.refresh();
    await setImmediate();
    assert.deepEqual(writes, ["创建修复单"]);
    assert.equal(stored.reviewFix?.state, "failed");
  } finally { await first.close(); }
  const restored = open();
  try {
    assert.deepEqual(restored.repairCards("member"), []);
    await restored.refresh();
    await setImmediate();
    for (let attempt = 0; String(stored.reviewFix?.state) !== "complete" && attempt < 10; attempt++) await setImmediate();
    assert.deepEqual(writes, ["创建修复单", "开发并测试", "更新原 PR"]);
    assert.equal(prepareAttempts, 2);
    assert.equal(stored.reviewFix?.retriedTests, true);
    assert.match(publishedRepair?.body ?? "", /原工单 #47 · 原 PR #53/);
    await restored.refresh();
    await setImmediate();
    const result = restored.reviewStatus("flow", "member")[0];
    assert.deepEqual(result?.reviews.map(receipt => [receipt.key.head, receipt.status, receipt.current]), [
      [head, "block", false], [revised, "pass", true],
    ]);
    assert.deepEqual(result?.repairs, [{ head, issue: 66, completedHead: revised, state: "complete", url: "https://github.com/a/b/issues/66" }]);
    assert.deepEqual(reviewed, [head, revised]);
  } finally { await restored.close(); }
});

test("已关联修复 Issue 的执行失败没有候选补丁时，刷新不会重复开工", async () => {
  const head = "a".repeat(40);
  const hash = "d".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const pull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const issue: IssueDetail = { number: 47, url: "https://github.com/a/b/issues/47", title: "交付", body: "验收",
    state: "OPEN", assignees: ["member"], pulls: [pull] };
  const revision = issueRevision(issue);
  const approval = { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality };
  const receipt = { packetId: hash, key: { repo: "a/b", issue: 47, issueRevision: revision, pull: 53, head,
    mergeBase: head, plan: { id: "plan", version: 1, quality } }, status: "block" as const,
    implementation: { status: "block" as const, summary: "实现失败", evidence: [] }, requirements: { criteria: [] } };
  const reviewObservation = JSON.stringify([pull.number, pull.head, pull.baseName, approval, revision, true, undefined]);
  const original: Claim = { ...issue, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    target: { branch: "feat/47-original", head, base: "main" }, delivery: { ...spec, baseRevision: head }, approval,
    observedIssueRevision: revision, observedReviewLink: true, deliveryReviews: [{ observed: reviewObservation, receipt }] };
  const proposed = repairFromReceipt("a/b", original, receipt);
  assert.ok(proposed && "fix" in proposed);
  let stored: Claim = { ...original, reviewRepairs: [{ id: proposed.id, head, decision: "approved", at: 1, issue: 66 }],
    reviewFix: { from: head, state: "failed", repairId: proposed.id }, failure: { stage: "dependencies", reason: "unavailable" } };
  let starts = 0;
  const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], read: async () => issue, account: async () => "member",
    assign: async () => assert.fail("续修不能重新认领"), delivery: { checkout: async () => assert.fail(),
      find: async () => pull, publish: async () => assert.fail(), checkoutPublished: async () => assert.fail(),
      updatePublished: async () => assert.fail() } };
  const dispatch = createIssueDispatch(tracker, { load: () => [stored], save(_key, value) { stored = structuredClone(value); return true; } },
    async () => assert.fail(), () => true, 1, new Map([['member', tracker]]), {
      specs: new Map(), conversation: true, pollMs: 60_000,
      publishRepair: async () => { starts++; return new Map(); },
      async prepare() { starts++; throw new Error("不应重试失败修复"); },
    });
  try {
    for (let attempt = 0; attempt < 3; attempt++) { await dispatch.refresh(); await setImmediate(); }
    assert.equal(starts, 0);
    assert.equal(stored.reviewFix?.state, "failed");
  } finally { await dispatch.close(); }
});

test("复核执行位释放后继续检查已合并的工单", async () => {
  const head = "a".repeat(40);
  const hash = "b".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const claims = [47, 48].map(number => {
    const pull: IssuePull = { number: number + 10, url: `https://github.com/a/b/pull/${number + 10}`, state: "MERGED", ci: "SUCCESS", head };
    const issue: IssueDetail = { number, title: `工单 ${number}`, body: "已完成", url: `https://github.com/a/b/issues/${number}`,
      assignees: ["member"], pulls: [pull], state: "CLOSED" };
    const claim: Claim = { ...issue, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
      target: { branch: `feat/${number}-123456789abc`, head },
      approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue), quality } };
    return { issue, pull, claim };
  });
  let releaseFirst = () => {};
  const firstSlot = new Promise<void>(resolve => { releaseFirst = resolve; });
  const reviewed: number[] = [];
  const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], account: async () => "member", assign: async () => assert.fail(),
    async read(number) {
      const item = claims.find(input => input.issue.number === number);
      assert.ok(item);
      return item.issue;
    }, delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(),
      find: async (_branch, _head, pull) => claims.find(input => input.pull.number === pull)?.pull,
      reviewChanges: async () => assert.fail() },
  };
  const service = createIssueDispatch(tracker, { load: () => claims.map(item => item.claim), save: () => true },
    async () => assert.fail(), () => true, 1, new Map(), {
      specs: new Map(), conversation: true, pollMs: 60_000, prepare: async () => assert.fail(),
      async review(claim) {
        reviewed.push(claim.number);
        if (reviewed.length === 1) await firstSlot;
        return { packetId: String(claim.number), key: { repo: tracker.repo, issue: claim.number,
          issueRevision: claim.approval?.issueRevision ?? "", pull: claim.pull?.number ?? 0, head, mergeBase: head,
          plan: { id: "plan", version: 1, quality } }, status: "block", implementation: { status: "block", summary: "待补", evidence: [] },
          requirements: { criteria: [] } };
      },
    });
  try {
    await service.refresh();
    assert.deepEqual(reviewed, [47]);
    releaseFirst();
    await setImmediate();
    await service.refresh();
    assert.deepEqual(reviewed, [47, 48]);
  } finally { releaseFirst(); await service.close(); }
});

test("续修沿用批准范围和现有 PR，推送响应丢失时只回读", async t => {
  const head = "b".repeat(40);
  const next = "c".repeat(40);
  const hash = "d".repeat(64);
  const branch = "feat/47-123456789abc";
  const initialPull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const issue: IssueDetail = { number: 47, title: "核对重连", body: "保存重连状态", url: "https://github.com/a/b/issues/47",
    state: "OPEN", assignees: ["member"], pulls: [initialPull] };
  for (const scenario of ["success", "changed-head", "scope", "interrupted-publish", "changed-base", "retargeted-before"] as const) {
    await t.test(scenario, async () => {
      let remotePull = { ...initialPull };
      let stored: Claim = { ...issue, pull: initialPull, target: { branch, head }, requestId: "authorized",
        claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
        delivery: { ...spec, baseRevision: "a".repeat(40) },
        approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue),
          quality: { policy: 1, flowDigest: hash, batchDigest: hash } } };
      if (scenario === "changed-head") remotePull.head = next;
      if (scenario === "retargeted-before") remotePull.baseName = "other";
      let prepares = 0;
      let pushes = 0;
      const events: string[] = [];
      const tracker: DeliveryTracker = {
        repo: "a/b", account: async () => "member", candidates: async () => [], read: async () => ({ ...issue, pulls: [remotePull] }),
        assign: async () => assert.fail("不可重新认领"),
        delivery: {
          checkout: async () => assert.fail("不用真实工作区"), checkoutPublished: async () => {},
          publish: async () => assert.fail("不可创建新 PR"),
          find: async () => structuredClone(remotePull),
          updatePublished: async input => {
            assert.equal(input.from, head);
            assert.equal(input.head, next);
            assert.equal(input.pull, 53);
            pushes++;
            if (scenario === "interrupted-publish") throw Error("响应丢失");
            if (scenario === "changed-base") {
              remotePull = { ...remotePull, head: next, baseName: "other" };
              throw Error("目标分支已变化");
            }
            remotePull = { ...remotePull, head: next };
            return structuredClone(remotePull);
          },
        },
      };
      const open = () => createIssueDispatch(tracker, {
        load: () => [structuredClone(stored)],
        save(_id, item, event) {
          stored = structuredClone(item);
          if (event?.details && "action" in event.details) events.push(String(event.details.action));
          return true;
        },
      }, async () => assert.fail(), () => true, 1, new Map(), {
        specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
        reviewFix: { issue: 47, pull: 53, head, base: "main", instructions: "仅修评审",
          files: scenario === "scope" ? ["src/other.mts"] : [...spec.files] },
        async prepare(input) {
          prepares++;
          assert.deepEqual(input.reviewTarget, { branch, head, base: "main" });
          assert.equal(input.flowId, "flow");
          assert.deepEqual(input.spec.files, spec.files);
          return { workspace: "fixture", base: "main", branch, head: next };
        },
      });
      const run = async (rounds: number) => {
        const instance = open();
        try {
          for (let i = 0; i < rounds; i++) {
            await instance.refresh();
            await setImmediate();
          }
        } finally { await instance.close(); }
      };
      await run(2);
      if (scenario === "interrupted-publish") {
        assert.equal(stored.reviewFix?.state, "publishing");
        assert.equal(stored.target?.head, head);
        remotePull = { ...remotePull, head: next };
      }
      await run(2);
      const completed = scenario === "success" || scenario === "interrupted-publish";
      assert.equal(prepares, Number(completed || scenario === "changed-base"));
      assert.equal(pushes, Number(completed || scenario === "changed-base"));
      assert.equal(events.filter(action => action === "review-fix-published").length, Number(completed));
      if (completed) {
        assert.equal(stored.reviewFix?.state, "complete");
        assert.equal(stored.target?.head, next);
        assert.equal(stored.pull?.number, 53);
      }
      if (scenario === "changed-base") assert.equal(stored.reviewFix?.state, "publishing");
    });
  }
});

test("新修复轮次冻结安全标题并沿用原发布入口", async t => {
  const { scrubAuditText } = await import("../../../src/audit/redaction.mts");
  const secret = `${["gh", "p"].join("")}_${"x".repeat(36)}`;
  const descriptions = [
    { name: "安全短句", text: "连续写入失败产生重复审计", safe: true },
    { name: "超长描述", text: "连续写入失败产生重复审计。".repeat(12), safe: false },
    { name: "空白描述", text: "   ", safe: false },
    { name: "合成敏感描述", text: `请求泄露 token=${secret}`, safe: false },
  ];
  for (const entry of ["member", "maintainer"] as const) for (const managed of [false, true]) {
    const cases = entry === "member" ? descriptions : [...descriptions, { name: "跨行说明", text: "连续写入失败时\n产生重复审计", safe: false }];
    for (const description of cases) for (const mismatch of description.safe ? [false, true] : [false]) {
      await t.test(`AC-2 ${entry} ${managed ? "受管" : "无 repairIssues"} ${description.name} ${mismatch ? "远端不符" : "响应丢失"} 后恢复标题`, async () => {
        const head = "a".repeat(40);
        const next = "b".repeat(40);
        const hash = "c".repeat(64);
        const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
        let pull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
        const original: IssueDetail = { number: 47, title: "审计去重", body: "连续写入失败只保留一次审计。",
          url: "https://github.com/a/b/issues/47", state: "OPEN", assignees: ["member"], pulls: [pull] };
        const revision = issueRevision(original);
        const approval = { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality };
        const receipt = { packetId: hash, key: { repo: "a/b", issue: 47, issueRevision: revision, pull: 53, head,
          mergeBase: head, plan: { id: "plan", version: 1, quality } }, status: "block" as const,
          implementation: { status: "block" as const, summary: description.text, evidence: [] }, requirements: { criteria: [] } };
        const observed = JSON.stringify([pull.number, pull.head, pull.baseName, approval, revision, true, undefined]);
        let stored: Claim = { ...original, pull, requestId: "authorized", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
          target: { branch: "feat/47-original", head, base: "main" }, delivery: { ...spec, baseRevision: head }, approval,
          observedIssueRevision: revision, observedReviewLink: true, deliveryReviews: [{ observed, receipt }] };
        const expectedTitle = description.safe ? `fix(review): 修复${description.text}` : "fix(review): 修复 PR #53 的复核阻塞";
        let published: IssueDetail | undefined;
        let creates = 0;
        let prepares = 0;
        let pushes = 0;
        const rows = new Map<string, IssuePublication>();
        const tracker: DeliveryTracker = {
          repo: "a/b", candidates: async () => [], account: async () => "member", assign: async () => assert.fail("续修不能重新认领"),
          read: async number => {
            if (number === original.number) return { ...original, pulls: [pull] };
            assert.equal(number, 66);
            assert.ok(published);
            return structuredClone(published);
          },
          creation: {
            async create({ title, body }) {
              creates++;
              assert.equal(title, expectedTitle);
              assert.equal(savedTitle(), expectedTitle);
              assert.equal(body.includes(secret), false);
              const safeDescription = scrubAuditText(description.text).trim();
              if (safeDescription) assert.ok(body.includes(safeDescription.replaceAll("\n", "\n> ")));
              published = { number: 66, title: mismatch ? "远端被改动的标题" : title, body,
                url: "https://github.com/a/b/issues/66", state: "OPEN", assignees: [], pulls: [] };
              if (!mismatch) throw Error("发布成功后响应丢失");
              return 66;
            },
            findCreated: async marker => published?.body.split("\n").includes(marker) ? [66] : [],
          },
          ...(managed ? { repairIssues: { comment: async () => {}, commentsWithMarker: async () => [],
            close: async () => {}, containsCommit: async () => true } } : {}),
          delivery: {
            checkout: async () => assert.fail(), publish: async () => assert.fail("不得新建 PR"), checkoutPublished: async () => {},
            find: async () => structuredClone(pull),
            async updatePublished({ from, head: proposed, pull: number }) {
              assert.deepEqual([from, number, proposed], [head, 53, next]);
              pushes++;
              pull = { ...pull, head: proposed };
              return structuredClone(pull);
            },
          },
        };
        const members = new Map([["other", tracker]]);
        const savedTitle = () => stored.reviewRepairs?.[0]?.title ?? stored.reviewRepairs?.[0]?.publication?.batch.drafts[0]?.title;
        const open = () => createIssueDispatch(tracker, {
          load: () => [structuredClone(stored)], save(_key, value) { stored = structuredClone(value); return true; },
        }, async () => assert.fail(), () => true, 1, members, {
          specs: new Map(), conversation: true, pollMs: 60_000,
          publishRepair: createPlannedIssuePublication({ load: () => [...rows.values()], save(key, value) { rows.set(key, value); return true; } }),
          ...(entry === "maintainer" ? { reviewFix: { issue: 47, pull: 53, head, base: "main", files: [...spec.files],
            testFiles: ["tests/review.test.mts"], instructions: description.text } } : {}),
          async prepare({ spec: fix }) {
            prepares++;
            assert.equal(stored.reviewRepairs?.[0]?.issue, 66);
            assert.equal(savedTitle(), expectedTitle);
            assert.deepEqual(fix.files, [...spec.files, ...(entry === "maintainer" ? ["tests/review.test.mts"] : [])]);
            return { workspace: "fixture", branch: "feat/47-original", base: "main", head: next };
          },
        });
        const first = open();
        try {
          await first.refresh();
          await setImmediate();
          assert.deepEqual(first.repairCards("member"), []);
          assert.deepEqual([creates, prepares], [0, 0]);
          assert.equal(stored.reviewRepairs?.length ?? 0, 0);
          members.set("member", tracker);
          if (entry === "member") {
            const [card] = first.repairCards("member");
            assert.ok(card);
            assert.equal(first.answerRepair(card.id, "other", { authorization: "授权创建修复 Issue 并续修" }), 409);
            assert.equal(first.answerRepair(card.id, "member", { authorization: "授权创建修复 Issue 并续修" }), 200);
          } else await first.refresh();
          await setImmediate();
          assert.deepEqual([creates, prepares], [1, 0]);
          assert.equal(stored.reviewFix?.state, "failed");
          assert.equal(savedTitle(), expectedTitle);
          if (managed) assert.equal(stored.reviewRepairs?.[0]?.publication?.batch.drafts[0]?.title, expectedTitle);
          else assert.equal(stored.reviewRepairs?.[0]?.publication, undefined);
        } finally { await first.close(); }
        const restored = open();
        try {
          if (mismatch) {
            await restored.refresh();
            await setImmediate();
            assert.deepEqual([creates, prepares, pushes], [1, 0, 0]);
            assert.ok(published);
            published.title = expectedTitle;
          }
          await restored.refresh();
          await setImmediate();
          assert.deepEqual([creates, prepares, pushes], [1, 1, 1]);
          assert.equal(published?.title, expectedTitle);
          assert.equal(published?.body.includes(secret), false);
          assert.equal(savedTitle(), expectedTitle);
          assert.equal(stored.reviewRepairs?.[0]?.completedHead, next);
          await restored.refresh();
          await setImmediate();
          assert.equal(creates, 1);
          assert.equal(pushes, 1);
        } finally { await restored.close(); }
      });
    }
  }
});

test("旧修复授权继续使用原始标题和发布格式", async t => {
  const { linkRepairRound, readLinkedRepair } = await import("../../../src/workbench/issue/repair/lifecycle.mts");
  for (const managed of [false, true]) await t.test(`AC-2 ${managed ? "受管" : "无 repairIssues"}旧记录按原文恢复并拦截远端变化`, async () => {
    const head = "a".repeat(40);
    const hash = "b".repeat(64);
    const repair = { id: hash, fix: { issue: 47, pull: 53, head, base: "main", files: [...spec.files], instructions: "连续写入失败产生重复审计" },
      batch: { id: hash, actor: "member", flowId: "flow", planId: "plan", version: 1,
        drafts: [{ id: "REPAIR", title: "修复 #47 的交付复核问题", body: "原工单 #47 · 原 PR #53\n\n完整旧授权正文。", dependsOn: [] }] } };
    const rows = new Map<string, IssuePublication>();
    let published: IssueDetail | undefined;
    const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], account: async () => "member", assign: async () => assert.fail(),
      read: async () => { assert.ok(published); return structuredClone(published); },
      creation: { async create({ title, body }) {
        assert.equal(published, undefined, "恢复时不能重复创建旧工单");
        assert.equal(title, repair.batch.drafts[0]?.title);
        assert.ok(body.startsWith("工单 REPAIR · 开发计划 v1\n"));
        assert.ok(body.includes("> 完整旧授权正文。"));
        published = { number: 66, title, body, url: "https://github.com/a/b/issues/66", state: "OPEN", assignees: [], pulls: [] };
        return 66;
      }, findCreated: async () => [66] },
      delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(), find: async () => undefined } };
    const checkpoint = { load: () => [...rows.values()], save(key: string, value: IssuePublication) { rows.set(key, value); return true; } };
    const signal = new AbortController().signal;
    await createPlannedIssuePublication(checkpoint)(repair.batch, tracker, signal, "member");
    assert.ok(published);
    let claim: Claim = { number: 47, title: "原工单", url: "https://github.com/a/b/issues/47", state: "OPEN",
      assignees: ["member"], pulls: [], requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
      reviewRepairs: [{ id: repair.id, head, decision: "approved", at: 1, issue: 66,
        ...(managed ? { publication: { batch: repair.batch, root: repair.id, pull: 53, files: [...spec.files] } } : {}) }] };
    await linkRepairRound(repair, tracker, signal, () => claim, value => { claim = value; }, createPlannedIssuePublication(checkpoint));
    assert.equal(claim.reviewRepairs?.[0]?.title, undefined);
    await readLinkedRepair(claim, repair, tracker, 66);
    published.title = "远端标题已变化";
    await assert.rejects(readLinkedRepair(claim, repair, tracker, 66), /与原授权不一致/);
  });
});
