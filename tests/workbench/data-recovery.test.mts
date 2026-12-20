import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import type { IssueTracker } from "../../src/connections/issue-tracker.mts";
import type { CodexAttemptEvent } from "../../src/execution/codex/attempt.mts";
import { createConversationFlows, type Flow, type StoredFlow } from "../../src/planning/conversation/flow.mts";
import { createCodexInbox } from "../../src/workbench/decisions/inbox.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import type { DecisionCard } from "../../src/workbench/decisions/demo.mts";
import { createIssueDispatch, type Claim } from "../../src/workbench/issue/dispatch.mts";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";
import { start } from "./fixtures/demo.mts";

test("生成版的仓库来源固定在产物本身并跨两次重规划和重启", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-artifact-provenance-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const file = join(directory, "workbench.sqlite");
  const roots = [
    { repo: "fixture/first", revision: "a".repeat(40) },
    { repo: "fixture/second", revision: "b".repeat(40) },
    { repo: "fixture/third", revision: "c".repeat(40) },
  ];
  let baseline = roots[0];
  const open = (audit: ReturnType<typeof openActivityStore>) => createConversationFlows(
    async (_flow, phase) => phase.fields.map(field => field), 1, audit.record, async () => ({
      evidence: { plan: { status: "read" }, github: { status: "read", ...(baseline ? { repo: baseline.repo } : {}) },
        ...(baseline ? { repository: { revision: baseline.revision, commits: [] } } : {}) },
    }), audit.checkpoint<StoredFlow>("flows"));
  const audit = openActivityStore(file);
  const flows = open(audit);
  try {
    const flow = flows.begin("核对基线来源", "implementer");
    assert.ok(flow);
    await flows.settled();
    for (const next of roots.slice(1)) {
      baseline = next;
      assert.equal(flows.replan(flow, { batchId: randomUUID(), findings: "重新核对范围" }, "implementer"), 200);
      await flows.settled();
    }
  } finally { audit.close(); }
  const reopened = openActivityStore(file);
  try {
    const [flow] = open(reopened).list();
    assert.ok(flow);
    const versions = [...(flow.planHistory ?? []), ...flow.outputs.flatMap(output => output.artifacts)]
      .filter(artifact => artifact.kind === "requirements").map(artifact => artifact.repositorySource);
    assert.deepEqual(versions, roots);
  } finally { reopened.close(); }
});

test("AC-6 恢复前拒绝同成员重复受理键，其他成员可使用相同标识", () => {
  const audit = openActivityStore();
  try {
    const store = audit.checkpoint<StoredFlow>("flows");
    const requestId = randomUUID();
    function write(id: string, memberId: string, status: "running" | "queued" | "interrupted") {
      assert.ok(store.save(id, { flow: { id, title: "恢复夹具", prompt: "不应写入错误", requestedBy: memberId,
        status, outputs: [], source: { id: `${id}/request`, kind: "request", version: 1, upstream: [] } },
        admission: { memberId, requestId, promptSha256: "a".repeat(64) } }));
    }
    const restore = () => createConversationFlows(async () => undefined, 1, audit.record, undefined, store);
    write("first", "one", "running");
    for (const state of ["queued", "interrupted"] as const) {
      write("second", "one", state);
      assert.throws(restore, (error: Error) => error.message.endsWith('id="second" field=admission.requestId')
        && !error.message.includes(requestId) && !error.message.includes("不应写入错误"));
      assert.equal(store.load()[0]?.flow.status, "running");
    }
    write("second", "two", "queued");
    assert.equal(restore().list().length, 2);
    assert.equal(store.load()[0]?.flow.status, "interrupted");
  } finally { audit.close(); }
});

