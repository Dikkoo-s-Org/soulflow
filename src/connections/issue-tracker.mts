import { sha256Hex } from "../integrity/sha256.mts";

// 连接层只公开工单事实与可用操作，供应商请求、凭据和模型输入分别留在各自边界。
export type IssueSummary = { number: number; title: string; url: string; state: string; assignees: string[] };
export type IssuePull = {
  number: number; state: string; url: string;
  ci?: string; head?: string; mergeCommit?: string; draft?: boolean;
  baseName?: string;
  baseRevision?: string;
  mergedBy?: string;
  mergeable?: "CONFLICTING" | "MERGEABLE" | "UNKNOWN";
  mergeStateStatus?: "BEHIND" | "BLOCKED" | "CLEAN" | "DIRTY" | "DRAFT" | "HAS_HOOKS" | "UNKNOWN" | "UNSTABLE";
  reviewDecision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED";
};
// 已合并后目标分支仍会前进，历史验证只跟随当时的 PR 头和目标分支名。
export function samePullRevision(pull: IssuePull, observed: IssuePull | undefined) {
  return observed?.number === pull.number && observed.state === pull.state && observed.head === pull.head
    && observed.baseName === pull.baseName && (pull.state === "MERGED" || observed.baseRevision === pull.baseRevision);
}

export type IssuePullChanges = { mergeBase: string; files: { path: string; diff: string }[] };
export type IssueDetail = IssueSummary & {
  pulls: IssuePull[];
  body: string;
  previousUrl?: string;
};
export type IssueCreation = { title: string; body: string };
export type PlanningReference = { number: number; title: string; body: string } & (
  { kind: "issue"; state: "OPEN" | "CLOSED"; assigned: boolean }
  | { kind: "pull"; state: "OPEN" | "CLOSED" | "MERGED"; head: string; mergeCommit?: string }
);
export const maxIssueBodyCharacters = 8000;
export type IssueCreator = {
  create(input: IssueCreation, account?: string): Promise<number>;
  findCreated(marker: string, creator: string, since: string): Promise<number[]>;
};
export type RepairIssueTracker = {
  comment(number: number, body: string, account: string): Promise<void>;
  commentsWithMarker(number: number, marker: string, account: string): Promise<string[]>;
  close(number: number, account: string): Promise<void>;
  containsCommit(head: string, ancestor: string): Promise<boolean>;
};
export type IssueTracker = {
  repo: string;
  remoteRepo?: string;
  candidates(exclude?: ReadonlySet<number>, allowed?: ReadonlySet<number>): Promise<IssueSummary[]>;
  read(number: number): Promise<IssueDetail>;
  readPlanningReferences?(numbers: readonly number[]): Promise<ReadonlyMap<number, PlanningReference>>;
  account(): Promise<string>;
  assign(number: number, login: string): Promise<void>;
  creation?: IssueCreator;
  repairIssues?: RepairIssueTracker;
};

export type IssueMergeTarget = { number: number; base: string; head: string };
export type IssueMergeChecks = { baseRevision: string } | "pending" | "failed" | "unknown" | "unprotected" | "changed";

export type IssuePublisher = {
  currentRevision?(): Promise<string>;
  mergeChecks?(target: IssueMergeTarget, signal: AbortSignal): Promise<IssueMergeChecks>;
  merge?(target: IssueMergeTarget & { baseRevision: string }, signal: AbortSignal, beforeWrite: () => void | Promise<void>): Promise<string | null>;
  checkout(target: string, signal: AbortSignal): Promise<{
    base: string; author: string; email: string;
    publicRepo?: { repo: string; id: string; current(): Promise<boolean> };
  }>;
  publish(input: { workspace: string; issue: number; branch: string; base: string; head: string; title: string; body?: string }, signal: AbortSignal): Promise<IssuePull>;
  find(branch: string, head: string, knownPull?: number): Promise<IssuePull | undefined>;
  reviewChanges?(pull: IssuePull, signal: AbortSignal, expectedBaseRevision?: string): Promise<IssuePullChanges>;
  takeoverPaths?(target: { pull: number; branch: string; base: string; from: string; head: string },
    signal: AbortSignal): Promise<readonly string[] | null>;
  checkoutPublished?(workspace: string, target: { branch: string; head: string }, signal: AbortSignal): Promise<void>;
  updatePublished?(input: { workspace: string; branch: string; from: string; head: string; pull: number; base: string;
    integrationRevision?: string; tested?: { baseRevision: string; tree: string } }, signal: AbortSignal): Promise<IssuePull>;
};

export type DeliveryTracker = IssueTracker & { delivery: IssuePublisher };

export function issuePublisher(tracker: IssueTracker): IssuePublisher | undefined {
  return (tracker as Partial<DeliveryTracker>).delivery;
}

export function issueRevision(issue: Pick<IssueDetail, "title" | "body">) {
  return sha256Hex(JSON.stringify([issue.title, issue.body]));
}
