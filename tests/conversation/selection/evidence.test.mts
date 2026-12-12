import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { issueRevision, type DeliveryTracker, } from "../../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, } from "../../../src/planning/conversation/flow.mts";
import { readGitHubSelection } from "../../../src/planning/github-selection.mts";
import { type PlannedTicket, qualityPacket, qualityReviewLimits, reviewQuality } from "../../../src/planning/tickets/quality.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { createCodexQualityReviewer } from "../../../src/workbench/review-adapters/quality.mts";
import { passingQualityReview, qualityReviewOutput, readyQualityFlow, validation } from "../../fixtures/planning-quality.mts";
import { makeIssue, available, route, readable, up, down } from "../fixtures/batch.mts";

test("仓库迁移后旧链接声明的前置仍约束选单", () => {
  const current = "https://github.com/organization/renamed/issues/2";
  const previous = "https://github.com/a/b/issues/2";
  const candidate = { ...makeIssue(2, "依赖：https://github.com/a/b/issues/1"), url: current, previousUrl: previous };
  const choices = [makeIssue(1), candidate];
  const select = (rows: object[]) => readGitHubSelection(JSON.stringify({ issues: rows }), choices, available, ["AC-1"], readable);
  assert.throws(() => select([up, { ...down, dependsOn: [] }]), /候选资料/);
  assert.deepEqual(select([up, down]).map(item => item.dependsOn), [[], [1]]);
});

test("批量认领先核对所有 Issue 内容，变更时不执行外部写操作", async () => {
  const items = [makeIssue(1), makeIssue(2)];
  const changed = makeIssue(2, "需求已变化。");
  let writes = 0;
  const tracker: DeliveryTracker = { repo: "a/b", account: async () => "login", read: async n => n === 1 ? makeIssue(1) : changed,
    candidates: async () => items, assign: async () => { writes++; }, delivery: {
      checkout: async () => assert.fail("不得执行"), find: async () => undefined, publish: async () => assert.fail("不得发布"),
    } };
  const github = createIssueDispatch(tracker, { load: (): Claim[] => [], save: () => true },
    async () => assert.fail("不得执行"), () => true, 1, new Map(), {
      specs: new Map(), conversation: true, pollMs: 60_000, prepare: async () => assert.fail("不得执行"),
    });
  try {
    await assert.rejects(github.claim("manual", "member"), /待决策/);
    await assert.rejects(github.claimApproved("id", "member", new Map(items.map(item => [item.number,
      { instructions: "已确认", files: up.files, dependsOn: [], issueRevision: issueRevision(item) }])),
      { flowId: "flow", planId: "plan", version: 1 }), /改变|变化/);
    assert.equal(writes, 0);
  } finally { await github.close(); }
});

test("有验收编号但验证不对应时，不生成 GitHub 授权卡，也不认领", async () => {
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const item = makeIssue(1);
  const checks = [{ criterion: "AC-1", procedure: "首次确认纪要", expected: "发送一次待办" }];
  const store = new Map<string, IssueProposal>();
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [item],
    claimApproved: async () => assert.fail("未经复核不能认领"),
  }, { load: () => [...store.values()], save(id, value) { store.set(id, structuredClone(value)); return true; } },
  async () => readGitHubSelection(JSON.stringify({ issues: [{ ...up, validation: checks }] }), [item], available, ["AC-1"], readable),
  async packet => JSON.stringify({
    ...qualityReviewOutput(packet),
    verification: { status: "block", summary: "首次确认没有验证重复确认的幂等行为 sk-abcdefghijklmnop",
      evidence: [{ ref: "test:1:AC-1", quote: "首次确认纪要" }] },
  }), async () => ({ [route]: "只读参考", "src/main.mts": "可编辑源码" }));
  try {
    assert.equal(service.begin(flow, "首版"), true);
    await setImmediate();
    const status = service.statuses([flow], "member")[0];
    assert.equal(status?.status, "blocked");
    assert.match(status.error ?? "", /幂等/);
    assert.deepEqual(status.quality?.checks.verification, {
      status: "block", summary: "首次确认没有验证重复确认的幂等行为 [已隐藏凭据]",
      evidence: [{ ref: "test:1:AC-1", quote: "首次确认纪要" }],
    });
    assert.deepEqual(service.statuses([flow], "other"), []);
    assert.deepEqual(service.cards([flow], "member"), []);
    const id = store.keys().next().value;
    assert.ok(id);
    assert.equal(await service.answer(id, "member", { authorization: "授权执行并开草稿 PR" }, [flow]), 409);
  } finally { await service.close(); }
});

