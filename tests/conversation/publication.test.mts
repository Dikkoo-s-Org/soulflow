import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { DeliveryTracker, IssueDetail } from "../../src/connections/issue-tracker.mts";
import { openActivityStore } from "../../src/audit/store.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";
import type { PrepareIssue } from "../../src/delivery/execution-contracts.mts";
import type { createCodeWorkerPool, } from "../../src/execution/code-worker/pool.mts";
import { proveSourceHandoff } from "../../src/execution/issue/source-handoff.mts";
import { createConversationFlows, currentDevelopmentPlan, type StoredFlow } from "../../src/planning/conversation/flow.mts";
import type { BatchAcceptance, } from "../../src/planning/tickets/quality.mts";
import { snapshotIssueCandidates } from "../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../src/workbench/conversation/delivery.mts";
import { type Claim, createIssueDispatch } from "../../src/workbench/issue/dispatch.mts";
import { createPlannedIssuePublication, type IssuePublication } from "../../src/workbench/issue/publication.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { makeIssue, up, down } from "./fixtures/batch.mts";
import { openPublicationWorkbench, preparePublicationRepository } from "./fixtures/environment.mts";
import { exercisePublicationDeviceDispatch } from "./fixtures/device-dispatch.mts";

test("从新需求复核和授权，创建 Issue 后认领派发，重启后能找回丢失的建单回执", t => exerciseNewIssuePublication(t));

test("从 HTTP 受理回执重开故障环境，按原需求核对建单标记和开工次数", { timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-admission-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await exerciseNewIssuePublication(t, directory);
});

