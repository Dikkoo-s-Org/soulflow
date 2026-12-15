import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { sha256HexPattern } from "../../integrity/sha256.mts";
import { isIssueBranch } from "../../connections/git/issue-branch.mts";
import { narrowClaim } from "../../delivery/issue/phase-narrow.mts";
import { isDeepStrictEqual } from "node:util";
import type { Checkpoint } from "../../audit/contracts.mts";
import { issuePublisher, issueRevision, type IssuePull, type IssueTracker } from "../../connections/issue-tracker.mts";
import type { GitHubIssueEvent } from "../../delivery/issue/events.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { deliveryReviewEligibility, type DeliveryReviewReceipt } from "../../planning/delivery-review.mts";
import { qualityBindingCurrent } from "../../planning/tickets/quality/policy.mts";

const invalidBranchCharacters = "~^:?*[\\";
const intentId = (pull: number, head: string) => `pull:${pull}:${head}`;

export type AutoMergePolicy = { repo: string; base: string; account: string; rulesAccount?: string; branchRestricted: true };
export type AutoMergeRecord = { kind: "intent"; issue: number; pull: number; branch: string; base: string; head: string;
  account: string; packetId: string; flowId: string; submitted: boolean; requestMerge?: string; merge?: string; mergedBy?: string };
export type AutoMergeDispatchOptions = { policy: AutoMergePolicy; connection: IssueTracker;
  store: Checkpoint<AutoMergeRecord, GitHubIssueEvent> };

export function readAutoMergePolicy(raw: string | undefined): AutoMergePolicy | undefined {
  if (raw === undefined) return;
  try {
    const value = JSON.parse(raw) as Partial<AutoMergePolicy> | null;
    if (value && Object.keys(value).length === (value.rulesAccount === undefined ? 4 : 5) && value.branchRestricted === true
      && typeof value.repo === "string" && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(value.repo)
      && !value.repo.endsWith("/.") && !value.repo.endsWith("/..")
      && typeof value.base === "string" && value.base !== "@" && !value.base.endsWith(".")
      && !value.base.startsWith("-") && !value.base.includes("..") && !value.base.includes("@{")
      && ![...value.base].some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127
        || invalidBranchCharacters.includes(character))
      && value.base.split("/").every(part => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"))
      && typeof value.account === "string" && /^[a-z\d][a-z\d-]{0,38}$/i.test(value.account)
      && (value.rulesAccount === undefined || (typeof value.rulesAccount === "string" && /^[a-z\d][a-z\d-]{0,38}$/i.test(value.rulesAccount)))) {
      return { repo: value.repo, base: value.base, account: value.account, branchRestricted: true,
        ...(value.rulesAccount === undefined ? {} : { rulesAccount: value.rulesAccount }) };
    }
  } catch { /* 配置错误只报告字段要求。 */ }
  throw Error("SOULFLOW_GITHUB_AUTO_MERGE 必须提供 repo、base、account，并确认 GitHub 将该身份的合并权限限制在目标分支。");
}

function matchingPull(pull: IssuePull | undefined, number: number, head: string, base: string): pull is IssuePull {
  return pull?.number === number && pull.head === head && pull.baseName === base;
}

function readyPull(pull: IssuePull) {
  return pull.state === "OPEN" && pull.draft === false && pull.mergeable === "MERGEABLE"
    && pull.mergeStateStatus === "CLEAN" && pull.ci === "SUCCESS"
    && (pull.reviewDecision === undefined || pull.reviewDecision === "APPROVED");
}

function repairInProgress(claim: Claim) {
  const state = claim.reviewFix?.state;
  return state === "running" || state === "publishing";
}