const legacyMissingBatchSources = "工单校验未通过：部分源码无法装入复核资料，请缩小范围后重新选单。";

test("GitHub 整单纠正沿用原批次和源码复核，只有通过才向原成员出授权卡", async t => {
  const wrongQuote = "这段合规长度的引文没有出现在对应的固定资料正文中。";
  const scenarios = [
    { name: "首轮直接通过", result: "pending", rounds: 1 },
    { name: "修正后通过", result: "pending", rounds: 2 },
    { name: "修正后另一个引文无效", result: "uncertain", rounds: 2, diagnostic: /evidence\.evidence\[1\]\.quote/ },
    { name: "修正后缺少验收依据", result: "uncertain", rounds: 2, diagnostic: /每项验收/ },
    { name: "修正后缺少关联 Issue 引文", result: "uncertain", rounds: 2, diagnostic: /关联 Issue 正文/ },
    { name: "修正后缺少逐单结论", result: "uncertain", rounds: 2, diagnostic: /缺少逐单拆分/ },
    { name: "修正后逐单没有自身引用", result: "uncertain", rounds: 2, diagnostic: /未引用 T1/ },
    { name: "首轮业务阻塞", result: "blocked", rounds: 1, diagnostic: /范围已变更/ },
    { name: "首轮引用不存在", result: "uncertain", rounds: 1, diagnostic: /必须是 references/ },
    { name: "首轮 JSON 无效", result: "uncertain", rounds: 1, diagnostic: /质量复核，可以重试/ },
    { name: "首轮引文类型错误", result: "uncertain", rounds: 1, diagnostic: /长度须为/ },
    { name: "首轮引文过短", result: "uncertain", rounds: 1, diagnostic: /长度须为/ },
    { name: "首轮引文过长", result: "uncertain", rounds: 1, diagnostic: /长度须为/ },
    { name: "复核开工后取消", result: "uncertain", rounds: 1, diagnostic: /质量复核，可以重试/ },
    { name: "本地适配器仍只复核一次", result: "uncertain", rounds: 1, diagnostic: /scope\.evidence\[0\]\.quote/ },
  ] as const;
  for (const scenario of scenarios) await t.test(scenario.name, async () => {
    const { name, result, rounds } = scenario;
    const flow = await readyQualityFlow();
    const base = "a".repeat(40);
    const existing = { ...makeIssue(70, "成员可以回读已交付的待办历史。"), state: "CLOSED" as const };
    const [source] = snapshotIssueCandidates([existing]);
    const acceptance = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
      ?.sections.find(section => section.title === "验收条件");
    assert.ok(source && acceptance);
    acceptance.text += "\n成员可以回读已交付的待办历史。";
    flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" },
      relatedIssues: [{ number: existing.number, url: existing.url, status: "read", state: existing.state, assigned: false, source }] };
    const batchAcceptance = [{ criterion: "AC-2", owner: "related-issue" as const, issue: existing.number, basis: existing.body,
      procedure: "在待办历史查看原回执", expected: "原回执可读" }];
    const draft: PlannedTicket = { id: "T1", title: "确认一次发送", instructions: "核对发送调用", criteria: ["AC-1"], validation,
      paths: ["src/main.mts"], dependsOn: [], delivery: { outcome: "成员重复确认后只收到一条待办",
        priorityReason: "先验证核心结果", prerequisites: [] } };
    const rows = new Map<string, IssueProposal>();
    const calls: { prompt: string; packet?: string; envelope: unknown }[] = [];
    const opening: string[] = [];
    let cancelReview: (() => void) | undefined;
    let sourceCalls = 0;
    const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], account: async () => "member",
      read: async () => assert.fail("未授权"), assign: async () => { opening.push("assign"); },
      creation: { create: async () => assert.fail("未授权不得建单"), findCreated: async () => [] },
      delivery: { checkout: async () => assert.fail("未授权不得执行"), publish: async () => assert.fail("未授权不得发布"), find: async () => undefined } };
    const review = createCodexQualityReviewer(process.cwd(), undefined, 5000, options => {
      const { prompt, untrustedContext, admissionGroup, outputSchema, outputMaxBytes } = options;
      assert.ok(untrustedContext);
      const packet = JSON.parse(untrustedContext) as Parameters<typeof qualityReviewOutput>[0];
      const output = qualityReviewOutput(packet);
      assert.equal(packet.revision, base);
      assert.equal(packet.sourceChecks?.[0]?.revision, base);
      calls.push({ prompt, packet: untrustedContext, envelope: { admissionGroup, outputSchema, outputMaxBytes } });
      if (calls.length === 1 && (rounds === 2 || name === "本地适配器仍只复核一次" || name === "复核开工后取消")) {
        output.scope.evidence[0] = { ref: "request", quote: wrongQuote };
      }
      if (name === "首轮业务阻塞") output.scope = { ...output.scope, status: "block", summary: "范围已变更" };
      if (name === "首轮引用不存在") output.scope.evidence[0] = { ref: "unknown", quote: wrongQuote };
      if (name === "首轮引文类型错误") return { finished: Promise.resolve("completed"), close() {},
        output: () => JSON.stringify({ ...output, scope: { ...output.scope, evidence: [{ ref: "request", quote: 1 }] } }) };
      if (name === "首轮引文过短") output.scope.evidence[0] = { ref: "request", quote: "短" };
      if (name === "首轮引文过长") output.scope.evidence[0] = {
        ref: "request", quote: "字".repeat(qualityReviewLimits.quoteCharacters + 1),
      };
      if (calls.length === 2 && name === "修正后另一个引文无效") {
        output.evidence.evidence[1] = { ref: `github:issue:${existing.number}`, quote: wrongQuote };
      }
      if (calls.length === 2 && name === "修正后缺少验收依据") output.verification.evidence = output.scope.evidence;
      if (calls.length === 2 && name === "修正后缺少关联 Issue 引文") {
        output.evidence.evidence = output.evidence.evidence.filter(({ ref }) => ref !== `github:issue:${existing.number}`);
      }
      if (calls.length === 2 && name === "修正后缺少逐单结论") output.breakdown = [];
      if (calls.length === 2 && name === "修正后逐单没有自身引用" && output.breakdown?.[0]) {
        output.breakdown[0].evidence = output.scope.evidence;
      }
      return { finished: Promise.resolve("completed"), close() {}, output() {
        if (name === "复核开工后取消") cancelReview?.();
        return name === "首轮 JSON 无效" ? "{" : JSON.stringify(output);
      } };
    }, name === "本地适配器仍只复核一次" ? undefined : "github");
    const service = createConversationDelivery({
      permits: () => true, suggest: async () => [],
      claimApproved: async () => { opening.push("claim"); },
    }, { load: () => [...rows.values()], save(id, row) { rows.set(id, structuredClone(row)); return true; } },
    async () => "new", review, async () => ({ "src/main.mts": "固定源码展示原服务只发送一次。" }),
    { draft: async () => ({ tickets: [draft], batchAcceptance }), publish: async () => assert.fail("未授权不得建单"),
      connection: () => tracker, sourceReview: { concurrency: 1, async reviewer(packet) {
        sourceCalls++;
        const ref = `repo:${draft.paths[0]}`;
        return JSON.stringify({ status: "pass", summary: "固定源码可支撑验收", evidence: [{ ref, quote: packet.references[ref] }] });
      } } });
    cancelReview = () => { void service.close(); };
    try {
      assert.equal(service.begin(flow, "首版"), true);
      while (["selecting", "reviewing"].includes(service.statuses([flow], "member")[0]?.status ?? "")) await setImmediate();
      assert.equal(calls.length, rounds);
      assert.equal(sourceCalls, 1);
      assert.doesNotMatch(calls[0]?.prompt ?? "", /上一份结论的引文/);
      if (rounds === 2) {
        assert.equal(calls[0]?.packet, calls[1]?.packet);
        assert.deepEqual(calls[0]?.envelope, calls[1]?.envelope);
        assert.match(calls[1]?.prompt ?? "", /scope\.evidence\[0\]\.quote.*逐字/);
      }
      assert.equal(rows.size, 1);
      const [stored] = rows.values();
      assert.ok(stored);
      assert.equal(stored.status, result);
      assert.equal((stored.quality?.sourceChecks ?? stored.sourceFindings)?.[0]?.status, "pass");
      assert.equal(service.statuses([flow], "member")[0]?.flowId, stored.flowId);
      assert.equal(service.cards([flow], "member").length, result === "pending" ? 1 : 0);
      assert.deepEqual(service.cards([flow], "other"), []);
      if ("diagnostic" in scenario) {
        assert.match(stored.error ?? "", scenario.diagnostic);
        assert.match(service.statuses([flow], "member")[0]?.error ?? "", scenario.diagnostic);
        assert.equal(await service.answer(stored.id, "member", { authorization: "授权创建 Issue、执行并开草稿 PR" }, [flow]), 409);
      }
      assert.deepEqual(opening, []);
    } finally { await service.close(); }
  });
});