async function exerciseNewIssuePublication(t: TestContext, directory?: string) {
  const { sourceRepo, git, sourceText, revision, merge, head } = await preparePublicationRepository(directory);
  let flow = await readyQualityFlow("实现一个尚未建单的新需求。");
  const existing = { ...makeIssue(3, "支持 Markdown 预览并保持原文。"), state: "CLOSED" as const };
  const [source] = snapshotIssueCandidates([existing]);
  assert.ok(source);
  flow.project = { repository: { revision, commits: [] }, plan: { status: "read" }, github: { status: "read" },
    relatedIssues: [{ number: existing.number, url: existing.url, status: "read", state: existing.state, assigned: false, source }] };
  const acceptance = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
    ?.sections.find(section => section.title === "验收条件");
  assert.ok(acceptance);
  acceptance.text += "\n上游合并后下游自动启动\n项目文档的 Markdown 保持可预览";
  const batchAcceptance: BatchAcceptance[] = [
    { criterion: "AC-2", owner: "batch", issue: null, basis: null, procedure: "等待并合并上游 PR", expected: "下游只启动一次" },
    { criterion: "AC-3", owner: "related-issue", issue: 3, basis: "支持 Markdown 预览并保持原文。",
      procedure: "打开已交付的 Markdown 预览", expected: "格式正确，原文不变" },
  ];
  const planned = structuredClone(flow);
  const flowDatabase = directory && join(directory, "workbench.sqlite");
  let activity = flowDatabase ? openActivityStore(flowDatabase) : undefined;
  const authorization = `Basic ${Buffer.from(`member:${randomUUID()}`).toString("base64")}`;
  let workflow: ReturnType<typeof createConversationFlows> | undefined;
  function openWorkflow() {
    assert.ok(activity && planned.project);
    const evidence = planned.project;
    const service = createConversationFlows(async (current, phase) => {
      const attempt = service.claimAdmission(current.id);
      assert.ok(attempt && service.confirmAdmissionStart(current.id, attempt));
      const output = planned.outputs.find(item => item.title === phase.title);
      assert.ok(output);
      const sections = output.artifacts.flatMap(artifact => artifact.sections);
      return phase.fields.map(field => sections.find(section => section.title === field)?.text ?? "");
    }, 2, activity.record, async () => ({ evidence }), activity.checkpoint<StoredFlow>("flows"));
    service.openQueue(() => true);
    return service;
  }
  let proposals = new Map<string, IssueProposal>();
  let receipts = new Map<string, IssuePublication>();
  let claims = new Map<string, Claim>();
  let remote = new Map<number, IssueDetail>();
  function persist(name: string, value: unknown) {
    if (directory) writeFileSync(join(directory, `${name}.json`), JSON.stringify(value));
  }
  function restore<T>(name: string): T {
    assert.ok(directory);
    return JSON.parse(readFileSync(join(directory, `${name}.json`), "utf8")) as T;
  }
  for (const name of ["proposals", "receipts", "claims", "remote"]) persist(name, []);
  const writes: string[] = [];
  const starts: { issue: number; executor: string; branch: string; revision: string; head: string }[] = [];
  const preparationAttempts: number[] = [];
  const blockedStarts: Record<string, number> = {};
  let visible = false;
  let merged = false;
  let liveService: ReturnType<typeof createConversationDelivery> | undefined;
  let sourceFailure: unknown;
  let historyFailure: unknown;
  const reviewedRevisions: string[] = [];
  function upstreamPull(isMerged: boolean) {
    return { number: 110, url: "https://github.com/a/b/pull/110", head, baseName: "main",
      state: isMerged ? "MERGED" : "OPEN", ...(isMerged ? { mergeCommit: merge } : {}) } as const;
  }
  function read(number: number) {
    const issue = remote.get(number);
    assert.ok(issue);
    return issue;
  }
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => [...remote.values()],
    read: async number => structuredClone(read(number)),
    assign: async (number, account) => {
      assert.equal(remote.size, 2);
      writes.push(`认领 ${number}`);
      read(number).assignees = [account];
      persist("remote", [...remote]);
    },
    creation: {
      async create({ title, body }) {
        const number = 10 + remote.size;
        writes.push(`创建 ${number}`);
        remote.set(number, { ...makeIssue(number, body), title });
        persist("remote", [...remote]);
        if (number === 10) throw Error("GitHub 已写入，响应断开。");
        return number;
      },
      async findCreated(marker) {
        return visible ? [...remote.values()].filter(issue => issue.body.split("\n").includes(marker)).map(issue => issue.number) : [];
      },
    },
    delivery: {
      checkout: async () => assert.fail("由夹具提供工作区"),
      async publish({ issue }) {
        const pull = { number: 100 + issue, url: `https://github.com/a/b/pull/${100 + issue}`, state: "OPEN", head, baseName: "main" };
        read(issue).pulls.push(pull);
        persist("remote", [...remote]);
        return pull;
      },
      find: async (_branch, _head, knownPull) => knownPull === 110 ? upstreamPull(merged) : undefined,
    },
  };
  function store<T extends object>(rows: Map<string, T>, name: string) {
    const checkpoint = activity?.checkpoint<T>(name);
    return {
      load: () => checkpoint?.load() ?? structuredClone([...rows.values()]),
      save(id: string, value: T, event?: BusinessEvent) {
        if (checkpoint && !checkpoint.save(id, value, event)) return false;
        rows.set(id, structuredClone(value));
        persist(name, [...rows]);
        return true;
      },
    };
  }
  const makeDispatcher = (claimStore: Parameters<typeof createIssueDispatch>[1] = store(claims, "claims"),
    reviewFlow = () => flow, connection = tracker, currentClaim = (id: string) => claims.get(id),
    device?: { pool: ReturnType<typeof createCodeWorkerPool>; blocker: number;
      execute: (input: Parameters<PrepareIssue>[0], connected: (id: string) => void, signal: AbortSignal) => Promise<void>;
      reviewScopeCurrent: (claim: Claim) => boolean }) => createIssueDispatch(connection, claimStore,
    async () => assert.fail("不得进入只读核验"), () => true, 2,
    new Map([["member", connection]]), { specs: new Map(), conversation: true, requireQuality: true, pollMs: 60_000,
      ...(device ? {
        executionMode: "device", hasWorkerAttempt: device.pool.hasAttempt, hasAnyWorkerAttempt: device.pool.hasAnyAttempt,
      } : {}),
      reviewScopeCurrent: device?.reviewScopeCurrent ?? (claim => !!liveService?.reviewScope(claim, reviewFlow())),
      async reviewSourceHandoff(claim, proof, sources, signal) {
        assert.ok(liveService);
        return liveService.reviewHandoff(claim, reviewFlow(), proof, sources, signal);
      },
      prepare: async (input, connected, signal) => {
        const { number, branch, upstream, spec, sourceHandoff } = input;
        if (device?.blocker === number) {
          assert.deepEqual(upstream, []);
          await device.execute(input, connected, signal);
          return { workspace: "fixture", branch, base: "main", head };
        }
        preparationAttempts.push(number);
        assert.deepEqual(upstream, number === 11 ? [merge] : []);
        if (number === 11) {
          assert.ok(sourceHandoff);
          assert.deepEqual(spec.sourceFrom, up.files.map(path => ({ path, issue: 10 })));
          const parent = read(10);
          const approvedBody = parent.body;
          parent.body = "未经授权的上游范围";
          try {
            await assert.rejects(sourceHandoff.current("main", signal), /依赖合并改变了已校验的源码/);
            assert.equal(currentClaim("11")?.phase, "checkingSources");
          } finally { parent.body = approvedBody; }
          const producers = await sourceHandoff.current("main", signal).catch(error => { sourceFailure = error; throw error; });
          assert.deepEqual(producers.map(item => [item.issue, item.pull, item.merge]), [[10, 110, merge]]);
          const paths = [...down.files, ...up.files];
          // 从实际默认分支取 HEAD。已合并回执指向的旁支提交不能作为执行基线。
          const proof = sourceRepo ? await proveSourceHandoff(async args => git(...args), revision, git("rev-parse", "main"), down.files, up.files, producers)
            .catch(error => { historyFailure = error; throw error; })
            : { original: revision, execution: merge, producers, changedPaths: up.files,
              blobs: paths.map(path => ({ path, mode: "100644" as const, sha: "d".repeat(40) })) };
          assert.ok(proof);
          const sources = Object.fromEntries(paths.map(path => [path, sourceRepo ? git("show", `${merge}:${path}`) : sourceText]));
          await sourceHandoff.review(proof, sources, signal)
            .catch(error => { sourceFailure = error; throw error; });
          assert.equal(currentClaim("11")?.sourceHandoff?.finding.status, "pass");
          assert.equal(currentClaim("11")?.phase, "checkingSources");
          sourceHandoff.ready();
        }
        if (device) await device.execute(input, connected, signal);
        writes.push(`开发 ${number}`);
        if (directory) {
          starts.push({ issue: number, executor: "隔离设备", branch, revision: number === 11 ? merge : revision, head });
          persist("execution", starts);
        }
        return { workspace: "fixture", branch, base: "main", head, ...(number === 11 ? { executionRevision: merge } : {}) };
      },
    }, false, device?.pool.hasAvailableDevice);
  let github = makeDispatcher();
  const reviewedDraftKeys = new Map<string, string>();
  const makeService = () => createConversationDelivery(github, store(proposals, "proposals"), async () => "new", passingQualityReview,
    async (_revision, paths) => Object.fromEntries(paths.map(path => [path, "冻结的源码"])), {
      sourceReview: { concurrency: 2, async reviewer(packet, _signal, correction, _flowId, usage) {
        const [ref, quote] = Object.entries(packet.references)[0] ?? [];
        assert.ok(ref && quote);
        if (packet.handoff) {
          assert.deepEqual(usage, { issue: 11 });
          assert.equal(packet.handoff.original, revision);
          assert.equal(quote, sourceText);
          reviewedRevisions.push(packet.revision);
          assert.deepEqual(packet.handoff.changedPaths, up.files);
          if (!correction) return JSON.stringify({ status: "pass", summary: "漏引了实际改变的路径", evidence: [{ ref, quote }] });
          assert.match(correction, /缺少已变更交接路径的逐字依据/);
          return JSON.stringify({ status: "pass", summary: "按固定资料核对实际接口",
            evidence: up.files.map(path => ({ ref: `repo:${path}`, quote })) });
        }
        assert.ok(usage && "draftKey" in usage);
        reviewedDraftKeys.set(packet.ticket.id, usage.draftKey);
        return JSON.stringify({ status: "pass", summary: "按固定资料核对接口", evidence: [{ ref, quote }] });
      } },
      draft: async () => ({ batchAcceptance, tickets: [
        { id: "T1", title: "上游工单", instructions: "实现新需求。", paths: up.files, dependsOn: [], criteria: up.criteria, validation,
          delivery: { outcome: "用户能看到待确认纪要", priorityReason: "先交付确认入口", prerequisites: [] } },
        { id: "T2", title: "下游工单", instructions: "在合并后验证。", paths: down.files, sources: up.files, dependsOn: ["T1"], criteria: up.criteria, validation,
          delivery: { outcome: "用户反复确认仍只收到一条待办", priorityReason: "复用上游确认入口",
            prerequisites: [{ ticket: "T1", reason: "需要上游合并后的确认操作入口" }] } },
      ] }),
      publish: createPlannedIssuePublication(store(receipts, "receipts")), connection: actor => actor === "member" ? tracker : undefined,
    });
  function openHttp(issuePlanning: ReturnType<typeof makeService>, dispatcher = github) {
    assert.ok(directory && activity && workflow);
    return openPublicationWorkbench({ activity, workflow, authorization, issuePlanning, dispatcher });
  }
  const initial = makeService();
  liveService = initial;
  let restarted: ReturnType<typeof makeService> | undefined;
  let http: Awaited<ReturnType<typeof openHttp>> | undefined;
  let flowId = flow.id;
  async function reopen() {
    assert.ok(flowDatabase && activity && workflow);
    workflow.closeQueue();
    await workflow.settled();
    await github.close();
    activity.close();
    activity = openActivityStore(flowDatabase);
    workflow = openWorkflow();
    const persisted = workflow.list().find(item => item.id === flowId);
    assert.ok(persisted);
    flow = persisted;
    proposals = new Map(restore<[string, IssueProposal][]>("proposals"));
    receipts = new Map(restore<[string, IssuePublication][]>("receipts"));
    claims = new Map(restore<[string, Claim][]>("claims"));
    remote = new Map(restore<[number, IssueDetail][]>("remote"));
    github = makeDispatcher();
    restarted = makeService();
    liveService = restarted;
    return restarted;
  }
  async function resume() {
    assert.ok(restarted);
    if (!http) return restarted.resumePublication(flow, "member");
    const response = await http.request(`/api/workflows/${flowId}/github-publication/resume`, {});
    await response.json();
    return response.status;
  }
  async function wake(workbench: Awaited<ReturnType<typeof openHttp>>) {
    const response = await workbench.request("/api/github/issues/refresh", {});
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    await setImmediate();
  }
  function checkBlockedStart(condition: string, preparation: number[] = [10]) {
    assert.deepEqual(preparationAttempts, preparation);
    const downstreamStarts = starts.filter(item => item.issue === 11).length;
    assert.equal(downstreamStarts, 0);
    blockedStarts[condition] = downstreamStarts;
  }
  try {
    if (directory) {
      workflow = openWorkflow();
      http = await openHttp(initial);
      assert.equal(remote.size, 0);
      const requestId = randomUUID();
      const response = await http.request("/api/workflows", { prompt: flow.prompt, requestId });
      assert.equal(response.status, 202);
      const receipt = await response.json() as { flowId: string };
      flowId = receipt.flowId;
      assert.notEqual(flowId, requestId);
      await workflow.settled();
      const admitted = workflow.list().find(item => item.id === flowId);
      assert.ok(admitted);
      assert.equal(admitted.status, "ready");
      assert.equal(admitted.prompt, flow.prompt);
      assert.equal(admitted.requestedBy, "member");
      flow = admitted;
    }
    assert.equal(initial.begin(flow, "首版"), true);
    await setImmediate();
    const card = initial.cards([flow], "member")[0];
    assert.ok(card);
    assert.match(card.prompt, /T2 · 下游工单/);
    assert.match(card.prompt, /可演示结果：用户能看到待确认纪要/);
    assert.match(card.prompt, /前置 T1：需要上游合并后的确认操作入口/);
    assert.ok(card.prompt.includes(`只读交接：T1 合并后重新核对 ${up.files[0]}`));
    assert.match(card.prompt, /AC-2 · 整批验收 · 等待并合并上游 PR/);
    assert.match(card.prompt, /AC-3 · 关联 Issue #3/);
    assert.deepEqual(initial.statuses([flow], "member")[0]?.batchAcceptance, batchAcceptance);
    assert.deepEqual(initial.statuses([flow], "member")[0]?.quality?.breakdown?.map(finding => finding.ticket), ["T1", "T2"]);
    const answer = { authorization: "授权创建 Issue、执行并开草稿 PR" };
    const changedFlow = { ...flow, prompt: "授权后改变的原始需求" };
    assert.equal(await initial.answer(card.id, "member", answer, [changedFlow]), 409);
    assert.equal(await initial.answer(card.id, "other", answer, [flow]), 404);
    assert.equal(await initial.answer(card.id, "member", { authorization: "授权执行并开草稿 PR" }, [flow]), 422);
    assert.equal(writes.length, 0);
    if (http) {
      const response = await http.request(`/api/decisions/${card.id}/answer`, answer);
      assert.equal(response.status, 409);
      assert.match((await response.json() as { error: string }).error, /授权已记录/);
      await http.close();
      http = undefined;
    } else {
      assert.equal(await initial.answer(card.id, "member", answer, [flow]), 409);
    }
    assert.deepEqual(writes, ["创建 10"]);
    assert.deepEqual(await github.suggest(), []);
    await initial.close();
    if (directory) {
      restarted = await reopen();
      http = await openHttp(restarted);
    } else {
      restarted = makeService();
      liveService = restarted;
    }
    assert.equal(await restarted.resumePublication(flow, "other"), 409);
    assert.equal(await resume(), 409);
    assert.deepEqual(writes, ["创建 10"]);

    visible = true;
    if (directory) {
      const approved = proposals.get(card.id);
      assert.ok(approved?.approvedAt !== undefined);
      const plan = currentDevelopmentPlan(flow);
      assert.ok(plan);
      const revised = { ...flow, outputs: flow.outputs.map(output => ({ ...output,
        artifacts: output.artifacts.map(item => item === plan ? { ...item, version: item.version + 1 } : item),
      })) };
      assert.equal(currentDevelopmentPlan(revised)?.version, approved.version + 1);
      const before = starts.length;
      assert.equal(await restarted.resumePublication(revised, "member"), 409);
      assert.deepEqual(writes, ["创建 10"]);
      assert.equal(starts.length, before);
      assert.equal(proposals.get(card.id)?.approvedAt, approved.approvedAt);
    }
    assert.equal(await resume(), 200);
    await setImmediate();
    assert.deepEqual(writes, ["创建 10", "创建 11", "认领 10", "认领 11", "开发 10"]);
    assert.match(read(11).body, /^依赖 #10$/m);
    assert.match(read(11).body, /可演示结果：用户反复确认仍只收到一条待办/);
    assert.doesNotMatch(read(11).body, /AC-2|AC-3|Markdown/);
    assert.equal(claims.get("11")?.phase, "waiting");
    assert.deepEqual(restarted.statuses([flow], "member")[0]?.issues, [10, 11]);
    for (const [number, ticket] of [[10, "T1"], [11, "T2"]] as const) {
      const keys = restarted.draftUsageKeys(flow.id, card.id, number);
      assert.equal(keys.issue, reviewedDraftKeys.get(ticket));
      assert.deepEqual(keys.published, new Set(reviewedDraftKeys.values()));
    }
    assert.deepEqual(restarted.statuses([flow], "member")[0]?.batchAcceptance, batchAcceptance);
    assert.equal(await resume(), 409);
    if (http) {
      const workbench = http;
      const issuePlanning = restarted;
      async function withMergedSnapshot(readReviewFlow: () => typeof flow, verify: (snapshot: ReadonlyMap<string, Claim>) => void) {
        const original = structuredClone([...claims]);
        const isolated = new Map(structuredClone(original));
        const connection: DeliveryTracker = { ...tracker, delivery: { ...tracker.delivery,
          find: async (_branch, _head, knownPull) => knownPull === 110 ? upstreamPull(true) : undefined,
        } };
        const dispatcher = makeDispatcher({
          load: () => [...isolated.values()],
          save(id, claim) { isolated.set(id, structuredClone(claim)); return true; },
        }, readReviewFlow, connection, id => isolated.get(id));
        let isolatedHttp: Awaited<ReturnType<typeof openHttp>> | undefined;
        try {
          isolatedHttp = await openHttp(issuePlanning, dispatcher);
          await wake(isolatedHttp);
          assert.equal(isolated.get("10")?.pull?.mergeCommit, merge);
          verify(isolated);
          assert.deepEqual([...claims], original);
        } finally {
          await Promise.all([isolatedHttp?.close(), dispatcher.close()]);
        }
      }
      await t.test("上游 PR 开放时，从原受理对话刷新仍保持下游等待", async () => {
        await wake(workbench);
        assert.equal(claims.get("10")?.pull?.state, "OPEN");
        assert.equal(claims.get("11")?.phase, "waiting");
        checkBlockedStart("上游 PR 开放");
      });
      await t.test("上游已合并时，原授权与当前计划版本不符仍拦截开工", async () => {
        const plan = currentDevelopmentPlan(flow);
        const queued = claims.get("11");
        assert.ok(plan && queued?.approval && queued.phase === "waiting");
        assert.equal(queued.approval.flowId, flowId);
        assert.equal(queued.approval.version, plan.version);
        const revised = { ...flow, outputs: flow.outputs.map(output => ({ ...output,
          artifacts: output.artifacts.map(artifact => artifact === plan ? { ...artifact, version: plan.version + 1 } : artifact),
        })) };
        assert.equal(currentDevelopmentPlan(revised)?.version, plan.version + 1);
        let scopeReads = 0;
        await withMergedSnapshot(() => { scopeReads++; return revised; }, isolated => {
          assert.ok(scopeReads > 0);
          assert.equal(isolated.get("11")?.phase, "uncertain");
          assert.deepEqual(isolated.get("11")?.approval, queued.approval);
          checkBlockedStart("计划授权过期");
        });
      });
      await t.test("回读已合并但默认分支还没有该提交时，下游不进入源码复核或开工", async () => {
        assert.equal(git("rev-parse", "main"), revision);
        assert.equal(git("rev-parse", "fixture-integration"), merge);
        await withMergedSnapshot(() => flow, isolated => {
          assert.equal(isolated.get("11")?.phase, "uncertain");
          assert.equal(isolated.get("11")?.sourceHandoff, undefined);
          assert.match(String(historyFailure), /依赖合并改变了已校验的源码/);
          assert.deepEqual(reviewedRevisions, []);
          checkBlockedStart("合并提交尚未进入默认分支", [10, 11]);
        });
        git("merge", "--quiet", "--ff-only", "fixture-integration");
        assert.equal(git("rev-parse", "main"), merge);
      });
    } else await github.refresh();
    assert.equal(writes.includes("开发 11"), false);
    if (directory) {
      const marker = read(10).body.split("\n").find(line => /^<!-- souflow-issue:[a-f0-9]{64} -->$/.test(line));
      assert.ok(marker);
      assert.ok(tracker.creation);
      assert.deepEqual(await tracker.creation.findCreated(marker, "login", new Date(0).toISOString()), [10]);
      assert.equal(writes.filter(write => write === "创建 10").length, 1);
    }
    if (http && restarted) {
      await http.close();
      http = undefined;
      await github.close();
      const issuePlanning = restarted;
      await exercisePublicationDeviceDispatch(t, {
        directory, flow, revision, merge, head, sourceText, tracker, claims, writes, starts, activity, issuePlanning,
        store, makeDispatcher, wake, checkBlockedStart,
        async openDispatchWorkbench(dispatcher) {
          github = dispatcher;
          http = await openHttp(issuePlanning, dispatcher);
          return http;
        },
        markUpstreamMerged() { merged = true; },
      });
    } else {
      merged = true;
      await github.refresh();
    }
    await setImmediate();
    assert.ifError(sourceFailure);
    assert.deepEqual(writes.slice(-2), ["开发 10", "开发 11"]);
    assert.equal(claims.get("11")?.pull?.number, 111);
    assert.deepEqual(reviewedRevisions, [merge, merge]);
    if (http) await wake(http);
    else await github.refresh();
    assert.deepEqual(preparationAttempts, directory ? [10, 11, 11] : [10, 11]);
    assert.equal(writes.filter(write => write === "开发 11").length, 1);
    if (directory) {
      assert.ok(restarted);
      assert.ok(http);
      const response = await http.request("/api/decisions");
      assert.equal(response.status, 200);
      const state = await response.json() as {
        flows: (typeof flow)[];
        publication: ReturnType<typeof restarted.statuses>;
      };
      const [recovered] = state.flows;
      assert.equal(recovered?.id, flowId);
      assert.ok(recovered);
      const approved = proposals.get(card.id);
      assert.ok(approved?.quality);
      assert.equal(approved.flowId, flowId);
      assert.equal(currentDevelopmentPlan(recovered)?.version, approved.version);
      assert.deepEqual(state.publication[0]?.issues, [10, 11]);
      assert.equal(claims.get("10")?.requestId, approved.id);
      assert.equal(claims.get("11")?.requestId, approved.id);
      const execution = restore<typeof starts>("execution");
      assert.deepEqual(execution.map(attempt => attempt.issue), [10, 11]);
      const receipt = execution[1];
      assert.ok(receipt?.branch);
      assert.equal(receipt.revision, merge);
      assert.equal(claims.get("11")?.pull?.head, receipt.head);
      t.diagnostic(JSON.stringify({ 模式: "故障模拟", flowId, planVersion: approved.version,
        batchId: approved.id, recoveredIssue: 10, downstreamIssue: 11,
        blockedStarts, preparationAttempts, execution, pull: claims.get("11")?.pull?.number }));
    }
  } finally {
    await Promise.all([http?.close(), initial.close(), restarted?.close(), github.close()]);
    workflow?.closeQueue();
    await workflow?.settled();
    activity?.close();
  }
}
