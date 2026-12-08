import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { defaultAuditThresholds, openActivityStore } from "../../../src/audit/store.mts";
import type { IssueDetail, IssueTracker } from "../../../src/connections/issue-tracker.mts";
import type { GitHubIssueEvent } from "../../../src/delivery/issue/events.mts";
import type { ProjectContext } from "../../../src/planning/project-context.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { createIssueDispatch, type Claim } from "../../../src/workbench/issue/dispatch.mts";
import type { IssuePublication } from "../../../src/workbench/issue/publication.mts";
import { createStageBackfill, loadStageBackfillConfig, readStageBackfillApproval, type StageBackfillApproval, type StageBackfillResult } from "../../../src/workbench/issue/stage-backfill.mts";

const repo = "owner/project";
const digest = "a".repeat(64);
const now = 1_800_000_000_000;
const task = { id: "api", title: "补齐 API 验收", body: "实现并验证批准的 API 验收条件。" };

function fixture(tasks: StageBackfillApproval["tasks"] = [task], targetQueueDepth = 1, repository = repo) {
  const approval = readStageBackfillApproval(JSON.stringify({ id: "approval-a", repo: repository, stage: "P2", planSha256: digest,
    approvedBy: "maintainer", expiresAt: now + 1000, tasks, targetQueueDepth }));
  const state = { approval: approval as StageBackfillApproval | undefined, creates: 0, planReads: 0, digest,
    now, account: "maintainer", failCandidates: false, failCoverage: false, failApproval: false,
    failIssueRead: false, loseResponse: false, queued: false, changeAtWrite: false, changeWhileCheckingCandidates: false,
    hiddenReceipt: false, hiddenLookups: 0 };
  const issues = new Map<number, IssueDetail>();
  const tracker: IssueTracker = {
    repo: repository,
    async candidates() {
      if (state.failCandidates) throw Error("候选读取失败");
      if (state.changeWhileCheckingCandidates) state.digest = "b".repeat(64);
      return state.hiddenReceipt ? [] : [...issues.values()].filter(issue => issue.state === "OPEN" && !issue.assignees.length);
    },
    async read(number) {
      const issue = issues.get(number);
      if (!issue || state.failIssueRead) throw Error("工单读取失败");
      return issue;
    },
    async account() { return state.account; },
    async assign() { assert.fail("阶段补单不能认领工单"); },
    creation: {
      async create({ title, body }, account) {
        assert.equal(account, state.account);
        const number = 100 + ++state.creates;
        issues.set(number, { number, title, body, url: `https://github.com/${repository}/issues/${number}`,
          state: "OPEN", assignees: [], pulls: [] });
        if (state.loseResponse) throw Error("建单响应丢失");
        return number;
      },
      async findCreated(marker, account) {
        if (state.failCoverage) throw Error("覆盖读取失败");
        assert.equal(account, approval.approvedBy);
        if (state.hiddenReceipt) { state.hiddenLookups++; return []; }
        return [...issues.values()].filter(issue => issue.body.split("\n").includes(marker)).map(issue => issue.number);
      },
    },
  };
  async function readProject(): Promise<ProjectContext> {
    state.planReads++;
    return { evidence: { repository: { revision: "1".repeat(40), commits: [] }, github: { repo: repository, status: "read" },
      plan: { status: "read", sha256: state.changeAtWrite && state.planReads > 1 ? "b".repeat(64) : state.digest } } };
  }
  function worker(audit: ReturnType<typeof openActivityStore<GitHubIssueEvent>>, results: StageBackfillResult[], activeApproval = approval) {
    const store = audit.checkpoint<IssuePublication>("github-stage-backfill");
    const tick = createStageBackfill({ tracker, actor: "personal", store, readProject, now: () => state.now,
      config: { approval: activeApproval, async readApproval() {
        if (state.failApproval) throw Error("批准读取失败");
        return state.approval;
      } },
      queuedWorkCount: () => Number(state.queued), report: result => results.push(result),
    });
    return { tick, store };
  }
  return { approval, state, issues, tracker, worker };
}

function openAudit(path?: string) {
  return openActivityStore<GitHubIssueEvent>(path, Date.now, defaultAuditThresholds);
}