test("源码未完整读入时保存失败原因并保留重试入口", async t => {
  for (const [label, failureReason, readSources] of [
    ["批次缺少源码", "missing-batch-sources", async () => ({ "src/main.mts": "编辑源码" })],
    ["读取异常恰好使用旧文案", "other", async () => { throw Error(legacyMissingBatchSources); }],
  ] as const) await t.test(label, async () => {
    const flow = await readyQualityFlow();
    flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" }, github: { status: "read" } };
    const issue = makeIssue(1);
    const saved = new Map<string, IssueProposal>();
    const service = createConversationDelivery({
      permits: () => true, suggest: async () => [issue], claimApproved: async () => assert.fail("不能认领"),
    }, { load: () => [], save(id, proposal) { saved.set(id, structuredClone(proposal)); return true; } },
    async () => readGitHubSelection(JSON.stringify({ issues: [up] }), [issue], available, ["AC-1"], readable),
    async () => assert.fail("必须加载全部源码才进入复核"), readSources);
    try {
      assert.equal(service.begin(flow, "首版"), true);
      await setImmediate();
      assert.equal(saved.size, 1);
      const proposal = [...saved.values()][0];
      assert.equal(proposal?.status, "uncertain");
      assert.equal(proposal?.failureReason, failureReason);
      assert.ok(proposal.error);
      assert.deepEqual(service.cards([flow], "member"), []);
      assert.equal(service.begin(flow, "首版", true), true);
    } finally { await service.close(); }
  });
});

