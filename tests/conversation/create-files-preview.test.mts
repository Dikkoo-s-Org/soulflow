import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import { openActivityStore } from "../../src/audit/store.mts";
import { assertGitPathMissing } from "../../src/connections/git/sources.mts";
import type { IssueTracker } from "../../src/connections/issue-tracker.mts";
import { reviewedSelection, type ConversationDeliveryPlanner } from "../../src/planning/conversation/delivery-loop.mts";
import { qualityCurrent, type PlannedTicket, type QualityReviewer, type TicketSourceReviewer } from "../../src/planning/tickets/quality.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { storedProposalField } from "../../src/workbench/conversation/proposal.mts";
import { approveCreation, decline, publicationBatch, publicationQuestion } from "../../src/workbench/conversation/publication.mts";
import { passingQualityReview, qualityReviewOutput, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { preparePublicationRepository } from "./fixtures/environment.mts";

const revision = "a".repeat(40);
const draft: PlannedTicket = {
  id: "T1", title: "校验拟新增文件", instructions: "为研究样本建立清单。",
  paths: ["src/research.mts"], sources: ["docs/research.md"], dependsOn: [], criteria: ["AC-1"], validation,
  delivery: { outcome: "用户能核对样本清单", priorityReason: "先交付清单", prerequisites: [] },
};
const createFiles = ["config/research/sources/skill.json", "docs/acceptance/research/sample-manifest.md"] as const;
const preview = { ...draft, createFiles, sources: [...(draft.sources ?? []), ...draft.paths] };
const sibling: PlannedTicket = { ...draft, id: "T2", title: "核对第二类样本",
  paths: ["src/other-research.mts"], sources: ["docs/other-research.md"] };

async function settledProposal(checkpoint: Checkpoint<IssueProposal>) {
  const signal = AbortSignal.timeout(10_000);
  for (;;) {
    const proposal = checkpoint.load(storedProposalField).at(-1);
    if (proposal && ["pending", "blocked", "uncertain"].includes(proposal.status)) return proposal;
    await delay(10, undefined, { signal });
  }
}

test("新建清单进入授权预览和批次复核，批准及恢复均在保存和外部写入前拦截", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-plan-new-files-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { sourceRepo, revision: base, git } = await preparePublicationRepository(directory);
  assert.ok(sourceRepo);
  const occupied = join(sourceRepo, createFiles[1]);
  await mkdir(dirname(occupied), { recursive: true });
  await writeFile(occupied, "在冻结提交之后出现的文件");
  git("add", "--", createFiles[1]);
  git("commit", "--quiet", "-m", "occupy path after frozen commit");
  assert.notEqual(git("rev-parse", "HEAD"), base);
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const activity = openActivityStore(":memory:");
  t.after(() => activity.close());
  const checkpoint = activity.checkpoint<IssueProposal>("proposals");
  const save = t.mock.method(checkpoint, "save");
  const write = t.mock.fn(async () => { throw Error("意外的建单、认领或派发请求"); });
  const tracker: IssueTracker = { repo: "a/b", candidates: async () => [], read: write, assign: write,
    account: async () => "login", creation: { create: write, findCreated: write } };
  const sourceReads: string[] = [];
  const verified: string[] = [];
  const open = (sourceReview = false) => {
    const delivery = createConversationDelivery({ permits: () => true, suggest: async () => [], claimApproved: write },
      checkpoint, async () => "new", async (...args) => {
        assert.deepEqual(verified, createFiles);
        return passingQualityReview(...args);
      },
      async (_revision, paths) => {
        assert.deepEqual(verified, createFiles);
        sourceReads.push(...paths);
        return Object.fromEntries(paths.map(path => [path, "冻结的源码"]));
      }, { connection: () => tracker, publish: write, draft: async () => ({ tickets: [preview, sibling], batchAcceptance: [] }),
        ...(sourceReview ? { sourceReview: { concurrency: 1, reviewer: passFrozenSources } } : {}),
        async verifyCreatePath(revision, path, signal) {
          assert.equal(revision, base);
          await assertGitPathMissing(sourceRepo, revision, path, signal);
          verified.push(path);
        } });
    t.after(() => delivery.close());
    return delivery;
  };
  const delivery = open();
  assert.equal(delivery.begin(flow, "项目计划"), true);
  const pending = await settledProposal(checkpoint);
  assert.equal(pending.status, "pending");
  const member = flow.requestedBy;
  assert.ok(member);
  const [card] = delivery.cards([flow], member);
  assert.ok(card);
  assert.ok(card.prompt.includes(`允许修改：${draft.paths.join("、")}`));
  assert.ok(card.prompt.includes(`拟新建：${createFiles.join("、")}`));
  assert.deepEqual(card.prompt.split("\n").filter(line => line.startsWith("只读资料：")),
    ["只读资料：docs/research.md", "只读资料：docs/other-research.md"]);
  assert.deepEqual(new Set(sourceReads), new Set([...preview.paths, ...preview.sources, ...sibling.paths, ...(sibling.sources ?? [])]));
  assert.match(card.questions[0]?.prompt ?? "", /在冻结提交中缺失/);
  assert.deepEqual(card.questions[0]?.options.map(option => option.label), [decline]);

  const { quality, creationProof, ...unverified } = pending;
  assert.ok(quality && creationProof);
  assert.deepEqual(creationProof, { revision: base, tickets: [{ ticket: preview.id, paths: [...createFiles] }] });
  assert.equal(qualityCurrent(pending.quality, flow, reviewedSelection(pending)), true);
  const approve = { authorization: approveCreation };
  const beforeApproval = save.mock.callCount();
  assert.equal(await delivery.answer(card.id, member, approve, [flow]), 409);
  assert.equal(save.mock.callCount(), beforeApproval);
  assert.deepEqual(checkpoint.load(storedProposalField), [pending]);
  assert.equal(delivery.locks(flow.id), false);
  assert.equal(await delivery.answer(card.id, member, { authorization: decline }, [flow]), 200);
  assert.equal(checkpoint.load(storedProposalField)[0]?.status, "declined");
  assert.equal(delivery.locks(flow.id), false);

  const revisedPaths = [createFiles[0], "docs/research-changed.md"];
  const revisedDrafts = [{ ...preview, createFiles: revisedPaths }, sibling];
  const { createFiles: _removedPaths, ...withoutPaths } = preview;
  for (const changed of [
    { ...pending, drafts: revisedDrafts },
    { ...pending, drafts: revisedDrafts, creationProof: { revision: base, tickets: [{ ticket: preview.id, paths: revisedPaths }] } },
    { ...unverified, quality },
    { ...unverified, quality, drafts: [withoutPaths, sibling] },
    { ...pending, creationProof: { ...creationProof, revision } },
    { ...pending, creationProof: { ...creationProof, tickets: [{ ticket: sibling.id, paths: [...createFiles] }] } },
  ]) {
    assert.equal(qualityCurrent(pending.quality, flow, reviewedSelection(changed)), false);
    for (const sourceReview of [false, true]) {
      assert.equal(checkpoint.save(pending.id, changed), true);
      const stale = open(sourceReview);
      assert.deepEqual(stale.cards([flow], member), []);
      const recovered: IssueProposal | undefined = checkpoint.load(storedProposalField)[0];
      assert.equal(recovered?.status, "uncertain");
      assert.match(recovered?.error ?? "", /冻结证明或原复核结果已失效/);
      assert.equal(recovered?.creationProof, undefined);
      const beforeStale = save.mock.callCount();
      assert.equal(await stale.answer(card.id, member, approve, [flow]), 409);
      assert.equal(save.mock.callCount(), beforeStale);
    }
  }

  const interrupted = { ...pending, status: "uncertain" as const, approvedAt: Date.now(), published: [10, 11] };
  assert.equal(checkpoint.save(pending.id, interrupted), true);
  const restored = open();
  assert.equal(restored.locks(flow.id), true);
  const beforeResume = save.mock.callCount();
  assert.equal(await restored.resumePublication(flow, member), 409);
  assert.equal(save.mock.callCount(), beforeResume);
  assert.deepEqual(checkpoint.load(storedProposalField), [interrupted]);
  for (const number of interrupted.published) {
    assert.equal(restored.reviewScope({ number, requestId: pending.id, claimedBy: member,
      approval: { flowId: flow.id, planId: pending.planId, version: pending.version, issueRevision: revision, quality },
    }, flow), undefined);
  }
  assert.equal(write.mock.callCount(), 0);
});

