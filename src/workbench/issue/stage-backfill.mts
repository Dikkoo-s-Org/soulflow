import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { Checkpoint } from "../../audit/contracts.mts";
import type { IssueTracker } from "../../connections/issue-tracker.mts";
import type { GitHubIssueEvent } from "../../delivery/issue/events.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import type { ProjectContext } from "../../planning/project-context.mts";
import type { ClaimedIssueNumbers } from "./discovery.mts";
import { createPlannedIssuePublication, preparePlannedIssues, recoverPlannedIssuePublication,
  type IssuePublication, type PlannedIssueBatch } from "./publication.mts";

type StageTask = { id: string; title: string; body: string; issue?: number };
export type StageBackfillApproval = {
  id: string; repo: string; stage: string; planSha256: string; approvedBy: string;
  expiresAt: number; tasks: StageTask[]; targetQueueDepth: number;
};
export type StageBackfillConfig = {
  approval: StageBackfillApproval;
  readApproval: () => Promise<StageBackfillApproval | undefined>;
  statePath?: string;
};
type PauseReason = "approval-expired" | "approval-revoked" | "repository-mismatch" | "account-mismatch"
  | "source-unavailable" | "plan-changed" | "queue-not-empty" | "publication-pending";
export type StageBackfillResult = { status: PauseReason | "stage-covered" }
  | { status: "created"; task: string; issue: number };

class BackfillPaused extends Error {
  readonly status: PauseReason;

  constructor(status: PauseReason) {
    super(status);
    this.status = status;
  }
}

function hasFields(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => fields.includes(key));
}

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z\d][a-z\d._-]{0,63}$/i.test(value);
}

export function readStageBackfillApproval(text: string): StageBackfillApproval {
  const invalid = () => Error("阶段补单批准文件需要有效的 id、repo、stage、planSha256、approvedBy、expiresAt（Unix 毫秒）和 tasks。");
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw invalid(); }
  if (!hasFields(value, ["id", "repo", "stage", "planSha256", "approvedBy", "expiresAt", "tasks", "targetQueueDepth"])
    || !validId(value.id) || !validId(value.stage)
    || typeof value.repo !== "string" || !/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(value.repo)
    || typeof value.planSha256 !== "string" || !/^[a-f\d]{64}$/i.test(value.planSha256)
    || typeof value.approvedBy !== "string" || !/^[a-z\d][a-z\d-]{0,38}$/i.test(value.approvedBy)
    || typeof value.expiresAt !== "number" || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= 0
    || !Array.isArray(value.tasks) || !value.tasks.length) throw invalid();
  const targetQueueDepth = value.targetQueueDepth === undefined ? 1 : value.targetQueueDepth;
  // 候选列表最多返回三十条，这个范围内可以确定是否达到补单水位。
  if (typeof targetQueueDepth !== "number" || !Number.isSafeInteger(targetQueueDepth)
    || targetQueueDepth < 1 || targetQueueDepth > 30) throw invalid();
  const ids = new Set<string>();
  const issues = new Set<number>();
  const tasks = value.tasks.map((task: unknown): StageTask => {
    if (!hasFields(task, ["id", "title", "body", "issue"]) || !validId(task.id)
      || typeof task.title !== "string" || !task.title.trim() || typeof task.body !== "string" || !task.body.trim()) {
      throw invalid();
    }
    const id = task.id.toLowerCase();
    if (ids.has(id)) throw invalid();
    ids.add(id);
    const { issue } = task;
    if (issue !== undefined) {
      if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1 || issues.has(issue)) throw invalid();
      issues.add(issue);
    }
    return { id, title: task.title, body: task.body, ...(issue === undefined ? {} : { issue }) };
  });
  return { id: value.id, repo: value.repo.toLowerCase(), stage: value.stage.toLowerCase(),
    planSha256: value.planSha256.toLowerCase(), approvedBy: value.approvedBy.toLowerCase(), expiresAt: value.expiresAt,
    targetQueueDepth, tasks };
}

export async function loadStageBackfillConfig(path: string | undefined): Promise<StageBackfillConfig | undefined> {
  if (!path) return;
  const readApproval = async () => {
    const text = await readFile(path, "utf8").catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    return text === undefined ? undefined : readStageBackfillApproval(text);
  };
  const approval = await readApproval();
  return approval && { approval, readApproval };
}