test("逐单复核中断时仅为本版部分拦截意见开放原对话重规划", async () => {
  const flow = await readyQualityFlow();
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const base = "a".repeat(40);
  const path = "src/main.mts";
  flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const draft = { id: "T1", title: "核对发送", instructions: "核对真实调用", criteria: ["AC-1"],
    dependsOn: [], paths: [path], validation };
  const check = { ticket: "T1", revision: base, paths: [path], sourceDigest: "a".repeat(64), status: "block" as const,
    summary: "缺少固定提交上的调用入口", evidence: [{ ref: `repo:${path}`, quote: "固定源码" }] };
  const previous: IssueProposal = { id: "trial", flowId: flow.id, actor: "member", planId: plan.id, version: plan.version,
    base, items: [], drafts: [draft], status: "uncertain", createdAt: 1, sourceReviewRequired: true, sourceFindings: [check],
    error: "质量复核引用无法在本轮资料找到，可以重试。", sourceError: "第三张工单没有有效引文" };
  const quality = await reviewQuality(qualityPacket(flow, base, "partial", [draft]),
    { id: "partial", base, items: [draft] }, passingQualityReview, new AbortController().signal);
  const { sourceFindings: _unset, ...withoutSourceFindings } = previous;
  const records: IssueProposal[] = [
    previous, { ...previous, id: "empty", actor: "no-evidence", sourceFindings: [] },
    { ...withoutSourceFindings, id: "partial", actor: "quality-receipt", quality: { ...quality, sourceChecks: [check] } },
    { ...previous, id: "stale", actor: "stale", sourceFindings: [{ ...check, revision: "b".repeat(40) }] },
    { ...previous, id: "wrong-path", actor: "wrong-path", sourceFindings: [{ ...check, paths: ["src/other.mts"] }] },
    { ...previous, id: "finished", actor: "approved", approvedAt: 2 },
    { ...previous, id: "wrong-version", actor: "wrong-version", version: plan.version + 1 },
  ];
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => assert.fail(), claimApproved: async () => assert.fail(),
  }, { load: () => records, save: () => assert.fail("读取反馈不改变批次") },
  async () => assert.fail(), async () => assert.fail(), async () => ({}));
  try {
    const feedback = service.replanFeedback(flow, "member");
    assert.equal(feedback?.batchId, previous.id);
    assert.deepEqual(feedback?.sourcePaths, [path]);
    assert.match(feedback?.findings ?? "", /引用无法在本轮资料找到[\s\S]*T1 源码：缺少固定提交上的调用入口/);
    assert.deepEqual(service.replanFeedback(flow, "quality-receipt")?.sourcePaths, [path]);
    assert.deepEqual(service.cards([flow], "member"), []);
    for (const actor of ["other", "no-evidence", "stale", "wrong-path", "approved", "wrong-version"]) {
      assert.equal(service.replanFeedback(flow, actor), undefined, actor);
    }
  } finally { await service.close(); }
});