export function createIssueAutoMerge({ policy, connection, store }: AutoMergeDispatchOptions, repo: string,
  claims: ReadonlyMap<number, Claim>, currentReview: (claim: Claim) => DeliveryReviewReceipt | undefined,
  signal: AbortSignal, log: (event: GitHubIssueEvent) => boolean) {
  if (policy.branchRestricted !== true || [repo, connection.repo].some(name => name.toLowerCase() !== policy.repo.toLowerCase())) {
    throw Error("自动合并配置与 GitHub 交付仓库不一致。");
  }
  const remote = issuePublisher(connection);
  const intents = new Map<string, AutoMergeRecord>();
  const lastOutcome = new Map<number, string>();
  for (const record of store.load((payload, row) => {
    if (!payload || typeof payload !== "object") return "intent";
    const record = payload as Partial<AutoMergeRecord>;
    if (record.kind !== "intent" || typeof record.issue !== "number" || !Number.isSafeInteger(record.issue) || record.issue < 1
      || typeof record.pull !== "number" || !Number.isSafeInteger(record.pull) || record.pull < 1
      || typeof record.head !== "string" || !gitSha1Pattern.test(record.head) || row.id !== intentId(record.pull, record.head)
      || typeof record.packetId !== "string" || !sha256HexPattern.test(record.packetId)
      || typeof record.flowId !== "string" || !record.flowId
      || typeof record.branch !== "string" || !isIssueBranch(record.branch, record.issue)
      || typeof record.base !== "string" || !record.base || typeof record.account !== "string" || !record.account
      || typeof record.submitted !== "boolean" || (record.mergedBy !== undefined && typeof record.mergedBy !== "string")
      || (record.requestMerge !== undefined && (typeof record.requestMerge !== "string" || !gitSha1Pattern.test(record.requestMerge)))
      || (record.merge !== undefined && (typeof record.merge !== "string" || !gitSha1Pattern.test(record.merge)))) return "intent";
  })) {
    intents.set(intentId(record.pull, record.head), record);
  }
  let running: Promise<void> | undefined;

  function event(action: string, issue: number, pull: number, head: string | undefined, flowId: string | undefined,
    extra: { reason?: string; merge?: string; base?: string; packetId?: string; githubAccount?: string } = {}): GitHubIssueEvent {
    const details = { action, pull, head, ...extra };
    return { kind: "github.issue", subject: `${repo}#${issue}`, flowId, details };
  }

  function outcome(issue: number, pull: number, head: string | undefined, flowId: string | undefined, reason: string) {
    const key = `${head ?? ""}:${reason}`;
    if (lastOutcome.get(pull) === key) return;
    if (log(event("auto-merge-paused", issue, pull, head, flowId, { reason }))) lastOutcome.set(pull, key);
  }

  function receiptMatches(claim: Claim, receipt: DeliveryReviewReceipt) {
    const { approval, pull } = claim;
    const { key } = receipt;
    return qualityBindingCurrent(approval?.quality) && !!approval && !!pull?.head
      && sha256HexPattern.test(receipt.packetId) && gitSha1Pattern.test(key.mergeBase)
      && key.issue === claim.number && key.issueRevision === approval.issueRevision
      && key.plan.id === approval.planId && key.plan.version === approval.version
      && isDeepStrictEqual(key.plan.quality, approval.quality)
      && deliveryReviewEligibility({ repo, pull: pull.number, head: pull.head }, receipt).eligible;
  }

  function currentReceipt(claim: Claim) {
    if (claims.get(claim.number) !== claim || repairInProgress(claim)) return;
    const receipt = currentReview(claim);
    if (receipt && receiptMatches(claim, receipt)) return receipt;
  }

  function saveIntent(intent: AutoMergeRecord) {
    const action = intent.merge
      ? intent.requestMerge === intent.merge && intent.mergedBy?.toLowerCase() === intent.account.toLowerCase()
        ? "auto-merge-confirmed" : "auto-merge-observed"
      : intent.requestMerge ? "auto-merge-acknowledged" : intent.submitted ? "auto-merge-submitting" : "auto-merge-reserved";
    const account = intent.merge ? intent.mergedBy : intent.account;
    const id = intentId(intent.pull, intent.head);
    const entry = event(action, intent.issue, intent.pull, intent.head, intent.flowId,
      { base: intent.base, packetId: intent.packetId, ...(account ? { githubAccount: account } : {}),
        ...(intent.merge ? { merge: intent.merge } : {}) });
    if (!store.save(id, intent, entry)) {
      throw Error("无法保存自动合并意图或回执。");
    }
    intents.set(id, intent);
    log(entry);
  }

  async function reconcile(intent: AutoMergeRecord) {
    if (!remote || intent.merge) return;
    try {
      const observed = await remote.find(intent.branch, intent.head, intent.pull);
      if (matchingPull(observed, intent.pull, intent.head, intent.base) && observed.state === "MERGED"
        && observed.mergeCommit && gitSha1Pattern.test(observed.mergeCommit)) {
        saveIntent({ ...intent, merge: observed.mergeCommit, ...(observed.mergedBy ? { mergedBy: observed.mergedBy } : {}) });
        return;
      }
    } catch {
      outcome(intent.issue, intent.pull, intent.head, intent.flowId, "merge-readback-unavailable");
      return;
    }
    outcome(intent.issue, intent.pull, intent.head, intent.flowId, "merge-awaiting-readback");
  }

  async function consider(claim: Claim) {
    const submission = narrowClaim(claim);
    if (submission?.phase !== "submitted") return;
    const { target, pull } = submission;
    const { approval } = claim;
    if (!approval || !claim.delivery?.baseRevision
      || claim.state !== "OPEN" || !isIssueBranch(target.branch, claim.number)) return;
    const pause = (reason: string) => outcome(claim.number, pull.number, pull.head, approval.flowId, reason);
    const head = pull.head;
    if (!head || !gitSha1Pattern.test(head) || target.head !== head || pull.baseName !== policy.base || !readyPull(pull)) {
      return pause("pull-not-ready");
    }
    const id = intentId(pull.number, head);
    const prior = intents.get(id);
    if (prior?.merge || prior?.submitted) return;
    if (repairInProgress(claim)) return pause("review-fix-in-progress");
    const receipt = currentReceipt(claim);
    if (!receipt) return pause("review-not-current");
    if (!remote?.mergeChecks || !remote.merge || !remote.reviewChanges) return pause("merge-capability-unavailable");
    const input = { number: pull.number, head, base: policy.base };
    const observed = await remote.find(target.branch, head, pull.number);
    if (!matchingPull(observed, pull.number, head, policy.base) || !readyPull(observed)) return pause("pull-changed");
    const [account, checks] = await Promise.all([connection.account(), remote.mergeChecks(input, signal)]);
    if (account.toLowerCase() !== policy.account.toLowerCase()) return pause("merge-account-mismatch");
    if (typeof checks === "string") return pause(`required-ci-${checks}`);
    // 目标前进时共同祖先可以不变，不能用旧目标上的补验替代当前检查。
    const reviewedBase = "reviewedBaseRevision" in receipt ? receipt.reviewedBaseRevision : pull.baseRevision;
    if (reviewedBase !== undefined && reviewedBase !== checks.baseRevision) return pause("review-base-changed");
    const [latest, comparison] = await Promise.all([
      remote.find(target.branch, head, pull.number),
      remote.reviewChanges(observed, signal, checks.baseRevision),
    ]);
    if (comparison.mergeBase !== receipt.key.mergeBase) return pause("review-base-changed");
    if (!matchingPull(latest, pull.number, head, policy.base) || !readyPull(latest)) return pause("pull-changed");
    if (signal.aborted || currentReceipt(claim) !== receipt || intents.get(id) !== prior) return pause("review-or-claim-changed");
    const intent: AutoMergeRecord = { kind: "intent", issue: claim.number, pull: pull.number, branch: target.branch,
      base: policy.base, head, account, packetId: receipt.packetId, flowId: approval.flowId, submitted: false };
    // 请求可能执行成功却没有回执。保留意图后，后续同步只回读这个 PR。
    const reservation = prior && isDeepStrictEqual(prior, intent) ? prior : intent;
    if (reservation !== prior) saveIntent(reservation);
    const submitted = { ...intent, submitted: true };
    try {
      const requestMerge = await remote.merge({ ...input, baseRevision: checks.baseRevision }, signal, async () => {
        const issue = await connection.read(claim.number);
        if (issue.number !== claim.number || issue.state !== "OPEN" || issueRevision(issue) !== approval.issueRevision
          || issue.assignees.length !== 1 || issue.assignees[0]?.toLowerCase() !== claim.account.toLowerCase()
          || !issue.pulls.some(candidate => matchingPull(candidate, pull.number, head, policy.base) && readyPull(candidate))) {
          throw Error("合并前工单的状态或授权已变化。");
        }
        signal.throwIfAborted();
        if (currentReceipt(claim) !== receipt || intents.get(id) !== reservation) throw Error("复核范围在合并前发生变化。");
        saveIntent(submitted);
      });
      if (requestMerge === null) {
        saveIntent(reservation);
        return pause("merge-rejected");
      }
      if (gitSha1Pattern.test(requestMerge)) saveIntent({ ...submitted, requestMerge });
    } catch {
      pause(intents.get(id)?.submitted ? "merge-response-unconfirmed" : "merge-preflight-changed");
    }
    const recorded = intents.get(id);
    if (recorded?.submitted) await reconcile(recorded);
  }

  async function scan() {
    for (const intent of intents.values()) {
      if (signal.aborted) return;
      await reconcile(intent);
    }
    for (const claim of claims.values()) {
      if (signal.aborted) return;
      try {
        await consider(claim);
      } catch {
        if (claim.pull) outcome(claim.number, claim.pull.number, claim.pull.head, claim.approval?.flowId, "merge-preflight-unavailable");
      }
    }
  }

  return {
    afterSync(sync: (force?: boolean) => Promise<unknown>) {
      return async (force?: boolean) => {
        await sync(force);
        if (signal.aborted) return;
        running ??= scan().finally(() => { running = undefined; });
        await running;
      };
    },
    current: () => running,
  };
}