export function createStageBackfill({ config, tracker, actor, store, readProject, queuedWorkCount, report, now = Date.now }: {
  config: StageBackfillConfig;
  tracker: IssueTracker;
  actor: string;
  store: Checkpoint<IssuePublication, GitHubIssueEvent>;
  readProject: () => Promise<ProjectContext>;
  queuedWorkCount: (claims: ClaimedIssueNumbers) => number;
  report: (result: StageBackfillResult) => void;
  now?: () => number;
}) {
  const approval = structuredClone(config.approval);
  if (!tracker.creation) throw Error("阶段补单需要支持建单与回执查询的 GitHub 连接。");
  const creation = tracker.creation;
  // 续期或换版不会改变同一仓库、阶段和任务的关联键。
  const scopeKey = sha256Hex(JSON.stringify(["stage-backfill", approval.repo, approval.stage]));
  const flowId = `${scopeKey.slice(0, 8)}-${scopeKey.slice(8, 12)}-${scopeKey.slice(12, 16)}-${scopeKey.slice(16, 20)}-${scopeKey.slice(20, 32)}`;
  const tasks = approval.tasks.map(task => {
    const batch = { id: `stage-backfill-${scopeKey}`, actor, flowId, planId: approval.id, version: 1,
      drafts: [{ id: task.id, title: task.title, body: task.body, dependsOn: [] }] } as PlannedIssueBatch;
    const [prepared] = preparePlannedIssues(batch, approval.repo);
    if (!prepared) throw Error("阶段补单工单缺少发布标记。");
    return { task, batch, ...prepared };
  });
  const publish = createPlannedIssuePublication(store);
  let active = false;
  let lastResult: StageBackfillResult | undefined;

  function requireLive(signal: AbortSignal) {
    signal.throwIfAborted();
    if (now() >= approval.expiresAt) throw new BackfillPaused("approval-expired");
  }

  async function requireApproval(signal: AbortSignal) {
    requireLive(signal);
    if (!isDeepStrictEqual(await config.readApproval(), approval)) throw new BackfillPaused("approval-revoked");
    requireLive(signal);
  }

  async function requirePlan() {
    if (tracker.repo.toLowerCase() !== approval.repo) throw new BackfillPaused("repository-mismatch");
    const { evidence } = await readProject();
    if (evidence.github.repo?.toLowerCase() !== approval.repo) throw new BackfillPaused("repository-mismatch");
    if (!evidence.repository || evidence.plan.status !== "read" || evidence.github.status !== "read") {
      throw new BackfillPaused("source-unavailable");
    }
    if (evidence.plan.sha256 !== approval.planSha256) throw new BackfillPaused("plan-changed");
  }

  async function boundAccount() {
    const account = await tracker.account();
    if (account.toLowerCase() !== approval.approvedBy) throw new BackfillPaused("account-mismatch");
    return account;
  }

  async function readCoverage(number: number, marker?: string) {
    const issue = await tracker.read(number);
    if (issue.number !== number || (issue.state !== "OPEN" && issue.state !== "CLOSED")
      || (marker !== undefined && !issue.body.split(/\r?\n/).includes(marker))) {
      throw new BackfillPaused("source-unavailable");
    }
  }

  const publicationTracker = (signal: AbortSignal, beforeCreate: () => Promise<void>, onCreate: () => void): IssueTracker => ({
    ...tracker,
    read: number => tracker.read(number),
    async account() {
      const account = await boundAccount();
      // 发布器在 account 返回后先保存写入意图，再同步调用 create。
      await beforeCreate();
      return account;
    },
    creation: {
      findCreated: (...args) => creation.findCreated(...args),
      create(input, account) {
        requireLive(signal);
        onCreate();
        return creation.create(input, account);
      },
    },
  });

  async function backfill(claims: ClaimedIssueNumbers, signal: AbortSignal): Promise<StageBackfillResult> {
    if (tracker.repo.toLowerCase() !== approval.repo) throw new BackfillPaused("repository-mismatch");
    const receipts = new Map(store.load().map(receipt => [receipt.key, receipt]));
    // 仓库内的旧阶段共用候选水位。即使更换批准，也先只读确认所有在途请求。
    for (const receipt of receipts.values()) {
      if (receipt.number !== undefined) continue;
      try {
        const confirmed = await recoverPlannedIssuePublication(receipt, tracker, signal);
        if (!store.save(confirmed.key, confirmed, { kind: "github.issue", subject: confirmed.key, details: {
          action: "creation-reconciled", batch: confirmed.batch, ticket: confirmed.ticket,
          number: confirmed.number, githubAccount: confirmed.account,
        } })) throw Error("无法保存建单回执。");
        receipts.set(confirmed.key, confirmed);
      } catch {
        throw new BackfillPaused("publication-pending");
      }
    }
    await requireApproval(signal);
    await requirePlan();
    await boundAccount();
    let next: (typeof tasks)[number] | undefined;
    for (const row of tasks) {
      requireLive(signal);
      const receipt = receipts.get(row.key);
      if (row.task.issue !== undefined) {
        // 部署批准显式维护任务与历史 Issue 的对应关系，回读确认编号和状态。
        await readCoverage(row.task.issue);
      } else if (receipt?.number !== undefined) {
        await readCoverage(receipt.number, row.marker);
      } else {
        const numbers = await creation.findCreated(row.marker, approval.approvedBy, new Date(0).toISOString());
        if (numbers.length > 1) throw new BackfillPaused("source-unavailable");
        const [number] = numbers;
        if (number !== undefined) await readCoverage(number, row.marker);
        else next ??= row;
      }
    }
    if (!next) return { status: "stage-covered" };
    const selected = next;
    let sent = false;
    try {
      const published = await publish(selected.batch, publicationTracker(signal, async () => {
        await requirePlan();
        await requireApproval(signal);
        const candidates = await tracker.candidates(new Set(claims.keys()));
        await requirePlan();
        await requireApproval(signal);
        const available = candidates.filter(issue => issue.state === "OPEN" && !issue.assignees.length && !claims.has(issue.number));
        if (queuedWorkCount(claims) + available.length >= approval.targetQueueDepth) throw new BackfillPaused("queue-not-empty");
      }, () => { sent = true; }), signal, approval.approvedBy);
      const issue = published.get(selected.task.id);
      if (!issue) throw new BackfillPaused("publication-pending");
      return { status: "created", task: selected.task.id, issue: issue.number };
    } catch (error) {
      if (sent) throw new BackfillPaused("publication-pending");
      throw error;
    }
  }

  return async (claims: ClaimedIssueNumbers, signal: AbortSignal) => {
    if (active || signal.aborted) return;
    active = true;
    try {
      const result = await backfill(claims, signal).catch((error: unknown): StageBackfillResult => ({
        status: error instanceof BackfillPaused ? error.status : "source-unavailable",
      }));
      if (!signal.aborted && !isDeepStrictEqual(lastResult, result)) {
        lastResult = result;
        report(result);
      }
    } finally {
      active = false;
    }
  };
}