test("保留原未授权草稿，十张工单分别核对固定源码，缺一份即不能授权", { timeout: 5000 }, async t => {
  const flow = await readyQualityFlow("继续实施已经确认的需求");
  const base = "a".repeat(40);
  flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const drafts: PlannedTicket[] = Array.from({ length: 10 }, (_, index) => ({ id: `T${index + 1}`, title: `工单 ${index + 1}`,
    instructions: "单独回读一次交付结果。", dependsOn: index === 7 ? ["T7"] : [], criteria: ["AC-1"], validation,
    paths: [`src/feature-${index}.mts`], sources: [`tests/feature-${index}.test.mts`, `src/related-${index}.mts`],
    delivery: { outcome: index === 6 ? "提供已验证的回执查询接口" : `完成第 ${index + 1} 项验收`, priorityReason: "按确认的计划顺序安排",
      prerequisites: index === 7 ? [{ ticket: "T7", reason: "读取上游新增的回执查询接口。" }] : [] },
  }));
  const legacyFailure = { status: "uncertain", error: legacyMissingBatchSources } as const;
  for (const [label, missing, state] of [
    ["展示文案变化后按稳定原因续办", undefined,
      { status: "uncertain", failureReason: "missing-batch-sources", error: "原批次缺少可供复核的源码。" }],
    ["旧失败记录重启后续办", undefined, legacyFailure],
    ["某工单少读源码", drafts[6]?.sources?.[1], legacyFailure],
    ["旧待授权卡必须补复核", undefined, { status: "pending" }],
    ["其他失败使用相同文案时重新选单", undefined, { ...legacyFailure, failureReason: "other" }],
  ] as const) await t.test(label, async () => {
    const previousId = "previous-draft";
    const legacyQuality = state.status === "pending" ? await reviewQuality(qualityPacket(flow, base, previousId, drafts),
      { id: previousId, base, items: drafts }, passingQualityReview, new AbortController().signal) : undefined;
    const previous: IssueProposal = { id: previousId, flowId: flow.id, actor: "member", planId: plan.id, version: plan.version,
      base, items: [], drafts, createdAt: 1, ...state, ...(legacyQuality ? { quality: legacyQuality } : {}) };
    const reuseDrafts = previous.failureReason !== "other";
    const checkpoint = new Map([[previous.id, previous]]);
    const reads: string[][] = [];
    const seen: string[] = [];
    let active = 0;
    let maximum = 0;
    const tracker: DeliveryTracker = { repo: "a/b", candidates: async () => [], account: async () => "member",
      read: async () => assert.fail(), assign: async () => assert.fail(),
      creation: { create: async () => assert.fail("未授权不得建单"), findCreated: async () => [] },
      delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(), find: async () => undefined } };
    const service = createConversationDelivery({
      permits: () => true,
      suggest: async () => reuseDrafts ? assert.fail("已冻结草稿无需重新选单") : [],
      claimApproved: async () => assert.fail("未授权不得认领"),
    }, {
      load: () => [...checkpoint.values()], save(id, item) { checkpoint.set(id, structuredClone(item)); return true; },
    }, async () => reuseDrafts ? assert.fail("不生成别的草稿") : [], async (packet, signal) => {
      assert.equal(packet.sourceChecks?.length, missing ? 7 : 10);
      assert.match(packet.references["source-check:T1"] ?? "", /固定源码 src\/feature-0\.mts/);
      assert.equal(packet.tickets.length, 10);
      return passingQualityReview(packet, signal);
    }, async (revision, paths) => {
      assert.equal(revision, base);
      assert.equal(paths.length, 3);
      reads.push(paths);
      return Object.fromEntries(paths.filter(path => path !== missing).map(path => [path, `固定源码 ${path}`]));
    }, { draft: async () => assert.fail("不生成别的工单"), publish: async () => assert.fail("未授权不得建单"),
      connection: () => tracker, sourceReview: { concurrency: 2, async reviewer(packet) {
        active++;
        maximum = Math.max(maximum, active);
        seen.push(packet.ticket.id);
        assert.equal(packet.revision, base);
        assert.equal(packet.plan?.id, plan.id);
        assert.equal(packet.plan?.version, plan.version);
        assert.deepEqual(packet.upstream.map(parent => parent.delivery?.outcome), packet.ticket.id === "T8" ? ["提供已验证的回执查询接口"] : []);
        assert.equal(Object.keys(packet.references).length, 3);
        await setImmediate();
        active--;
        const ref = `repo:${packet.ticket.paths[0]}`;
        return JSON.stringify({ status: "pass", summary: "编辑范围支持验收", evidence: [{ ref, quote: packet.references[ref] }] });
      } } });
    try {
      assert.deepEqual(service.cards([flow], "member"), []);
      assert.equal(await service.answer(previous.id, "member", { authorization: "授权创建 Issue、执行并开草稿 PR" }, [flow]), 409);
      assert.equal(service.begin(flow, "首版", true), true);
      while (["selecting", "reviewing"].includes(service.statuses([flow], "member")[0]?.status ?? "")) await setImmediate();
      const recovered = checkpoint.get(previous.id);
      if (!reuseDrafts) {
        assert.equal(checkpoint.size, 2);
        assert.deepEqual(recovered, previous);
        assert.equal(service.statuses([flow], "member")[0]?.status, "empty");
        assert.deepEqual(reads, []);
        assert.deepEqual(service.cards([flow], "member"), []);
        return;
      }
      assert.deepEqual(recovered?.drafts, drafts);
      assert.equal(checkpoint.size, 1);
      assert.equal(maximum, 2);
      if (missing) {
        assert.equal(recovered?.status, "uncertain");
        assert.ok(recovered.error?.includes(`T7 的固定源码未完整读入（${missing}）`));
        assert.deepEqual(recovered.quality?.sourceChecks?.map(item => item.ticket), ["T1", "T2", "T3", "T4", "T5", "T6", "T8"]);
        assert.ok(!seen.includes("T7"));
        assert.deepEqual(service.cards([flow], "member"), []);
      } else {
        assert.equal(recovered?.status, "pending");
        assert.equal(reads.flat().length, 30);
        assert.deepEqual(recovered.quality?.sourceChecks?.map(item => item.ticket), drafts.map(item => item.id));
        assert.equal(service.cards([flow], "member")[0]?.id, previous.id);
      }
    } finally { await service.close(); }
  });
});