test("检查点保留合法新建清单，缺省和空清单保持原授权及发布格式", t => {
  const activity = openActivityStore(":memory:");
  t.after(() => activity.close());
  const checkpoint = activity.checkpoint<object>("proposals");
  const proposal: IssueProposal = { id: "batch", flowId: "flow", actor: "member", planId: "plan", version: 1, base: revision,
    status: "reviewing", createdAt: 0, items: [], drafts: [draft] };
  const empty = { ...proposal, drafts: [{ ...draft, createFiles: [] }] };
  assert.deepEqual(publicationQuestion(empty), publicationQuestion(proposal));
  assert.deepEqual(publicationBatch(empty, empty.drafts).drafts, publicationBatch(proposal, [draft]).drafts);
  for (const record of [proposal, empty, { ...proposal, drafts: [preview] }]) {
    assert.equal(checkpoint.save(proposal.id, record), true);
    assert.deepEqual(checkpoint.load(storedProposalField), [record]);
  }
  for (const invalid of ["src/new.mts", ["src/new.mts", 42], null]) {
    assert.equal(checkpoint.save(proposal.id, { ...proposal, drafts: [{ ...draft, createFiles: invalid }] }), true);
    assert.throws(() => checkpoint.load(storedProposalField), /field=drafts/);
  }
  for (const invalid of [null, { revision, tickets: [{ ticket: draft.id, paths: [42] }] }]) {
    assert.equal(checkpoint.save(proposal.id, { ...proposal, creationProof: invalid }), true);
    assert.throws(() => checkpoint.load(storedProposalField), /field=creationProof/);
  }
});

