import type { Server } from "node:http";
import type { defaultAuditThresholds } from "../audit/activity-report.mts";
import type { githubExecutionMode as readGitHubExecutionMode, inputLimits as readInputLimits, workbenchLimits } from "../config/workbench.mts";
import type { IssueTracker } from "../connections/issue-tracker.mts";
import type { CodexAccountDispatch } from "../execution/codex/accounts/dispatch.mts";
import type { createCodeWorkerPool } from "../execution/code-worker/pool.mts";
import type { VerifyIssue } from "../delivery/execution-contracts.mts";
import type { createLocalDispatch } from "../local-dispatch/batch.mts";
import type { QualityReviewer, TicketSourceReviewer } from "../planning/tickets/quality.mts";
import type { ProjectSettings } from "../planning/project-context.mts";
import type { createCodexInbox } from "./decisions/inbox.mts";
import type { CandidatePlanningScope } from "./issue/discovery.mts";
import type { StageBackfillConfig } from "./issue/stage-backfill.mts";
import type { AutoMergePolicy } from "./issue/auto-merge.mts";
import type { IssueDeliveryOptions } from "./issue/contracts.mts";
import type { RepositoryJestCheck } from "../delivery/validation.mts";
import type { MemberKeys } from "./members.mts";
import type { RemoteLanConfig } from "./device/ingress.mts";
import type { TrustedVerificationConfigs } from "./trusted-verification.mts";

// 自定义执行夹具须显式注入评价接口，避免受控测试意外启动真实模型。
export type LiveOptions = [workspace: string, startAttempt?: Parameters<typeof createCodexInbox>[1]["startAttempt"],
  researchEvaluator?: import("../planning/conversation/state.mts").ResearchEvaluator];
export type RepositorySettings = Readonly<Record<string, {
  workspace: string;
  planPath?: string;
  members: Readonly<Record<string, string>>;
  verificationBundle?: TrustedVerificationConfigs;
  repositoryJest?: Omit<RepositoryJestCheck, "repo">;
}>>;
export type WorkbenchOptions = {
  readGoalAcceptance?: import("./conversation/acceptance.mts").ReadGoalAcceptance;
  knowledgeDatabase?: string;
  limits?: ReturnType<typeof workbenchLimits>;
  inputLimits?: ReturnType<typeof readInputLimits>;
  auditThresholds?: typeof defaultAuditThresholds;
  dispatchConcurrency?: number;
  githubExecutionMode?: ReturnType<typeof readGitHubExecutionMode>;
  githubCreateFiles?: readonly string[];
  localNativeRepoId?: string;
  dispatchAdapters?: Omit<NonNullable<Parameters<typeof createLocalDispatch>[2]>, "record" | "store" | "artifactRoot">;
  project?: ProjectSettings;
  members?: MemberKeys;
  issueTracker?: IssueTracker;
  repositories?: RepositorySettings;
  repositoryTracker?: (workspace: string, repo: string, login: string) => IssueTracker;
  verifyIssue?: VerifyIssue;
  issueDelivery?: Omit<IssueDeliveryOptions, "prepare"> & { image: string; model?: string; planningModel?: string; timeoutMs: number;
    verificationBundle?: TrustedVerificationConfigs };
  memberTrackers?: ReadonlyMap<string, IssueTracker>;
  candidateDiscovery?: boolean;
  candidateProjects?: import("./issue/discovery.mts").CandidateProjectOptions | undefined;
  autoPlanIssues?: CandidatePlanningScope;
  stageBackfill?: StageBackfillConfig;
  autoMerge?: { policy: AutoMergePolicy; connection?: IssueTracker };
  hostName?: string;
  codexAccounts?: CodexAccountDispatch;
  remoteLan?: RemoteLanConfig;
  codeDevices?: ReadonlySet<string>;
  createWorkers?: typeof createCodeWorkerPool;
  qualityReviewer?: QualityReviewer;
  ticketSourceReviewer?: TicketSourceReviewer;
  qualityModel?: string;
};

export type StartWorkbench = (receiptDelay?: number, live?: LiveOptions, auditPath?: string, options?: WorkbenchOptions) => Server;