test("Issue 正文在规划后变化时不进入选单或授权", async () => {
  const flow = await readyQualityFlow();
  const item = makeIssue(1);
  flow.project = { repository: { revision: "a".repeat(40), commits: [] }, plan: { status: "read" },
    github: { status: "read" }, issueCandidates: snapshotIssueCandidates([item]) };
  const service = createConversationDelivery({
    permits: () => true, suggest: async () => [{ ...item, body: "规划之后的不同范围。" }],
    claimApproved: async () => assert.fail("不能认领已经变化的工单"),
  }, { load: () => [], save: () => true }, async () => assert.fail("不能使用非本轮冻结候选"),
  passingQualityReview, async () => ({}));
  try {
    assert.equal(service.begin(flow, "首版"), true);
    await setImmediate();
    assert.match(service.statuses([flow], "member")[0]?.error ?? "", /候选 Issue 已变化/);
    assert.deepEqual(service.cards([flow], "member"), []);
    flow.project.issueCandidates = [];
    assert.equal(service.begin(flow, "首版", true), true);
    await setImmediate();
    assert.match(service.statuses([flow], "member")[0]?.error ?? "", /候选 Issue 已变化/);
    assert.deepEqual(service.cards([flow], "member"), []);
  } finally { await service.close(); }
});

