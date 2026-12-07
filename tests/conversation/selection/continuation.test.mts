import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { DeliveryTracker, } from "../../../src/connections/issue-tracker.mts";
import { readGitHubSelection } from "../../../src/planning/github-selection.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow, } from "../../fixtures/planning-quality.mts";
import { makeIssue, available, readable, up, down } from "../fixtures/batch.mts";

test("原对话续办两张既有 Issue，沿用首次批准并按单核对实际写入", async t => {
  const flow = await readyQualityFlow();
  const base = "a".repeat(40);
  const issues = [makeIssue(1), makeIssue(2)];
  flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" },
    github: { status: "read", repo: "a/b" }, issueCandidates: snapshotIssueCandidates(issues) };
  const original = {
    proposals: new Map<string, IssueProposal>(), claims: new Map<string, Claim>(),
    remote: new Map(issues.map(issue => [issue.number, issue] as const)),
    assigned: [] as number[], started: [] as number[], creates: 0,
  };
  const checkpoint = <T extends object>(rows: Map<string, T>) => ({
    load: () => structuredClone([...rows.values()]),
    save(id: string, value: T) { rows.set(id, structuredClone(value)); return true; },
  });
  function counts(state: typeof original) {
    return { assigned: [...state.assigned].sort(), started: [...state.started].sort(), creates: state.creates };
  }
  function connect(state: typeof original, options: { interrupt?: boolean; permits?: boolean } = {}) {
    let interrupt = options.interrupt;
    let loseNextRead = false;
    const issue = (number: number) => {
      const row = state.remote.get(number);
      assert.ok(row);
      return row;
    };
    const tracker: DeliveryTracker = {
      repo: "a/b", account: async () => "login",
      candidates: async () => structuredClone([...state.remote.values()].filter(row => !row.assignees.length)),
      async read(number) {
        if (loseNextRead && number === 2) {
          loseNextRead = false;
          throw Error("第二张已写入负责人，本次回读断开。");
        }
        return structuredClone(issue(number));
      },
      async assign(number, login) {
        state.assigned.push(number);
        issue(number).assignees = [login];
        if (interrupt && number === 2) { interrupt = false; loseNextRead = true; }
      },
      creation: { findCreated: async () => [], create: async () => { state.creates++; throw Error("既有工单不应建单"); } },
      delivery: {
        checkout: async () => assert.fail("由夹具提供工作区"),
        async find(_branch, _head, knownPull) {
          if (!knownPull || ![...state.remote.values()].some(row => row.pulls.some(pr => pr.number === knownPull))) return;
          return { number: knownPull, url: `https://github.com/a/b/pull/${knownPull}`, state: "OPEN", head: base, baseName: "main" };
        },
        async publish({ issue: number }) {
          const pull = { number: 100 + number, url: `https://github.com/a/b/pull/${100 + number}`, state: "OPEN", head: base, baseName: "main" };
          issue(number).pulls.push(pull);
          return pull;
        },
      },
    };
    let current: ReturnType<typeof createConversationDelivery> | undefined;
    const github = createIssueDispatch(tracker, checkpoint(state.claims), async () => assert.fail("不得进入只读核验"),
      () => options.permits !== false, 2, new Map([["member", tracker]]), {
        specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
        reviewScopeCurrent: claim => !!current?.reviewScope(claim, flow),
        async prepare({ number, branch }) {
          state.started.push(number);
          return { workspace: "fixture", branch, base: "main", head: base };
        },
      });
    const service = createConversationDelivery({
      permits: actor => options.permits !== false && github.permits(actor),
      suggest: () => github.suggest(), claimApproved: (...args) => github.claimApproved(...args),
    }, checkpoint(state.proposals), async (_flow, _plan, candidates) => readGitHubSelection(
      JSON.stringify({ issues: [up, { ...down, dependsOn: [] }] }), candidates, available, ["AC-1"], readable),
    passingQualityReview, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, `冻结源码 ${path}`])));
    current = service;
    return { service, github, async close() { await service.close(); await github.close(); } };
  }

  const initial = connect(original, { interrupt: true });
  async function approve() {
    assert.equal(initial.service.begin(flow, "首版"), true);
    await setImmediate();
    const card = initial.service.cards([flow], "member")[0];
    assert.ok(card);
    const pending = structuredClone(original.proposals.get(card.id));
    assert.ok(pending?.quality);
    const choice = card.questions[0]?.options[0]?.label;
    assert.ok(choice);
    const answer = { authorization: choice };
    assert.equal(await initial.service.answer(card.id, "member", answer, [flow]), 409);
    await setImmediate();
    const failed = original.proposals.get(card.id);
    assert.ok(failed?.approvedAt !== undefined);
    assert.equal(failed.status, "uncertain");
    assert.deepEqual(failed.items, pending.items);
    assert.deepEqual(original.assigned, [1, 2]);
    for (const item of pending.items) {
      const claim = original.claims.get(String(item.number));
      assert.equal(claim?.requestId, card.id);
      assert.equal(claim?.claimedBy, "member");
      assert.equal(claim?.approval?.issueRevision, item.revision);
      assert.deepEqual(original.remote.get(item.number)?.assignees, ["login"]);
    }
    assert.ok(!original.claims.get("1")?.claimUncertain);
    assert.equal(original.claims.get("2")?.claimUncertain, true);
    assert.equal(original.creates, 0);
    return { pending, failed: structuredClone(failed), answer };
  }
  const { pending, failed, answer } = await approve().finally(() => initial.close());

  await t.test("从首次批准入口拒绝已存在的匹配认领", async () => {
    const copy = structuredClone(original);
    copy.proposals.set(pending.id, pending);
    copy.claims.delete("1");
    copy.remote.set(1, makeIssue(1));
    const before = counts(copy);
    const old = structuredClone(copy.claims.get("2"));
    assert.ok(old?.claimUncertain);
    const run = connect(copy);
    try {
      assert.equal(await run.service.answer(pending.id, "member", answer, [flow]), 409);
      await setImmediate();
      assert.deepEqual(copy.claims.get("2"), old);
      assert.equal(copy.claims.has("1"), false);
      assert.deepEqual(counts(copy), before);
    } finally { await run.close(); }
  });

  for (const fault of ["其他成员", "其他对话", "其他批次", "撤回权限", "计划版本", "质量回执", "Issue 版本", "首张排队工单负责人", "第二张负责人"] as const) {
    await t.test(`拒绝${fault}，逐单指派和开工无增量`, async () => {
      const copy = structuredClone(original);
      const requested = structuredClone(flow);
      const actor = fault === "其他成员" ? "other" : "member";
      if (fault === "其他对话") requested.id = `${flow.id}-other`;
      if (fault === "其他批次") {
        const claim = copy.claims.get("2");
        assert.ok(claim);
        copy.claims.set("2", { ...claim, requestId: `${failed.id}-other` });
      }
      if (fault === "计划版本") requested.outputs = requested.outputs.map(output => ({ ...output,
        artifacts: output.artifacts.map(artifact => artifact.id === failed.planId ? { ...artifact, version: artifact.version + 1 } : artifact) }));
      if (fault === "质量回执") {
        assert.ok(failed.quality);
        copy.proposals.set(failed.id, { ...failed, quality: { ...failed.quality, batchDigest: `${failed.quality.batchDigest}-other` } });
      }
      const second = copy.remote.get(2);
      assert.ok(second);
      if (fault === "首张排队工单负责人") {
        const first = copy.remote.get(1);
        assert.ok(first);
        assert.equal(copy.claims.get("1")?.phase, "waiting");
        first.assignees = ["other-login"];
      }
      if (fault === "Issue 版本") second.body += "范围已变更。";
      if (fault === "第二张负责人") second.assignees = ["other-login"];
      const run = connect(copy, { permits: fault !== "撤回权限" });
      try {
        if (fault === "其他成员") {
          assert.deepEqual(run.service.statuses([flow], actor), []);
          assert.equal(run.service.publicationNeedsCheck(failed.id, actor), false);
        }
        const before = counts(copy);
        assert.equal(await run.service.resumePublication(requested, actor), 409);
        await setImmediate();
        assert.deepEqual(counts(copy), before);
        assert.equal(copy.proposals.get(failed.id)?.status, "uncertain");
        assert.equal(copy.proposals.get(failed.id)?.approvedAt, failed.approvedAt);
      } finally { await run.close(); }
    });
  }

  await t.test("重载检查点后在原对话并发续办，再刷新并重放", async () => {
    const copy = structuredClone(original);
    const run = connect(copy);
    try {
      await run.github.refresh();
      await setImmediate();
      assert.equal(run.service.publicationNeedsCheck(failed.id, "member"), true);
      assert.deepEqual((await Promise.all([
        run.service.resumePublication(flow, "member"), run.service.resumePublication(flow, "member"),
      ])).sort(), [200, 409]);
      await setImmediate();
      await run.github.refresh();
      assert.equal(await run.service.resumePublication(flow, "member"), 409);
      await setImmediate();
      assert.equal(run.service.publicationNeedsCheck(failed.id, "member"), false);
      assert.deepEqual([...copy.proposals.values()], [{ ...failed, status: "submitted", error: "" }]);
      for (const item of failed.items) {
        const claim = copy.claims.get(String(item.number));
        assert.equal(claim?.requestId, failed.id);
        assert.equal(claim?.approval?.issueRevision, item.revision);
        assert.equal(claim?.claimedBy, "member");
        assert.ok(!claim?.claimUncertain);
        assert.equal(claim?.pull?.number, 100 + item.number);
        assert.deepEqual(copy.remote.get(item.number)?.assignees, ["login"]);
      }
      assert.deepEqual(counts(copy), { assigned: [1, 2], started: [1, 2], creates: 0 });
    } finally { await run.close(); }
  });
});
