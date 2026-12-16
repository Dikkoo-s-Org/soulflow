import { isDeepStrictEqual } from "node:util";
import type { GitHubIssueEvent } from "../../delivery/issue/events.mts";
import { issuePublisher, issueRevision, type IssueDetail, type IssueTracker } from "../../connections/issue-tracker.mts";
import { observeRemoteIssue, type Claim } from "../../delivery/issue/state.mts";
import type { DeliverySpec } from "../../delivery/plan.mts";
import { IssueVerificationUncertain, type VerifyIssue } from "../../delivery/execution-contracts.mts";
import { qualityBindingCurrent } from "../../planning/tickets/quality/policy.mts";
import { IssueActionError, type IssueClaimCapabilities, type SaveIssueClaim } from "./contracts.mts";

export function stillAssignee(c: Claim, issue: IssueDetail) {
  return issue.state === "OPEN" && (!c.approval || c.approval.issueRevision === issueRevision(issue)) && issue.assignees.length === 1
    && issue.assignees[0]?.toLowerCase() === c.account.toLowerCase();
}

export function createIssueClaims({ claims, jobs, maxActive, delivery, allowedIssues, signal, connectionFor,
  permits, save, saveStopped, log, verify, dispatchReady, evidenceVersion }: {
  evidenceVersion?: (batch: string, number: number) => string | false | undefined;
  claims: ReadonlyMap<number, Claim>;
  jobs: Set<Promise<void>>;
  maxActive: number;
  delivery: IssueClaimCapabilities | undefined;
  allowedIssues: ReadonlySet<number> | undefined;
  signal: AbortSignal;
  connectionFor: (actor: string) => IssueTracker;
  permits: (actor: string) => boolean;
  save: SaveIssueClaim;
  saveStopped: (owner: Claim, stopped: Claim, event: string) => boolean;
  log: (event: GitHubIssueEvent) => boolean;
  verify: VerifyIssue;
  dispatchReady: () => void;
}) {
  // 在首次异步认领完成前，保留进程内的同一认领请求，防止重复指派。
  let pending: { id: string; actor: string; task: Promise<void> } | undefined;

  async function execute(c: Claim, item: IssueDetail) {
    const current = () => claims.get(c.number) ?? c;
    let report: string | undefined;
    try {
      report = await verify(item, id => save({ ...current(), sessionId: id }, "connected"), signal,
        accountAssignment => save({ ...current(), accountAssignment }, "account-assigned"));
      save({ ...current(), phase: "done", report }, "completed");
    } catch (error) {
      const uncertain = signal.aborted || error instanceof IssueVerificationUncertain || report !== undefined;
      const stopped: Claim = { ...current(), ...(report === undefined ? {} : { report }), phase: uncertain ? "uncertain" : "failed" };
      saveStopped(c, stopped, uncertain ? "reconcile" : "failed");
    }
  }
  async function acquire(id: string, actor: string, connection: IssueTracker, account: string,
    issue: IssueDetail, spec?: DeliverySpec, approval?: Claim["approval"]) {
    if (claims.has(issue.number)) throw new IssueActionError(409, "Issue 已在工作台处理。");
    if (issue.state !== "OPEN" || issue.assignees.length) throw new IssueActionError(409, "Issue 已关闭或已有人负责，请刷新。");
    signal.throwIfAborted();
    if (spec && !issuePublisher(connection)) throw new IssueActionError(503, "连接不支持工单交付。");
    let c: Claim = { ...observeRemoteIssue(issue), requestId: id, claimedBy: actor, account, phase: "claiming",
      ...(spec ? { delivery: spec } : {}), ...(approval ? { approval } : {}) };
    save(c, "reserved");
    try {
      await connection.assign(c.number, account);
      const observed = await connection.read(c.number);
      c = { ...c, ...observeRemoteIssue(observed) };
      if (!stillAssignee(c, observed)) {
        save({ ...c, phase: "conflict" }, "conflict");
        throw new IssueActionError(409, "回读负责人冲突或 Issue 已关闭，已停止派发。");
      }
      signal.throwIfAborted();
      if (spec) {
        save({ ...c, phase: "waiting" }, "queued");
        return;
      }
      c = { ...c, phase: "running" };
      save(c, "dispatched");
      const job = execute(c, observed);
      jobs.add(job);
      void job.finally(() => jobs.delete(job));
    } catch (error) {
      if (claims.get(c.number)?.phase === "conflict") throw error;
      if (!saveStopped(c, { ...c, phase: "uncertain", claimUncertain: true }, "reconcile")) {
        throw new IssueActionError(503, "无法保存 GitHub 工单状态。");
      }
      throw new IssueActionError(503, "认领结果待核对，请刷新 GitHub 状态。");
    }
  }

  async function claimApproved(id: string, actor: string, specs: ReadonlyMap<number, DeliverySpec & { issueRevision: string }>,
    approval: Omit<NonNullable<Claim["approval"]>, "issueRevision">, recovering = false) {
    if (!delivery?.conversation || !permits(actor)) throw new IssueActionError(403, "当前成员未获交付权限。");
    if (delivery.requireQuality && !qualityBindingCurrent(approval.quality)) throw new IssueActionError(409, "工单缺少当前质量校验。");
    if ([...specs.values()].some(spec => spec.createFiles?.length
      && (delivery.executionMode !== "local" || !spec.baseRevision || !qualityBindingCurrent(approval.quality)))) {
      throw new IssueActionError(409, "新建文件需要本机执行和冻结版本的批次授权。");
    }
    if (pending) throw new IssueActionError(409, "已有成员正在认领，请重试。");
    const task = (async () => {
      const versions = new Map([...specs.keys()].map(n => [n, evidenceVersion?.(id, n)]));
      const connection = connectionFor(actor);
      const account = await connection.account();
      const issues = await Promise.all([...specs.keys()].map(number => connection.read(number)));
      const ready = issues.map(issue => {
        const spec = specs.get(issue.number);
        if (!spec || issueRevision(issue) !== spec.issueRevision) throw new IssueActionError(409, "工单内容已变化，请重新规划。");
        const { issueRevision: revision, ...deliverySpec } = spec;
        const authorization = { ...approval, issueRevision: revision };
        const prior = claims.get(issue.number);
        if (prior && recovering && prior.requestId === id && prior.claimedBy === actor
          && prior.account.toLowerCase() === account.toLowerCase()
          && isDeepStrictEqual(prior.delivery, deliverySpec) && isDeepStrictEqual(prior.approval, authorization)) {
          if (prior.phase === "uncertain" && prior.claimUncertain && stillAssignee(prior, issue)) {
            return { issue, resume: prior, deliverySpec, authorization };
          }
          if (prior.phase === "submitted") return undefined;
          if (["waiting", "waitingDevice", "deviceOffered", "checkingSources", "developing", "readyToPublish", "publishing", "deliveryFailed"].includes(prior.phase)
            && stillAssignee(prior, issue)) return undefined;
        }
        if (prior || issue.state !== "OPEN" || issue.assignees.length || issue.pulls.length) {
          throw new IssueActionError(409, "工单状态已变化，请重新规划。");
        }
        return { issue, deliverySpec, authorization };
      });
      for (const entry of ready) {
        if (!entry) continue;
        const current = evidenceVersion?.(id, entry.issue.number);
        if (current === false || current !== versions.get(entry.issue.number)) continue;
        if (entry.resume) save({ ...entry.resume, ...observeRemoteIssue(entry.issue), phase: "waiting", claimUncertain: false }, "claim-recovered");
        else await acquire(id, actor, connection, account, entry.issue, entry.deliverySpec, entry.authorization);
      }
    })().finally(() => { pending = undefined; });
    pending = { id, actor, task };
    await task;
    dispatchReady();
  }

  async function claim(id: string, actor: string) {
    if (delivery?.conversation) throw new IssueActionError(403, "请从对话的待决策授权本轮工单。");
    if (!permits(actor)) throw new IssueActionError(403, "这位成员还未连接 GitHub 执行账号。");
    function audit(action: string) {
      if (!log({ kind: "github.issue", details: { action, actor, requestId: id } })) throw new IssueActionError(503, "无法记录认领请求。");
    }
    const prior = pending?.id === id ? pending.actor : [...claims.values()].find(c => c.requestId === id)?.claimedBy;
    if (prior) {
      if (prior !== actor) {
        audit("conflict");
        throw new IssueActionError(409, "该请求属于另一位成员。");
      }
      audit("replay");
      return pending?.id === id ? pending.task : undefined;
    }
    if (pending || jobs.size >= maxActive) {
      audit("busy");
      throw new IssueActionError(409, pending ? "已有成员正在认领，请刷新工单。" : "执行中的 GitHub 工单达到并发上限。");
    }
    audit("request");
    const task = (async () => {
      const connection = connectionFor(actor);
      const account = await connection.account();
      const rows = await connection.candidates(new Set(claims.keys()), allowedIssues);
      const next = rows.find(row => !claims.has(row.number) && (!delivery || delivery.specs.has(row.number)));
      if (!next) throw new IssueActionError(409, "当前没有可领取的无人负责 Issue。");
      await acquire(id, actor, connection, account, await connection.read(next.number), delivery?.specs.get(next.number));
      dispatchReady();
    })().finally(() => { pending = undefined; });
    pending = { id, actor, task };
    return task;
  }
  return { claim, claimApproved, pendingRequest: () => pending?.id, current: () => pending?.task };
}