test("一次授权批量认领后，只派发就绪工单，合并后接续下游", async () => {
  const items = new Map([[1, makeIssue(1)], [2, makeIssue(2)]]);
  const records = new Map<string, Claim>();
  const started: number[] = [];
  const merge = "b".repeat(40);
  let upstreamMerged = false;
  const getItem = (number: number) => {
    const item = items.get(number);
    assert.ok(item);
    return item;
  };
  const tracker: DeliveryTracker = { repo: "a/b", account: async () => "login", read: async n => structuredClone(getItem(n)),
    candidates: async () => [...items.values()].filter(item => !item.assignees.length),
    assign: async (number, login) => { getItem(number).assignees = [login]; },
    delivery: {
      checkout: async () => assert.fail("由夹具提供工作区"),
      find: async (_branch, _head, knownPull) => knownPull === 101 ? { number: 101, url: "https://github.com/a/b/pull/101",
        state: upstreamMerged ? "MERGED" : "OPEN", ...(upstreamMerged ? { mergeCommit: merge } : {}) } : undefined,
      publish: async ({ issue }) => ({ number: 100 + issue, url: `https://github.com/a/b/pull/${100 + issue}`, state: "OPEN" }),
    } };
  const github = createIssueDispatch(tracker, { load: () => [...records.values()],
    save(id, c) { records.set(id, structuredClone(c)); return true; } }, async () => assert.fail("不得进入核验"),
  () => true, 2, new Map(), {
    specs: new Map(), conversation: true, pollMs: 60_000,
    prepare: async ({ number, branch, upstream }) => {
      assert.deepEqual(upstream, number === 2 ? [merge] : []);
      started.push(number);
      return { workspace: "fixture", branch, base: "main", head: "a".repeat(40) };
    },
  });
  try {
    const specs = new Map([up, down].map(({ number, instructions, files, dependsOn }) => [number, {
      instructions, files, dependsOn, issueRevision: issueRevision(getItem(number)),
    }]));
    await github.claimApproved("id", "member", specs, { flowId: "flow", planId: "plan", version: 1 });
    await setImmediate();
    assert.deepEqual(started, [1]);
    assert.equal(records.get("2")?.phase, "waiting");
    upstreamMerged = true;
    await github.refresh();
    await setImmediate();
    await github.refresh();
    assert.deepEqual(started, [1, 2]);
    assert.equal(records.get("2")?.pull?.number, 102);
  } finally { await github.close(); }
});