test("损坏的对话状态能定位到 SQLite 行，且整区校验前不回写旧记录", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-invalid-checkpoint-"));
  const database = join(directory, "workbench.sqlite");
  const audit = openActivityStore(database);
  try {
    const checkpoint = audit.checkpoint<StoredFlow>("flows");
    const old: StoredFlow = { flow: {
      id: "original", title: "旧对话", prompt: "原需求", status: "running", outputs: [],
      source: { id: "original/request", kind: "request", version: 1, upstream: [] },
    } };
    assert.ok(checkpoint.save(old.flow.id, old));
    const writer = new DatabaseSync(database);
    try {
      const insert = writer.prepare("INSERT INTO workbench_checkpoints (area, id, version, payload) VALUES (?, ?, ?, ?)");
      const restore = () => createConversationFlows(async () => undefined, 1, audit.record, undefined, checkpoint);
      const remove = writer.prepare("DELETE FROM workbench_checkpoints WHERE area = ? AND id = ?");
      assert.throws(() => checkpoint.load(() => { throw Error("fixture-private-payload"); }),
        (error: Error) => error.message.endsWith('id="original" version=1 field=payload')
          && !error.message.includes("fixture-private-payload"));
      // 仅在临时夹具的写连接上模拟磁盘损坏，正常写入会被 json_valid 约束拒绝。
      writer.exec("PRAGMA ignore_check_constraints = ON");
      try { insert.run("flows", "broken", 1, '{"secret":"fixture-private-payload"'); }
      finally { writer.exec("PRAGMA ignore_check_constraints = OFF"); }
      assert.throws(restore, (error: Error) => error.message.endsWith('id="broken" version=1 field=payload')
        && !error.message.includes("fixture-private-payload"));
      remove.run("flows", "broken");
      assert.deepEqual(checkpoint.load()[0], old);
      for (const { flow, field } of [
        { flow: old.flow, field: "flow.id" },
        { flow: { ...old.flow, id: "broken", source: { ...old.flow.source, id: " " } }, field: "flow.source" },
        { flow: { id: "broken" }, field: "flow.prompt" },
        { flow: { ...old.flow, id: "broken", project: {} }, field: "flow.project.plan" },
        { flow: { ...old.flow, id: "broken", project: {
          plan: { status: "unconfigured" }, github: { status: "unconfigured" }, relatedIssues: [null],
        } }, field: "flow.project.relatedIssues" },
      ]) {
        insert.run("flows", "broken", 1, JSON.stringify({ flow, raw: "fixture-private-payload" }));
        assert.throws(restore, (error: Error) => error.message.endsWith(`area="flows" id="broken" version=1 field=${field}`)
          && !error.message.includes("fixture-private-payload"));
        assert.deepEqual(checkpoint.load()[0], old);
        remove.run("flows", "broken");
      }
      insert.run("flows", "future", 9007199254740993n, "{}");
      assert.throws(restore, /版本不兼容。area="flows" id="future" version=9007199254740993 field=version/);
      remove.run("flows", "future");
      restore();
      assert.equal(checkpoint.load()[0]?.flow.status, "interrupted");
    } finally {
      writer.close();
    }
  } finally {
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("旧认领和选单沿用原授权，损坏的版本引用拦截本区恢复写入", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-github-checkpoints-"));
  const database = join(directory, "workbench.sqlite");
  let audit = openActivityStore(database);
  const tracker: IssueTracker = {
    repo: "a/b", candidates: async () => assert.fail("重启读取不应调用 GitHub"),
    read: async () => assert.fail("重启读取不应调用 GitHub"), account: async () => assert.fail("重启读取不应调用 GitHub"),
    assign: async () => assert.fail("重启读取不应重复指派"),
  };
  const approval = { flowId: "flow", planId: "flow/development-plan", version: 3, issueRevision: "revision" };
  const claim: Claim = { number: 1, title: "原 Issue", url: "https://github.com/a/b/issues/1", state: "OPEN", assignees: ["owner"],
    pulls: [], syncedAt: 0, requestId: "approved", phase: "claiming", claimedBy: "owner", account: "owner", approval };
  const target = { branch: "codex/issue-2", head: "a".repeat(40) };
  const approved: IssueProposal = { id: "approved", flowId: approval.flowId, actor: "owner", planId: approval.planId,
    version: approval.version, base: "base", status: "authorizing", createdAt: 0, approvedAt: 1, items: [1, 3].map(number => ({
      number, reason: "原范围", title: `Issue ${number}`, revision: approval.issueRevision, files: ["src/example.mts"],
      instructions: "原说明", dependsOn: [], issueText: "原正文", criteria: [], validation: [],
    })) };
  const unapproved: IssueProposal = { ...approved, id: "unapproved", flowId: "other", planId: "other/development-plan",
    status: "pending", items: [] };
  delete unapproved.approvedAt;
  const claims = () => audit.checkpoint<Claim>("github-issues:a/b");
  const proposals = () => audit.checkpoint<IssueProposal>("github-proposals:a/b");
  const restoreClaims = () => createIssueDispatch(tracker, claims(), async () => assert.fail("重启读取不应派发"), audit.record, 1);
  const restoreSelection = () => createConversationDelivery({ permits: () => true,
    suggest: async () => assert.fail("重启读取不应选单"), claimApproved: async () => assert.fail("重启读取不应认领"),
  }, proposals(), async () => assert.fail("重启读取不应调用选单模型"), async () => undefined, async () => ({}));
  try {
    assert.ok(claims().save("1", claim));
    assert.ok(proposals().save(approved.id, approved));
    assert.ok(proposals().save(unapproved.id, unapproved));
    audit.close();
    audit = openActivityStore(database);

    const writer = new DatabaseSync(database);
    try {
      const insert = writer.prepare("INSERT INTO workbench_checkpoints (area, id, version, payload) VALUES (?, ?, ?, ?)");
      const remove = writer.prepare("DELETE FROM workbench_checkpoints WHERE area = ? AND id = ?");
      const privatePayload = { private: "fixture-private-payload" };
      insert.run("github-issues:a/b", "2", 1, JSON.stringify({ ...claim, ...privatePayload }));
      assert.throws(restoreClaims, (error: Error) => error.message.endsWith('area="github-issues:a/b" id="2" version=1 field=number')
        && !error.message.includes(privatePayload.private));
      assert.deepEqual(claims().load()[0], claim);
      remove.run("github-issues:a/b", "2");

      const readPayload = writer.prepare("SELECT payload FROM workbench_checkpoints WHERE area = ? AND id = ?");
      const damagedTargets = [
        { target: null, field: "target" },
        { target: { ...target, branch: 42 }, field: "target.branch" },
        { target: { branch: target.branch }, field: "target.head" },
        { target: { ...target, head: 42 }, field: "target.head" },
        { target: { ...target, base: null }, field: "target.base" },
      ];
      for (const { target: damagedTarget, field } of damagedTargets) {
        const payload = JSON.stringify({ ...claim, number: 2, phase: "submitted", target: damagedTarget, ...privatePayload });
        insert.run("github-issues:a/b", "2", 1, payload);
        assert.throws(restoreClaims, (error: Error) => error.message.endsWith(`area="github-issues:a/b" id="2" version=1 field=${field}`)
          && !error.message.includes(privatePayload.private));
        assert.deepEqual(claims().load()[0], claim);
        assert.equal(readPayload.get("github-issues:a/b", "2")?.payload, payload);
        assert.deepEqual(audit.report(1).recent, []);
        remove.run("github-issues:a/b", "2");
      }

      const release = { id: "receipt", releasedAt: 0, planVersion: 3, executionRevision: "a".repeat(40) };
      for (const handoffRelease of [{}, { ...release, upstream: [null] }]) {
        insert.run("github-issues:a/b", "2", 1, JSON.stringify({ ...claim, number: 2, handoffRelease, ...privatePayload }));
        assert.throws(restoreClaims, (error: Error) => error.message.endsWith('area="github-issues:a/b" id="2" version=1 field=handoffRelease')
          && !error.message.includes(privatePayload.private));
        assert.deepEqual(claims().load()[0], claim);
        remove.run("github-issues:a/b", "2");
      }

      const proof = { original: "base", execution: "revision", producers: [], changedPaths: [], blobs: [] };
      const continuation = { repairId: "repair", head: "head", rounds: [] };
      const damagedRecovery = [
        ["sourceHandoff", { finding: {} }],
        ["sourceHandoff", { finding: {}, proof: { ...proof, producers: [null] } }],
        ["sourceHandoff", { finding: {}, proof: { ...proof, changedPaths: null } }],
        ["repairContinuation", { ...continuation, rounds: undefined }],
        ["repairContinuation", { ...continuation, rounds: [null] }],
      ] as const;
      for (const [field, value] of damagedRecovery) {
        insert.run("github-issues:a/b", "2", 1, JSON.stringify({ ...claim, number: 2, [field]: value, ...privatePayload }));
        assert.throws(restoreClaims, (error: Error) => error.message.endsWith(`area="github-issues:a/b" id="2" version=1 field=${field}`)
          && !error.message.includes(privatePayload.private));
        assert.deepEqual(claims().load()[0], claim);
        assert.deepEqual(audit.report(1).recent, []);
        remove.run("github-issues:a/b", "2");
      }

      insert.run("github-proposals:a/b", "broken", 1, JSON.stringify({ ...approved, ...privatePayload, id: "broken", version: 0 }));
      assert.throws(restoreSelection, (error: Error) => error.message.endsWith('area="github-proposals:a/b" id="broken" version=1 field=version')
        && !error.message.includes(privatePayload.private));
      assert.deepEqual(proposals().load().slice(0, 2), [approved, unapproved]);
      assert.deepEqual(audit.report(1).recent, []);
      remove.run("github-proposals:a/b", "broken");
    } finally {
      writer.close();
    }

    const publishedClaims: Claim[] = [
      { ...claim, number: 2, phase: "submitted", target: { ...target, base: "main" } },
      { ...claim, number: 3, phase: "submitted", target: { ...target, branch: "codex/issue-3" } },
    ];
    for (const published of publishedClaims) assert.ok(claims().save(String(published.number), published));
    audit.close();
    audit = openActivityStore(database);

    const dispatch = restoreClaims();
    const selection = restoreSelection();
    assert.deepEqual(dispatch.amendmentClaim(1), { ...claim, phase: "uncertain", claimUncertain: true });
    for (const published of publishedClaims) assert.deepEqual(dispatch.amendmentClaim(published.number), published);
    const storedClaim = claims().load().find(stored => stored.number === claim.number);
    assert.ok(storedClaim);
    for (const field of ["deviceWait", "sourceHandoff", "reviewFix", "repairContinuation", "handoffRelease"] as const) {
      assert.equal(Object.hasOwn(storedClaim, field), false);
    }
    assert.equal(selection.publicationNeedsCheck(approved.id, approved.actor), true);
    assert.equal(selection.publicationNeedsCheck(unapproved.id, unapproved.actor), false);
    const flowFor = (proposal: IssueProposal): Flow => ({
      id: proposal.flowId, title: "旧需求", prompt: "原需求", status: "ready",
      source: { kind: "request", id: `${proposal.flowId}/request`, version: 1, upstream: [] },
      outputs: [{ title: "计划", artifacts: [{ kind: "development-plan", id: proposal.planId,
        version: proposal.version, upstream: [], sections: [] }] }],
    });
    assert.deepEqual(selection.statuses([flowFor(approved), flowFor(unapproved)], "owner")
      .map(({ flowId, approved, issues }) => ({ flowId, approved, issues })), [
      { flowId: approved.flowId, approved: true, issues: [1, 3] },
      { flowId: unapproved.flowId, approved: false, issues: [] },
    ]);
    const [restoredApproved, restoredUnapproved] = proposals().load();
    assert.deepEqual(restoredApproved, { ...approved, status: "uncertain", error: restoredApproved?.error });
    assert.deepEqual(restoredUnapproved, { ...unapproved, status: "uncertain", error: restoredUnapproved?.error });
    await selection.close();
    await dispatch.close();
  } finally {
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("[AC-2] [AC-3] [AC-4] [Issue #408] 工作台启动恢复原认领与选单，坏行阻止本区补写及授权使用", async t => {
  for (const damaged of [undefined, "claim", "proposal"] as const) await t.test(damaged
    ? `[AC-4] [Issue #408] ${damaged} 坏行在恢复补写前拦截`
    : "[AC-2] [AC-3] [Issue #408] 合法旧认领与选单经 HTTP 回读", async child => {
    const root = await mkdtemp(join(tmpdir(), "souflow-checkpoint-http-"));
    child.after(() => rm(root, { recursive: true, force: true }));
    const database = join(root, "workbench.sqlite");
    const calls = { assign: 0, model: 0, verify: 0, account: 0, read: 0, candidates: 0 };
    const tracker: IssueTracker = {
      repo: "a/b",
      async account() { calls.account++; return "owner"; },
      async candidates() { calls.candidates++; return []; },
      async read() { calls.read++; return assert.fail("恢复不能重新读取工单"); },
      async assign() { calls.assign++; assert.fail("恢复不能新增认领"); },
    };
    const approval = { flowId: "flow", planId: "flow/development-plan", version: 3, issueRevision: "original-revision" };
    const claims: Claim[] = (["claiming", "running", "developing", "publishing", "checkingSources"] as const)
      .map((phase, index) => ({ number: index + 1, title: "原工单", url: `https://github.com/a/b/issues/${index + 1}`,
        state: "OPEN", assignees: ["owner"], pulls: [], syncedAt: 0, requestId: "approved", phase,
        claimedBy: "personal", account: "owner", approval }));
    const approved: IssueProposal = { id: "approved", flowId: approval.flowId, actor: "personal", planId: approval.planId,
      version: 3, base: "original-base", status: "authorizing", createdAt: 0, approvedAt: 1, items: [1, 3].map(number => ({
        number, reason: "原范围", title: `原工单 ${number}`, revision: approval.issueRevision, files: ["src/example.mts"],
        instructions: "原指令", dependsOn: [], issueText: "原正文", criteria: [], validation: [],
      })) };
    const unapproved: IssueProposal = { ...approved, id: "unapproved", flowId: "other", planId: "other/development-plan",
      status: "pending", items: [] };
    delete unapproved.approvedAt;
    const proposals = [approved, unapproved];
    const audit = openActivityStore(database);
    try {
      for (const claim of claims) assert.ok(audit.checkpoint<Claim>("github-issues:a/b").save(String(claim.number), claim));
      for (const proposal of proposals) {
        assert.ok(audit.checkpoint<IssueProposal>("github-proposals:a/b").save(proposal.id, proposal));
        const flow: Flow = { id: proposal.flowId, title: "原对话", prompt: "原需求", requestedBy: "personal", status: "ready",
          source: { kind: "request", id: `${proposal.flowId}/request`, version: 1, upstream: [] },
          outputs: [{ title: "开发文档", artifacts: [{ kind: "development-plan", id: proposal.planId,
            version: proposal.version, upstream: [], sections: [] }] }] };
        assert.ok(audit.checkpoint<StoredFlow>("flows").save(flow.id, { flow }));
      }
    } finally { audit.close(); }
    const options = {
      issueTracker: tracker,
      issueDelivery: { specs: new Map(), conversation: true, image: "unused", timeoutMs: 5000, pollMs: 60_000 },
      verifyIssue: async () => { calls.verify++; return assert.fail("恢复不能启动核验"); },
    };
    const live: NonNullable<Parameters<typeof createWorkbenchServer>[1]> = [root, () => {
      calls.model++; return assert.fail("恢复不能启动模型");
    }];
    const writer = new DatabaseSync(database);
    const rows = (area: string) => writer.prepare("SELECT id, version, payload FROM workbench_checkpoints WHERE area = ? ORDER BY rowid").all(area);
    try {
      if (damaged) {
        const area = damaged === "claim" ? "github-issues:a/b" : "github-proposals:a/b";
        const bad = damaged === "claim" ? { ...claims[0], private: "fixture-private-restart" }
          : { ...approved, id: "broken", version: 0, private: "fixture-private-restart" };
        writer.prepare("INSERT INTO workbench_checkpoints (area, id, version, payload) VALUES (?, ?, ?, ?)")
          .run(area, "broken", 1, JSON.stringify(bad));
        const before = rows(area);
        const logs: string[] = [];
        child.mock.method(console, "error", (...values: unknown[]) => { logs.push(values.map(String).join(" ")); });
        child.mock.method(console, "warn", (...values: unknown[]) => { logs.push(values.map(String).join(" ")); });
        assert.throws(() => createWorkbenchServer(0, live, database, options), (error: Error) => {
          assert.ok(error.message.includes(`area="${area}" id="broken" version=1`));
          assert.ok(error.message.endsWith(`field=${damaged === "claim" ? "number" : "version"}`));
          assert.doesNotMatch(error.message, /fixture-private-restart/);
          return true;
        });
        assert.deepEqual(rows(area), before);
        assert.doesNotMatch(logs.join("\n"), /fixture-private-restart/);
      } else {
        const server = await start(child, live, options, database);
        try {
          const response = await fetch(`${server.url}/api/github/issues`);
          assert.equal(response.status, 200);
          const snapshot = await response.json();
          assert.equal(snapshot.repo, "a/b");
          assert.deepEqual(snapshot.items.map((item: { number: number; claimedBy: string; progress: string }) =>
            [item.number, item.claimedBy, item.progress]).sort(),
            claims.map(claim => [claim.number, claim.claimedBy, claim.phase === "checkingSources" ? "等待上游 PR 合并" : "待核对"]).sort());
          const page = await (await fetch(`${server.url}/api/decisions`)).json();
          assert.deepEqual(page.issuePlans.map((item: { flowId: string; approved: boolean; issues: number[] }) =>
            [item.flowId, item.approved, item.issues]), [["flow", true, [1, 3]], ["other", false, []]]);
        } finally { await server.close(); }
        const stored = openActivityStore(database);
        try {
          assert.deepEqual(stored.checkpoint<Claim>("github-issues:a/b").load(), claims.map(claim => ({ ...claim,
            phase: claim.phase === "checkingSources" ? "waiting" : "uncertain",
            ...(claim.phase === "claiming" ? { claimUncertain: true } : {}),
            ...(claim.phase === "developing" ? { interruptedDevelopment: true } : {}),
          })));
          const recovered = stored.checkpoint<IssueProposal>("github-proposals:a/b").load();
          assert.deepEqual(recovered, proposals.map(proposal => ({ ...proposal, status: "uncertain",
            error: recovered.find(item => item.id === proposal.id)?.error })));
          assert.deepEqual(rows("github-proposals:a/b").map(row => row.version), [1, 1]);
        } finally { stored.close(); }
      }
      assert.deepEqual(calls, { assign: 0, model: 0, verify: 0, account: 0, read: 0, candidates: 0 });
    } finally { writer.close(); }
  });
});

test("扁平 v1 认领恢复保留交接证据与续修可选字段的缺失语义", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-claim-state-"));
  const database = join(directory, "workbench.sqlite");
  let audit = openActivityStore(database);
  const tracker: IssueTracker = {
    repo: "a/b", candidates: async () => assert.fail("重启读取不应调用 GitHub"),
    read: async () => assert.fail("重启读取不应调用 GitHub"), account: async () => assert.fail("重启读取不应调用 GitHub"),
    assign: async () => assert.fail("重启读取不应重复指派"),
  };
  const claim: Claim = { number: 1, title: "旧续修", url: "https://github.com/a/b/issues/1", state: "OPEN", assignees: ["owner"],
    pulls: [], syncedAt: 0, requestId: "approved", phase: "submitted", claimedBy: "owner", account: "owner",
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: "revision" },
    reviewFix: { from: "head", state: "running" },
    repairContinuation: { repairId: "repair", head: "head", rounds: [{ failure: "failure", diagnostics: [], candidate: "candidate" }] },
    sourceHandoff: {
      proof: { original: "base", execution: "revision", producers: [], changedPaths: [], blobs: [] },
      finding: { status: "pass", summary: "旧复核", evidence: [], ticket: "T1", revision: "revision", paths: [], sourceDigest: "digest" },
    },
  };
  try {
    assert.ok(audit.checkpoint<Claim>("github-issues:a/b").save("1", claim));
    audit.close();
    audit = openActivityStore(database);
    const checkpoint = audit.checkpoint<Claim>("github-issues:a/b");
    const dispatch = createIssueDispatch(tracker, checkpoint, async () => assert.fail("重启读取不应派发"), audit.record, 1);
    try {
      const restored = dispatch.amendmentClaim(1);
      assert.deepEqual(restored, { ...claim, reviewFix: { from: "head", state: "failed" } });
      assert.deepEqual(checkpoint.load(), [restored]);
      assert.equal(Object.hasOwn(restored ?? {}, "target"), false);
      assert.equal(Object.hasOwn(restored ?? {}, "deviceWait"), false);
      assert.equal(Object.hasOwn(restored?.sourceHandoff ?? {}, "upstreamIssueRevisions"), false);
      assert.equal(Object.hasOwn(restored?.reviewFix ?? {}, "replayedCandidate"), false);
      assert.equal(Object.hasOwn(restored?.repairContinuation ?? {}, "integrationRevision"), false);
    } finally { await dispatch.close(); }
  } finally {
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("SQLite 审计事件写入失败时回滚同一次状态更新", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-checkpoint-atomic-"));
  const database = join(directory, "workbench.sqlite");
  const audit = openActivityStore(database);
  const writer = new DatabaseSync(database);
  try {
    const checkpoint = audit.checkpoint<{ value: string }>("atomic");
    assert.ok(checkpoint.save("row", { value: "original" }, { kind: "request.submitted", details: { text: "原需求" } }));
    writer.exec(`CREATE TRIGGER fail_audit BEFORE INSERT ON activity_events
      WHEN NEW.kind = 'phase.started' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    assert.equal(checkpoint.save("row", { value: "changed" }, { kind: "phase.started" }), false);
    assert.deepEqual(checkpoint.load(), [{ value: "original" }]);
    assert.deepEqual(audit.report(1).recent.map(event => event.kind), ["request.submitted"]);
    writer.exec("DROP TRIGGER fail_audit");
    assert.ok(checkpoint.save("row", { value: "changed" }, { kind: "phase.started" }));
    assert.deepEqual(checkpoint.load(), [{ value: "changed" }]);
    assert.deepEqual(audit.report(1).recent.map(event => event.kind), ["phase.started", "request.submitted"]);
  } finally {
    writer.close();
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("决策终态写入失败时关闭原路由，恢复存储后只补写一次", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-decision-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "audit.sqlite");
  const audit = openActivityStore(database);
  const writer = new DatabaseSync(database);
  t.after(() => { writer.close(); audit.close(); });
  const store = audit.checkpoint<DecisionCard>("decisions");
  const requestId = randomUUID();
  let publish: (event: CodexAttemptEvent) => void = () => assert.fail("会话尚未启动");
  let deliveries = 0;
  const createInbox = () => createCodexInbox(directory, { limit: 1, answerMaxLength: 100, store, startAttempt: options => {
    publish = options.onEvent;
    return { answerQuestions() { deliveries += 1; return true; }, output: () => undefined,
      finished: new Promise(() => {}), close() {} };
  } });
  const inbox = createInbox();
  assert.equal(inbox.begin("核对决策终态"), 200);
  publish({ kind: "question-requested", requestId,
    questions: [{ id: "choice", title: "选项", prompt: "选一个", options: [], allowCustom: true }] });
  writer.exec(`CREATE TRIGGER fail_decision_answer BEFORE INSERT ON activity_events
    WHEN NEW.kind = 'decision.answered' BEGIN SELECT RAISE(FAIL, 'test'); END;`);
  assert.equal(inbox.submit(requestId, { choice: "选择" }), 503);
  assert.equal(inbox.snapshot().requests[0]?.status, "pending");
  assert.equal(deliveries, 0);
  writer.exec("DROP TRIGGER fail_decision_answer");
  assert.equal(inbox.submit(requestId, { choice: "选择" }), 200);
  writer.exec(`CREATE TRIGGER fail_decision_terminal BEFORE INSERT ON activity_events
    WHEN NEW.kind = 'decision.updated' BEGIN SELECT RAISE(FAIL, 'test'); END;`);
  publish({ kind: "question-cleared", requestId });
  assert.equal(inbox.snapshot().requests[0]?.status, "uncertain");
  assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, true);
  assert.equal(store.load()[0]?.status, "submitted");
  assert.equal(inbox.submit(requestId, { choice: "重复" }), 409);
  assert.equal(deliveries, 1);
  writer.exec("DROP TRIGGER fail_decision_terminal");
  assert.equal(inbox.snapshot().requests[0]?.status, "closed");
  assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, undefined);
  assert.equal(store.load()[0]?.status, "closed");
  assert.equal(createInbox().snapshot().requests[0]?.status, "closed");
  assert.equal(audit.report(1).recent.filter(event => event.kind === "decision.updated").length, 1);
  assert.equal(deliveries, 1);
});

test("重启后存储仍不可写时，从最后保存的答复意图显示待核对", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-decision-restart-"));
  const database = join(directory, "audit.sqlite");
  const audit = openActivityStore(database);
  const writer = new DatabaseSync(database);
  try {
    const store = audit.checkpoint<DecisionCard>("decisions");
    const id = randomUUID();
    assert.ok(store.save(id, { id, session: "原会话", title: "已提交问题", prompt: "验收请求",
      questions: [], status: "submitted", answers: { choice: "命中原会话" }, timeline: [] }));
    writer.exec(`CREATE TRIGGER fail_recovered_terminal BEFORE INSERT ON activity_events
      WHEN NEW.kind = 'decision.updated' BEGIN SELECT RAISE(FAIL, 'test'); END;`);
    const inbox = createCodexInbox(directory, { limit: 1, answerMaxLength: 100, store,
      startAttempt: () => assert.fail("重启不得启动原决策会话") });
    assert.equal(inbox.snapshot().requests[0]?.status, "uncertain");
    assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, true);
    assert.equal(store.load()[0]?.status, "submitted");
    assert.equal(inbox.submit(id, {}), 409);
    writer.exec("DROP TRIGGER fail_recovered_terminal");
    assert.equal(inbox.snapshot().requests[0]?.terminalSavePending, undefined);
    assert.equal(store.load()[0]?.status, "uncertain");
    assert.equal(audit.report(1).recent.filter(event => event.kind === "decision.updated").length, 1);
  } finally {
    writer.close();
    audit.close();
    await rm(directory, { recursive: true, force: true });
  }
});