test("冻结查询缺失或失败时停止复核，重试重新验证整张工单", async t => {
  for (const missing of [true, false]) await t.test(missing ? "未接入 Git 查询" : "末路径无法读取并重试", async t => {
    const checked: string[] = [];
    let fail = true;
    const generate = t.mock.fn(async () => ({ tickets: [preview], batchAcceptance: [] }));
    const reviewSource = t.mock.fn(passFrozenSources);
    const verifyCreatePath: ConversationDeliveryPlanner["verifyCreatePath"] = missing ? undefined : async (base, path) => {
      assert.equal(base, revision);
      checked.push(path);
      if (fail && path === createFiles[1]) throw Error("Git query failed");
    };
    const { service, flow, checkpoint, review, readSources, write } = await proofHarness(t, revision, {
      draft: generate,
      sourceReview: { concurrency: 1, reviewer: reviewSource },
      ...(verifyCreatePath ? { verifyCreatePath } : {}),
    });
    assert.equal(service.begin(flow, "项目计划"), true);
    const failed = await settledProposal(checkpoint);
    assert.equal(failed.status, "uncertain");
    assert.equal(failed.creationProof, undefined);
    assert.equal(failed.quality, undefined);
    assert.deepEqual(service.cards([flow], "member"), []);
    assert.equal(review.mock.callCount(), 0);
    assert.equal(reviewSource.mock.callCount(), 0);
    assert.equal(readSources.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    if (missing) assert.match(failed.error ?? "", /无法校验冻结提交/);
    else {
      assert.ok(failed.error?.includes(createFiles[1]));
      assert.deepEqual(checked, createFiles);
      fail = false;
      assert.equal(service.begin(flow, "项目计划", true), true);
      const settled = await settledProposal(checkpoint);
      assert.notEqual(settled.id, failed.id);
      assert.equal(settled.status, "pending");
      assert.deepEqual(checked, [...createFiles, ...createFiles]);
      assert.equal(generate.mock.callCount(), 2);
      assert.equal(reviewSource.mock.callCount(), 1);
      assert.equal(review.mock.callCount(), 1);
    }
  });
});

test("[#616 AC-3] 修订原样返回时保留阻断和首轮证据，不重复送审", async t => {
  const reviewSource = t.mock.fn(passFrozenSources);
  const generate = t.mock.fn(async () => ({ tickets: [structuredClone(preview)], batchAcceptance: [] }));
  const { service, flow, checkpoint, review, write } = await proofHarness(t, "a".repeat(40), {
    draft: generate, sourceReview: { concurrency: 1, reviewer: reviewSource },
    async verifyCreatePath() {},
  }, async packet => {
    const initial = qualityReviewOutput(packet);
    return JSON.stringify({ ...initial, verification: { ...initial.verification, status: "block", summary: "缺少恢复验证" } });
  });
  assert.equal(service.begin(flow, "项目计划"), true);
  const blocked = await settledProposal(checkpoint);
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.error ?? "", /缺少恢复验证/);
  assert.equal(blocked.quality?.sourceChecks?.length, 1);
  assert.ok(blocked.creationProof);
  assert.equal(generate.mock.callCount(), 2);
  assert.equal(reviewSource.mock.callCount(), 1);
  assert.equal(review.mock.callCount(), 1);
  assert.equal(write.mock.callCount(), 0);
});