function startPolling(audit: ReturnType<typeof openAudit>, subject: ReturnType<typeof fixture>, results: StageBackfillResult[]) {
  const { tick, store } = subject.worker(audit, results);
  const dispatch = createIssueDispatch(subject.tracker, audit.checkpoint<Claim>("github-issues"),
    async () => { throw Error("没有待验证的认领"); }, audit.record, 1, new Map(),
    { specs: new Map(), conversation: true, requireQuality: true, executionMode: "local", pollMs: 10,
      prepare: async () => { throw Error("没有待开发的认领"); } }, true);
  dispatch.enableCandidatePlanning(tick);
  return { dispatch, store };
}

async function waitFor(results: StageBackfillResult[], status: StageBackfillResult["status"]) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const result = results.find(row => row.status === status);
    if (result) return result;
    await delay(5);
  }
  assert.fail(`轮询未得到 ${status}，已收到 ${results.map(row => row.status).join(", ")}`);
}

function addIssue(issues: Map<number, IssueDetail>, number: number, state: "OPEN" | "CLOSED") {
  issues.set(number, { number, title: "历史工单", body: "已有验收记录", url: `https://github.com/${repo}/issues/${number}`,
    state, assignees: [], pulls: [] });
}

test("AC-1 队列低于授权水位时补一张，同一水位停止继续建单", async () => {
  const other = { ...task, id: "next", title: "另一个阶段任务" };
  const subject = fixture([task, other], 2);
  const results: StageBackfillResult[] = [];
  const audit = openAudit();
  try {
    addIssue(subject.issues, 1, "OPEN");
    const { tick } = subject.worker(audit, results);
    const signal = new AbortController().signal;
    await tick(new Map(), signal);
    await tick(new Map(), signal);
    assert.equal(subject.state.creates, 1);
    assert.deepEqual(results.map(row => row.status), ["created", "queue-not-empty"]);
  } finally { audit.close(); }
});