test("批次复核先读取逐单源码证据，技术拦截只在同版修订一次", async t => {
  for (const kind of ["pass-after-fix", "still-blocked", "scope-block", "resume-after-batch-failure"] as const) await t.test(kind, async () => {
    const flow = await readyQualityFlow();
    const base = "a".repeat(40);
    flow.project = { repository: { revision: base, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
    const proposalRows = new Map<string, IssueProposal>();
    const calls: string[] = [];
    let firstBatch = true;
    const fixture = { id: "T1", title: "核对独立验收", instructions: "查明发送时机", criteria: ["AC-1"], validation,
      paths: ["src/main.mts"], dependsOn: [], delivery: { outcome: "用户只收到一条待办", priorityReason: "核心结果", prerequisites: [] } };
    const tracker: DeliveryTracker = {
      repo: "a/b", candidates: async () => [], account: async () => "member", read: async () => assert.fail(), assign: async () => assert.fail(),
      creation: { create: async () => assert.fail("未授权不得创建"), findCreated: async () => [] },
      delivery: { checkout: async () => assert.fail("未授权不得执行"), find: async () => undefined, publish: async () => assert.fail() },
    };
    const service = createConversationDelivery({
      permits: () => true, suggest: async () => [], claimApproved: async () => assert.fail("未授权不得认领"),
    }, { load: () => [], save(id, p) { proposalRows.set(id, structuredClone(p)); return true; } }, async () => "new",
    async packet => {
      const title = packet.tickets[0]?.title;
      calls.push(`批次 ${title}`);
      assert.match(packet.references["source-check:T1"] ?? "", /固定提交中的接口/);
      assert.equal(packet.sourceChecks?.[0]?.revision, base);
      if (firstBatch && kind === "resume-after-batch-failure") {
        firstBatch = false;
        throw Error("独立质量复核暂不可用");
      }
      const result = qualityReviewOutput(packet);
      if (kind === "scope-block") return JSON.stringify({ ...result, scope: { ...result.scope, status: "block", summary: "产品范围有冲突" } });
      if (title === fixture.title || kind === "still-blocked") return JSON.stringify({ ...result,
        verification: { ...result.verification, status: "block", summary: "缺少并发确认验证" } });
      return JSON.stringify(result);
    }, async (revision, paths) => {
      assert.equal(revision, base);
      return Object.fromEntries(paths.map(path => [path, "固定提交中的接口"]));
    }, {
      async draft(snapshot, id, correction) {
        assert.equal(snapshot.project?.repository?.revision, base);
        assert.ok(proposalRows.has(id));
        if (!correction) return { tickets: [fixture], batchAcceptance: [] };
        assert.deepEqual(correction.tickets, [fixture]);
        assert.match(correction.findings, /缺少并发确认验证/);
        calls.push("修订");
        return { tickets: [{ ...fixture, title: "核对并发确认" }], batchAcceptance: [] };
      },
      publish: async () => assert.fail("未授权不得发布"), connection: () => tracker,
      sourceReview: { concurrency: 1, async reviewer(packet) {
        calls.push(`源码 ${packet.ticket.title}`);
        const ref = "repo:src/main.mts";
        return JSON.stringify({ status: firstBatch && kind === "resume-after-batch-failure" ? "block" : "pass",
          summary: "找到固定提交中的接口", evidence: [{ ref, quote: packet.references[ref] }] });
      } },
    });
    try {
      assert.equal(service.begin(flow, "首版"), true);
      while (["selecting", "reviewing"].includes(service.statuses([flow], "member")[0]?.status ?? "")) await setImmediate();
      if (kind === "resume-after-batch-failure") {
        const stalled = service.statuses([flow], "member")[0];
        assert.equal(stalled?.status, "uncertain");
        assert.equal(stalled?.sourceFindings?.[0]?.status, "block");
        assert.match(stalled?.error ?? "", /暂不可用/);
        assert.equal(service.cards([flow], "member").length, 0);
        assert.equal(service.begin(flow, "首版", true), true);
        while (["selecting", "reviewing"].includes(service.statuses([flow], "member")[0]?.status ?? "")) await setImmediate();
      }
      const expected = ["源码 核对独立验收", "批次 核对独立验收"];
      if (kind === "resume-after-batch-failure") expected.push("源码 核对独立验收", "批次 核对独立验收");
      if (kind !== "scope-block") expected.push("修订", "源码 核对并发确认", "批次 核对并发确认");
      assert.deepEqual(calls, expected);
      const ready = kind === "pass-after-fix" || kind === "resume-after-batch-failure";
      assert.equal(service.statuses([flow], "member")[0]?.status, ready ? "pending" : "blocked");
      assert.equal(service.cards([flow], "member").length, ready ? 1 : 0);
    } finally { await service.close(); }
  });
});