test("修订清单中的目标在冻结 Git 提交已存在时，丢弃旧证明并拦截第二轮复核", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-correct-new-files-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { sourceRepo, git } = await preparePublicationRepository(directory);
  assert.ok(sourceRepo);
  const target = join(sourceRepo, createFiles[1]);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, "已占用的路径");
  git("add", "--", createFiles[1]);
  git("commit", "--quiet", "-m", "occupy revised path in frozen commit");
  const base = git("rev-parse", "HEAD");
  const checked: string[] = [];
  const reviewSource = t.mock.fn(passFrozenSources);
  const { service, flow, checkpoint, review, write } = await proofHarness(t, base, {
    draft: async (_flow, _id, correction) => ({ tickets: [
      correction ? preview : { ...preview, createFiles: [createFiles[0]] },
    ], batchAcceptance: [] }),
    sourceReview: { concurrency: 1, reviewer: reviewSource },
    async verifyCreatePath(revision, path, signal) {
      assert.equal(revision, base);
      checked.push(path);
      await assertGitPathMissing(sourceRepo, revision, path, signal);
    },
  }, async packet => {
    const review = qualityReviewOutput(packet);
    return JSON.stringify({ ...review, verification: { ...review.verification, status: "block", summary: "待补齐验证步骤" } });
  });
  assert.equal(service.begin(flow, "项目计划"), true);
  const failed = await settledProposal(checkpoint);
  assert.equal(failed.status, "uncertain");
  assert.equal(failed.corrected, true);
  assert.deepEqual(failed.drafts?.[0]?.createFiles, createFiles);
  assert.equal(failed.creationProof, undefined);
  assert.equal(failed.quality, undefined);
  assert.ok(failed.error?.includes(createFiles[1]));
  assert.deepEqual(checked, [createFiles[0], ...createFiles]);
  assert.equal(reviewSource.mock.callCount(), 1);
  assert.equal(review.mock.callCount(), 1);
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(service.cards([flow], "member"), []);
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("show", `${base}:${createFiles[1]}`), "已占用的路径");
});

const passFrozenSources: TicketSourceReviewer = async packet => {
  const [entry] = Object.entries(packet.references);
  assert.ok(entry);
  const [ref, quote] = entry;
  return JSON.stringify({ status: "pass", summary: "夹具源码复核通过", evidence: [{ ref, quote }] });
};

async function proofHarness(t: TestContext, base: string, planner: ConversationDeliveryPlanner,
  reviewer: QualityReviewer = passingQualityReview) {
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const activity = openActivityStore(":memory:");
  const checkpoint = activity.checkpoint<IssueProposal>("proposals");
  const write = t.mock.fn(async () => { throw Error("意外的外部写入"); });
  const review = t.mock.fn(reviewer);
  const readSources = t.mock.fn(async (_revision: string, paths: string[]) =>
    Object.fromEntries(paths.map(path => [path, "冻结的源码"])));
  const tracker: IssueTracker = { repo: "a/b", candidates: async () => [], read: write, assign: write,
    account: async () => "login", creation: { create: write, findCreated: write } };
  const service = createConversationDelivery({ permits: () => true, suggest: async () => [], claimApproved: write }, checkpoint,
    async () => "new", review, readSources, { ...planner, publish: write, connection: () => tracker });
  t.after(async () => {
    await service.close();
    activity.close();
  });
  return { service, flow, checkpoint, review, readSources, write };
}