test("AC-1 工作台从 Git 固定计划与本机批准文件启动后台补单", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-stage-plan-workbench-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const repository = `owner/stage-backfill-${randomUUID()}`;
  const stateKey = createHash("sha256").update(repository).digest("hex");
  const statePath = join(homedir(), ".souflow", "stage-backfill", `${stateKey}.sqlite`);
  t.after(async () => {
    for (const suffix of ["", ".workbench-lock", "-shm", "-wal"]) await rm(statePath + suffix, { force: true });
  });
  const path = join(workspace, "approved-stage.json");
  const planPath = "docs/plan.md";
  const plan = "# 阶段计划\n";
  const bin = join(workspace, "bin");
  await mkdir(join(workspace, "docs"));
  await mkdir(bin);
  await writeFile(join(workspace, planPath), plan);
  await writeFile(join(bin, "gh"), '#!/bin/sh\n[ "$1" = pr ] && [ "$2" = list ] || exit 2\nprintf "%s\\n" "[]"\n', { mode: 0o700 });
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=fixture", "-c", "user.email=fixture@localhost", "-c", "commit.gpgsign=false", ...args]);
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${repository}.git`);
  git("add", planPath);
  git("commit", "-qm", "固定计划");
  const oldPath = process.env.PATH ?? "";
  process.env.PATH = `${bin}:${oldPath}`;
  const subject = fixture([task], 1, repository);
  subject.state.loseResponse = true;
  subject.state.hiddenReceipt = true;
  try {
    await writeFile(path, JSON.stringify({ ...subject.approval, planSha256: createHash("sha256").update(plan).digest("hex"),
      expiresAt: Date.now() + 60_000 }), { mode: 0o600 });
    const stageBackfill = await loadStageBackfillConfig(path);
    assert.ok(stageBackfill);
    const options = {
      project: { githubRepo: repository, planPath }, issueTracker: subject.tracker, stageBackfill,
      issueDelivery: { specs: new Map(), conversation: true, pollMs: 20, image: "unused", timeoutMs: 1000 },
    };
    const next = { ...stageBackfill.approval, stage: "p3", tasks: [{ ...task, id: "next" }] };
    const nextOptions = { ...options, stageBackfill: { approval: next, readApproval: async () => next } };
    async function withWorkbench(audit: string, settings: typeof options, run: () => Promise<void>) {
      const server = createWorkbenchServer(0, [workspace], join(workspace, audit), settings);
      try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        await run();
      } finally {
        const closed = once(server, "workbenchClosed");
        server.close();
        server.closeAllConnections();
        await closed;
      }
    }
    await withWorkbench("audit.sqlite", options, async () => {
      assert.throws(() => createWorkbenchServer(0, [workspace], join(workspace, "duplicate.sqlite"), options), /另一个工作台打开/);
      assert.throws(() => createWorkbenchServer(0, [workspace], join(workspace, "next-stage.sqlite"), nextOptions), /另一个工作台打开/);
      const deadline = Date.now() + 3000;
      while (!subject.state.creates && Date.now() < deadline) await delay(10);
      assert.equal(subject.state.creates, 1);
      assert.equal(subject.issues.get(101)?.title, task.title);
    });
    const lookupsBeforeRestart = subject.state.hiddenLookups;
    await withWorkbench("next-stage.sqlite", nextOptions, async () => {
      const deadline = Date.now() + 3000;
      while (subject.state.hiddenLookups === lookupsBeforeRestart && Date.now() < deadline) await delay(10);
      assert.ok(subject.state.hiddenLookups > lookupsBeforeRestart);
      assert.equal(subject.state.creates, 1);
      const pending = subject.issues.get(101);
      assert.ok(pending);
      pending.state = "CLOSED";
      subject.state.hiddenReceipt = false;
      subject.state.loseResponse = false;
      while (subject.state.creates < 2 && Date.now() < deadline) await delay(10);
      assert.equal(subject.state.creates, 2);
    });
  } finally { process.env.PATH = oldPath; }
});

test("AC1 后台轮询空队列建单一次，下一轮与持久化重启均不重复", async () => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-stage-backfill-"));
  const path = join(dir, "audit.sqlite");
  const subject = fixture();
  async function run(verify: (results: StageBackfillResult[]) => Promise<void>) {
    const audit = openAudit(path);
    const results: StageBackfillResult[] = [];
    const { dispatch } = startPolling(audit, subject, results);
    try { await verify(results); } finally { await dispatch.close(); audit.close(); }
  }
  try {
    await run(async results => {
      const result = await waitFor(results, "created");
      assert.equal(result.status, "created");
      assert.equal(result.issue, 101);
      await waitFor(results, "stage-covered");
      assert.equal(subject.state.creates, 1);
    });
    await run(async results => {
      await waitFor(results, "stage-covered");
      assert.equal(subject.state.creates, 1);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("AC1 建单响应丢失后，后台轮询重启读回唯一回执", async () => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-stage-receipt-"));
  const path = join(dir, "audit.sqlite");
  const subject = fixture();
  subject.state.loseResponse = true;
  try {
    const first = openAudit(path);
    try {
      const results: StageBackfillResult[] = [];
      const { tick, store } = subject.worker(first, results);
      await tick(new Map(), new AbortController().signal);
      const result = results.at(-1);
      assert.ok(result);
      assert.equal(result.status, "publication-pending");
      const [reservation] = store.load();
      assert.ok(reservation);
      assert.equal(reservation.number, undefined);
      assert.equal(subject.state.creates, 1);
    } finally { first.close(); }
    const second = openAudit(path);
    const results: StageBackfillResult[] = [];
    const { dispatch, store } = startPolling(second, subject, results);
    try {
      await waitFor(results, "stage-covered");
      const [receipt] = store.load();
      assert.ok(receipt);
      assert.equal(receipt.number, 101);
      assert.equal(subject.state.creates, 1);
    } finally { await dispatch.close(); second.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("切换阶段先核对旧建单意图，旧批准撤销也能只读补录", async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-stage-change-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "stage.sqlite");
  const subject = fixture();
  const signal = new AbortController().signal;
  subject.state.loseResponse = true;
  const first = openAudit(path);
  try {
    await subject.worker(first, []).tick(new Map(), signal);
    assert.equal(subject.state.creates, 1);
  } finally { first.close(); }
  const oldIssue = subject.issues.get(101);
  assert.ok(oldIssue);
  subject.issues.delete(101);
  subject.state.loseResponse = false;
  const next = { ...subject.approval, stage: "p3", tasks: [{ ...task, id: "next" }] };
  const results: StageBackfillResult[] = [];
  const second = openAudit(path);
  try {
    const { tick, store } = subject.worker(second, results, next);
    subject.state.approval = next;
    await tick(new Map(), signal);
    assert.equal(results.at(-1)?.status, "publication-pending");
    assert.equal(subject.state.creates, 1);
    subject.state.approval = undefined;
    subject.issues.set(101, { ...oldIssue, state: "CLOSED" });
    await tick(new Map(), signal);
    assert.equal(results.at(-1)?.status, "approval-revoked");
    assert.equal(store.load().find(receipt => receipt.ticket === task.id)?.number, 101);
    assert.equal(subject.state.creates, 1);
    subject.state.approval = next;
    await tick(new Map(), signal);
    assert.equal(results.at(-1)?.status, "created");
    assert.equal(subject.state.creates, 2);
  } finally { second.close(); }
});

test("AC2 候选、已排队认领、读取失败、错版本、撤销和过期均拒绝建单", async t => {
  const scenarios: { name: string; expected: StageBackfillResult["status"]; setup: (subject: ReturnType<typeof fixture>) => void }[] = [
    { name: "已有候选", expected: "queue-not-empty", setup: ({ issues }) => addIssue(issues, 7, "OPEN") },
    { name: "已有排队认领", expected: "queue-not-empty", setup: ({ state }) => { state.queued = true; } },
    { name: "候选读取失败", expected: "source-unavailable", setup: ({ state }) => { state.failCandidates = true; } },
    { name: "覆盖读取失败", expected: "source-unavailable", setup: ({ state }) => { state.failCoverage = true; } },
    { name: "批准读取失败", expected: "source-unavailable", setup: ({ state }) => { state.failApproval = true; } },
    { name: "计划版本不同", expected: "plan-changed", setup: ({ state }) => { state.digest = "b".repeat(64); } },
    { name: "写入前计划变化", expected: "plan-changed", setup: ({ state }) => { state.changeAtWrite = true; } },
    { name: "批准文件移除", expected: "approval-revoked", setup: ({ state }) => { state.approval = undefined; } },
    { name: "读候选时计划变化", expected: "plan-changed", setup: ({ state }) => { state.changeWhileCheckingCandidates = true; } },
    { name: "批准文件更换", expected: "approval-revoked", setup: ({ approval, state }) => { state.approval = { ...approval, id: "approval-b" }; } },
    { name: "批准到期", expected: "approval-expired", setup: ({ approval, state }) => { state.now = approval.expiresAt; } },
    { name: "批准身份不同", expected: "account-mismatch", setup: ({ state }) => { state.account = "someone-else"; } },
  ];
  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      const subject = fixture();
      scenario.setup(subject);
      const audit = openAudit();
      try {
        const results: StageBackfillResult[] = [];
        const { tick, store } = subject.worker(audit, results);
        await tick(new Map(), new AbortController().signal);
        const result = results.at(-1);
        assert.ok(result);
        assert.equal(result.status, scenario.expected);
        assert.equal(subject.state.creates, 0);
        assert.deepEqual(store.load(), []);
      } finally { audit.close(); }
    });
  }
});

test("AC3 已关闭的显式关联工单和发布标记覆盖整个阶段", async () => {
  const subject = fixture([task, { id: "docs", title: "验收文档", body: "核对历史验收记录。", issue: 7 }]);
  addIssue(subject.issues, 7, "CLOSED");
  const signal = new AbortController().signal;
  const initial = openAudit();
  try {
    const results: StageBackfillResult[] = [];
    await subject.worker(initial, results).tick(new Map(), signal);
    const created = results.at(-1);
    assert.ok(created);
    assert.equal(created.status, "created");
    const issue = subject.issues.get(created.issue);
    assert.ok(issue);
    issue.state = "CLOSED";
  } finally { initial.close(); }
  const withoutReceipts = openAudit();
  try {
    const results: StageBackfillResult[] = [];
    const { tick, store } = subject.worker(withoutReceipts, results);
    assert.deepEqual(store.load(), []);
    await tick(new Map(), signal);
    const result = results.at(-1);
    assert.ok(result);
    assert.equal(result.status, "stage-covered");
    assert.equal(subject.state.creates, 1);
  } finally { withoutReceipts.close(); }
});

test("AC2 已配置的历史覆盖回读失败时不补其他工单", async () => {
  const subject = fixture([task, { id: "docs", title: "验收文档", body: "核对历史验收记录。", issue: 7 }]);
  addIssue(subject.issues, 7, "CLOSED");
  subject.state.failIssueRead = true;
  const audit = openAudit();
  try {
    const results: StageBackfillResult[] = [];
    await subject.worker(audit, results).tick(new Map(), new AbortController().signal);
    const result = results.at(-1);
    assert.ok(result);
    assert.equal(result.status, "source-unavailable");
    assert.equal(subject.state.creates, 0);
  } finally { audit.close(); }
});
