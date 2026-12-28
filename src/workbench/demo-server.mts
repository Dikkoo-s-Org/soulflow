import type { LiveOptions, WorkbenchOptions } from "./server-options.mts";
import { openKnowledge, validateKnowledge, type Knowledge } from "../knowledge/store.mts";
import { delegatedReview } from "../knowledge/config.mts";
import { createGitHubSelector } from "../planning/github-selection.mts";
import { createConversationDelivery, type IssueProposal } from "./conversation/delivery.mts";
import { createPlannedIssuePublication, type IssuePublication } from "./issue/publication.mts";
import { X509Certificate } from "node:crypto";
import { createIssueDeveloper } from "../execution/issue/deliver.mts";
import { createDeliveryRecoveryHistory } from "../delivery/recovery-history.mts";
import { createRepairCandidateInspector } from "../execution/candidate/repair-inspection.mts";
import { createCodexDeliveryReviewer } from "./review-adapters/delivery.mts";
import { createCodexQualityReviewer, createCodexTicketSourceReviewer } from "./review-adapters/quality.mts";
import { assertGitPathMissing, createPlanningFileCatalog, qualitySources } from "../connections/git/sources.mts";
import type { DeliveryReviewScope } from "../planning/delivery-review.mts";
import { createIssueVerifier, } from "../execution/issue/verify.mts";
import { createIssueDispatch, type Claim, type IssueDeliveryOptions } from "./issue/dispatch.mts";
import { createGitHubDeliveryReviewer } from "./issue/pull-review.mts";
import { loadTrustedVerifications } from "./trusted-verification.mts";
import { createPrePrAmendments, type PrePrAmendmentEvent } from "./issue/amendment/record.mts";
import { createServer, type Server } from "node:http";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultAuditThresholds } from "../audit/store.mts";
import { scrubAuditText } from "../audit/redaction.mts";
import { createLocalDispatch, type Run } from "../local-dispatch/batch.mts";
import { createDispatchMonitor } from "../execution/dispatch-monitor.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../execution/remote/handoff.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../execution/code-worker/pool.mts";
import { qualitySourceMaxFiles, readCodeWorkerConfig, runtimeInteger, runtimeTimeout, workbenchLoopback as address } from "../config/runtime.mts";
import { dispatchConcurrency as readDispatchConcurrency,
  githubExecutionMode as readGitHubExecutionMode, inputLimits as readInputLimits, workbenchLimits } from "../config/workbench.mts";
import { createLocalCodexRuntime, createResearchPlanner } from "./local-codex-runtime.mts";
import { createArticleWriter } from "../content/article.mts";
import { contentEndpoint } from "./http/content.mts";
import { createIssueUsage } from "./issue/usage.mts";
import { finishCodexTask } from "../execution/codex/admission.mts";
import { startCodexQuestionAttempt } from "../execution/codex/attempt.mts";
import { createRemoteWorkerIngress, } from "./device/ingress.mts";
import { createConversationFlows, type Artifact, type Flow, type StoredFlow } from "../planning/conversation/flow.mts";
import { readRelatedIssues, snapshotIssueCandidates } from "../planning/project-context.mts";
import { matchesPlanningIssue, planningRepositories, requestedIssueNumber } from "../planning/issue-references.mts";
import type { IssueTracker } from "../connections/issue-tracker.mts";
import { createWorkbenchProjectContext } from "./project-sources.mts";
import { createCodexInbox } from "./decisions/inbox.mts";
import { createPlanningExperience, freezePlanningSources, publicPlanningFile, researchExperienceInput } from "./frozen-planning-sources.mts";
import { createDecisionDemo, type DecisionCard } from "./decisions/demo.mts";
import { createAcceptance, maxAcceptanceNote, type StoredAcceptance } from "./acceptance.mts";
import { createMembers } from "./members.mts";
import { bindWorkbench } from "./recovery.mts";
import { createWorkbenchRequestHandler, readWorkbenchAssets } from "./http/router.mts";
import { createTicketDrafts } from "./ticket-drafts/service.mts";
import { createWorkbenchSnapshot } from "./snapshot/page.mts";
import { createDispatchStatus } from "./snapshot/dispatch.mts";
import { createPlanRevision } from "./plan-revision.mts";
import { createProjectCandidateReader, planDiscoveredIssues } from "./issue/discovery.mts";
import { createStageBackfill } from "./issue/stage-backfill.mts";
import { createGitHubIssues } from "../connections/github/tracker.mts";
import type { AutoMergeDispatchOptions } from "./issue/auto-merge.mts";
import { createRepositoryWorkbench, type RepositoryWorkbenchContext } from "./issue/repositories.mts";
import type { ReviewIssueDelivery } from "./issue/contracts.mts";
import { openWorkbenchStores, readStageBackfillIssue, stageBackfillArea } from "./workbench-stores.mts";

const defaultLimits = workbenchLimits({});
const defaultInputLimits = readInputLimits({});

// 仅阅读快照显示提示，保留原始报告、检查点和正文偏移。历史版本使用各自的评价。
function archiveResearchNotice(artifact: Artifact): Artifact {
  const evaluation = artifact.researchEvaluation;
  if (artifact.kind !== "research" || !evaluation) return artifact;
  const labels = { refuted: "原文反驳", conflicting: "依据冲突", empty: "未回答问题", insufficient: "证据不足" };
  const sections = artifact.sections.map((section, index) => {
    const warnings = new Set<string>();
    for (const conclusion of evaluation.conclusions) {
      if (conclusion.locator.section === index && conclusion.judgment !== "supported") {
        warnings.add(labels[conclusion.judgment]);
      }
    }
    if (!warnings.size && evaluation.state !== "evaluated") warnings.add("尚未核实");
    if (!warnings.size) return section;
    return { ...section, title: `${section.title} · ${[...warnings].join("、")}` };
  });
  return { ...artifact, sections };
}

// 普通请求只改变本轮候选查询，不写入自动发现的受理键或绑定记录。
export async function loadPlanningCandidates(flow: Pick<Flow, "prompt" | "discoveredIssue" | "mode">,
  tracker: Pick<IssueTracker, "repo" | "remoteRepo">, suggest: ReturnType<typeof createIssueDispatch>["suggest"]) {
  if (flow.mode === "discussion") return;
  const repositories = planningRepositories(tracker.repo, tracker.remoteRepo);
  const number = flow.discoveredIssue?.number ?? requestedIssueNumber(flow.prompt, repositories);
  if (number === undefined) return suggest().catch(() => undefined);
  const issues = await suggest(number, "freeze");
  if (flow.discoveredIssue) return issues;
  // 定向清单不得回退到默认候选，也不能信任连接返回的同号异仓正文。
  const target = issues.filter(issue => matchesPlanningIssue(issue, number, repositories));
  return target.length === 1 ? target : [];
}

export function createWorkbenchServer(receiptDelay?: number, live?: LiveOptions, auditPath?: string, options: WorkbenchOptions = {}) {
  return options.repositories
    ? createRepositoryWorkbench(createSingleWorkbenchServer, address, receiptDelay, live, auditPath, options, options.repositories)
    : createSingleWorkbenchServer(receiptDelay, live, auditPath, options);
}

function createSingleWorkbenchServer(receiptDelay?: number, live?: LiveOptions, auditPath?: string, {
  limits = defaultLimits, inputLimits = defaultInputLimits, auditThresholds = defaultAuditThresholds, readGoalAcceptance,
  dispatchConcurrency = readDispatchConcurrency({}), githubExecutionMode = readGitHubExecutionMode({}),
  dispatchAdapters, project, members, issueTracker, verifyIssue, issueDelivery, candidateDiscovery, autoPlanIssues,
  memberTrackers, hostName = hostname(), codexAccounts, remoteLan, codeDevices, qualityReviewer, ticketSourceReviewer, qualityModel,
  createWorkers = createCodeWorkerPool, stageBackfill, autoMerge, candidateProjects, githubCreateFiles, localNativeRepoId, knowledgeDatabase,
}: WorkbenchOptions = {}, repository?: RepositoryWorkbenchContext) {
  const createFilesAllowed = (!repository && githubExecutionMode === "local" && issueDelivery?.conversation)
    ? githubCreateFiles : undefined;
  if (codeDevices?.size && (!remoteLan || !issueDelivery || !issueTracker)) {
    throw Error("代码设备需要开启设备接入和 GitHub 对话工单交付。");
  }
  const memberFor = members && createMembers(members);
  if (memberFor && !live) throw Error("两位成员模式需要 Codex 工作台。");
  const repo = project?.githubRepo;
  const personal = live && !memberFor && !repository && repo && (!issueTracker || issueTracker.repo.toLowerCase() === repo.toLowerCase());
  if (knowledgeDatabase && personal && repo) validateKnowledge(knowledgeDatabase, repo);
  const loadProject = live && project ? createWorkbenchProjectContext(live[0], project) : undefined;
  const discoveryActor = memberFor ? "implementer" : "personal";
  if (autoPlanIssues && (!candidateDiscovery || !issueDelivery?.conversation || !issueTracker
    || !project?.planPath || project.githubRepo?.toLowerCase() !== issueTracker.repo.toLowerCase()
    || !memberTrackers?.has(discoveryActor) || !auditPath || auditPath === ":memory:")) {
    throw Error("自动规划需要持久化、匹配仓库的项目计划和已绑定 GitHub 的默认实施成员，并开启后台发现。");
  }
  if (candidateProjects && !memberFor) throw Error("多仓候选需要开启工作台成员登录。");
  const database = auditPath && auditPath !== ":memory:" ? resolve(auditPath) : undefined;
  const stageTracker = stageBackfill && (memberTrackers?.size ? memberTrackers.get(discoveryActor) : issueTracker);
  if (stageBackfill && (!loadProject || !database || !issueDelivery?.conversation || !issueTracker || !stageTracker?.creation
    || !project?.planPath || project.githubRepo?.toLowerCase() !== issueTracker.repo.toLowerCase()
    || stageTracker.repo.toLowerCase() !== issueTracker.repo.toLowerCase()
    || stageBackfill.approval.repo !== stageTracker.repo.toLowerCase())) {
    throw Error("阶段补单需要持久化工作台、匹配仓库的项目计划与支持建单的 GitHub 对话工单连接。");
  }
  if (autoMerge && (!live || !database || !issueDelivery?.conversation
    || issueTracker?.repo.toLowerCase() !== autoMerge.policy.repo.toLowerCase())) {
    throw Error("自动合并需要持久化的 GitHub 对话工单交付，且配置仓库须与交付仓库一致。");
  }
  // 静态资源无法读取时，队列和轮询还未启动，也没有资源锁需要清理。
  const assets = readWorkbenchAssets();
  const { audit, backfillAudit, mergeAudit, close: closeStore } = openWorkbenchStores({
    database, auditThresholds, backfillRepo: stageBackfill?.approval.repo, mergeRepo: autoMerge?.policy.repo,
  });
  function initialize<T>(assemble: () => T): T {
    try {
      return assemble();
    } catch (error) {
      try {
        closeStore();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "工作台装配失败，清理存储时也出错。");
      }
      throw error;
    }
  }
  const projectCandidates = initialize(() => candidateProjects && createProjectCandidateReader(candidateProjects, repo => {
    const primaryRepo = (issueTracker?.repo ?? project?.githubRepo)?.toLowerCase();
    if (!database || !primaryRepo || (repo !== primaryRepo && repo !== issueTracker?.remoteRepo?.toLowerCase())) return new Set<number>();
    const claims = audit.checkpoint<Claim>(`github-issues:${primaryRepo}`).load();
    return new Set(claims.map(claim => claim.number));
  }));
  const { answerMaxLength } = inputLimits;
  const demo = initialize(() => createDecisionDemo(receiptDelay, audit.record, answerMaxLength));
  const recovery = !!(live && database);
  const monitor = live ? initialize(() => createDispatchMonitor(
    hostName, Date.now, recovery ? audit.checkpoint("dispatch-monitor") : undefined,
  )) : undefined;
  const remoteLink = remoteLan
    ? initialize(() => {
      if (!recovery) throw Error("局域网设备接入需要持久化的 Codex 工作台。");
      const handoff = createRemoteHandoff(audit.checkpoint<RemoteDevice>("remote-devices"),
        audit.checkpoint<RemoteJob>("remote-jobs"), remoteLan.offlineMs, Date.now, audit.record);
      const code = issueDelivery && issueTracker ? createWorkers(audit.checkpoint<WorkerAttempt>("remote-code"),
        codeDevices ?? new Set<string>(), readCodeWorkerConfig(), Date.now, audit.record,
        (id, repo, issue, flowId): boolean => {
          const claim = issueTracker.repo.toLowerCase() === repo.toLowerCase() ? github?.amendmentClaim(issue) : undefined;
          if (!claim || claim.approval?.flowId !== flowId || claim.state !== "OPEN"
            || claim.assignees.length !== 1 || claim.assignees[0]?.toLowerCase() !== claim.account.toLowerCase()) return false;
          // 个人工作台的旧登记没有成员归属。设备 ID 准入和凭据核对仍由代码设备入口执行。
          return handoff.ownsDevice(id, claim.claimedBy)
            || (!memberFor && claim.claimedBy === "personal" && handoff.isUnownedDevice(id));
        }) : undefined;
      const timing = {
        pollMs: runtimeInteger("SOULFLOW_WORKER_POLL_MS", 250, 60_000),
        requestTimeoutMs: runtimeInteger("SOULFLOW_WORKER_REQUEST_TIMEOUT_MS", 1, 60_000),
      };
      return { handoff, code, timing, ingress: createRemoteWorkerIngress(handoff, remoteLan, code), cert: new X509Certificate(remoteLan.cert).toString() };
    })
    : undefined;
  let draftUsageKeys: ReturnType<typeof createConversationDelivery>["draftUsageKeys"] | undefined;
  const { offlineWorkerHistory, issueUsage } = initialize(
    () => {
      const offlineWorkerHistory = recovery && issueTracker && !remoteLink?.code
        ? audit.checkpoint<WorkerAttempt>("remote-code").load() : undefined;
      const issueUsage = recovery && issueTracker ? createIssueUsage(
        audit.checkpoint(`github-issue-usage:${issueTracker.repo.toLowerCase()}`),
        issue => remoteLink?.code?.attemptsForIssue(issueTracker.repo, issue) ?? offlineWorkerHistory?.filter(row =>
          row.repo.toLowerCase() === issueTracker.repo.toLowerCase() && row.issue === issue) ?? [],
        (flowId, requestId, issue) => draftUsageKeys?.(flowId, requestId, issue)) : undefined;
      return { offlineWorkerHistory, issueUsage };
    },
  );
  const localCodex = initialize(() => createLocalCodexRuntime(dispatchConcurrency, issueUsage, repository?.codex));
  let knowledge: Knowledge | undefined;
  const experience = (repository: string, goal: string) => async (signal: AbortSignal, send: (text: string) => void) => {
    if (live && knowledge && repository.toLowerCase() === knowledge.repo) {
      await knowledge.sendExcerpt(live[0], goal, signal, send);
    }
  };
  let queueFlows: ReturnType<typeof createConversationFlows> | undefined;
  let ticketDrafts: ReturnType<typeof createTicketDrafts> | undefined;
  const { codex, inbox, flows, dispatch, acceptance, github, issuePlanning, issueAmendments } = initialize(
    () => {
      const readOnly = localCodex.readOnly();
      const deliveryWorkers = githubExecutionMode === "auto" && codeDevices?.size ? remoteLink?.code : undefined;
      if (database) bindWorkbench(audit, live ? resolve(live[0]) : "", !!memberFor);
      if (recovery && live && memberFor) ticketDrafts = createTicketDrafts(live[0], audit.checkpoint("ticket-drafts"));
      const startQuestion = createResearchPlanner(live?.[1] ?? startCodexQuestionAttempt,
        audit.checkpoint("public-research"), issueUsage);
      const codex = live ? createCodexInbox(live[0], {
        limit: limits.codex, answerMaxLength,
        ...(knowledgeDatabase && personal && repo ? {
          experience,
          researchContext: (flow, base, signal, send) => knowledge && researchExperienceInput(live[0], knowledge, flow, base, signal, send),
          planningContext: (flow, scope) => knowledge && createPlanningExperience(live[0], knowledge, flow, scope),
        } : {}),
        startResearchEvaluation: readOnly, researchModel: qualityModel ?? issueDelivery?.planningModel,
        researchTimeoutMs: issueDelivery?.timeoutMs ?? runtimeTimeout("SOULFLOW_QUALITY_REVIEW_TIMEOUT_MS"),
        record(event) {
          if (event.kind === "attempt.started" && event.flowId && queueFlows?.managesAdmission(event.flowId)) {
            audit.record({ ...event, details: { ...event.details, status: "slot-assigned" } });
          } else audit.record(event);
        },
        startAttempt: localCodex.questions(options => {
          const flowId = options.admissionGroup;
          const queued = flowId && queueFlows?.managesAdmission(flowId) ? queueFlows : undefined;
          const attemptId = flowId && queued?.claimAdmission(flowId);
          if (queued && !attemptId) throw Error("无法持久化规划领取。");
          if (attemptId) options.onPlanningAdmission?.(attemptId);
          // 共享执行位分配后才领取，Codex 确认实际启动后再记录开工。
          let confirmed = false;
          return startQuestion(flowId && queued && attemptId ? { ...options, onThread: thread => {
            if (confirmed) return;
            if (!queued.confirmAdmissionStart(flowId, attemptId)) throw Error("无法持久化规划启动回执。");
            confirmed = true;
            options.onThread?.(thread);
          } } : options);
        }),
        onCapacityAvailable: () => queueFlows?.wakeQueued(),
        onParkingChange: (flowId, parked) => queueFlows?.setParked(flowId, parked),
        ...(monitor ? { monitor } : {}),
        ...(recovery ? { store: audit.checkpoint<DecisionCard>("decisions") } : {}),
      }) : undefined;
      const inbox = codex ?? demo;
      const reviewQuality = live ? qualityReviewer ?? createCodexQualityReviewer(live[0],
        qualityModel ?? issueDelivery?.planningModel, undefined, readOnly) : undefined;
      const dispatch = live ? createLocalDispatch(live[0], dispatchConcurrency, { ...dispatchAdapters, record: audit.record,
        split: localCodex.questions(dispatchAdapters?.split), execute: localCodex.readOnly(dispatchAdapters?.execute),
        ...(ticketDrafts ? { intakeReviewer: ticketSourceReviewer ?? createCodexTicketSourceReviewer(live[0],
          qualityModel ?? issueDelivery?.planningModel, runtimeTimeout("SOULFLOW_QUALITY_REVIEW_TIMEOUT_MS"), readOnly) } : {}),
        ...(reviewQuality ? { qualityReviewer: reviewQuality } : {}),
        ...(monitor ? { monitor } : {}),
        ...(codexAccounts ? { codexAccounts } : {}),
        ...(recovery ? { store: audit.checkpoint<Run>("dispatch"), artifactRoot: `${database}.artifacts` } : {}),
      }) : undefined;
      const acceptance = memberFor && createAcceptance(audit.record, recovery ? audit.checkpoint<StoredAcceptance>("acceptance") : undefined);
      if (issueTracker && (!recovery || !monitor)) throw Error("GitHub 认领需要持久化的 Codex 工作台。");
      if (issueDelivery && !issueDelivery.conversation) throw Error("GitHub 代码交付需要使用对话规划与派发前质量校验。");
      const publishIssues = live && issueTracker?.creation
        ? createPlannedIssuePublication(audit.checkpoint<IssuePublication>(`github-publications:${issueTracker.repo.toLowerCase()}`)) : undefined;
      let reviewScope: ((claim: Claim) => DeliveryReviewScope | undefined) | undefined;
      let reviewSourceHandoff: NonNullable<IssueDeliveryOptions["reviewSourceHandoff"]> | undefined;
      const trustedVerification = issueDelivery?.verificationBundle !== undefined && live && issueTracker
        ? { repo: issueTracker.repo, bundle: loadTrustedVerifications(issueDelivery.verificationBundle, live[0]) } : undefined;
      const mergeOptions: AutoMergeDispatchOptions | undefined = autoMerge && live && mergeAudit ? {
        policy: autoMerge.policy,
        connection: autoMerge.connection ?? createGitHubIssues(live[0], autoMerge.policy.repo, autoMerge.policy.account,
          { rulesAccount: autoMerge.policy.rulesAccount }),
        store: mergeAudit.checkpoint(`github-auto-merge:${autoMerge.policy.repo.toLowerCase()}`),
      } : undefined;
      const verify = monitor && (verifyIssue ?? createIssueVerifier(monitor, { startAttempt: readOnly,
        ...(codexAccounts ? { codexAccounts } : {}) }));
      const prepare = monitor && issueDelivery && createIssueDeveloper(monitor, {
        ...issueDelivery, root: `${database}.artifacts/github`, startTask: readOnly,
        ...(personal && codex && githubExecutionMode === "local" && localNativeRepoId ? { native: {
          repoId: localNativeRepoId,
          start: (title, input, run, waiting) => codex.startWorkspace(localCodex, "personal", title, input, run, waiting),
        } } : {}),
        ...(knowledgeDatabase && personal && live && issueTracker ? { experience, precedents: {
          workspace: live[0], checkoutRepo: issueTracker.remoteRepo ?? issueTracker.repo,
          read: (issue, proof) => github?.developmentPrecedents(issue, proof) ?? [],
        } } : {}),
        ...(createFilesAllowed ? { createFilesAllowed } : {}),
        ...(codexAccounts ? { codexAccounts } : {}), ...(deliveryWorkers ? { workers: deliveryWorkers } : {}),
      });
      const deviceEvidence: Pick<IssueDeliveryOptions, "testedPatch" | "hasAnyWorkerAttempt"> = remoteLink?.code
        ? { testedPatch: remoteLink.code.testedPatch, hasAnyWorkerAttempt: remoteLink.code.hasAnyAttempt }
        : offlineWorkerHistory ? { testedPatch: () => undefined, hasAnyWorkerAttempt: (repo, issue) => offlineWorkerHistory.some(attempt =>
          attempt.repo.toLowerCase() === repo.toLowerCase() && attempt.issue === issue) } : {};
      const recheck = issueDelivery?.recheck;
      if (recheck !== undefined && (typeof recheck !== "string" || repository || !live || !database || !issueTracker || issueDelivery?.review)) {
        throw Error("补验需要持久化单仓工作台及 GitHub 交付复核。");
      }
      const review: ReviewIssueDelivery | undefined = live && issueDelivery && issueTracker
        ? issueDelivery.review ?? createGitHubDeliveryReviewer(live[0], claim => reviewScope?.(claim),
          createCodexDeliveryReviewer(live[0], issueDelivery.timeoutMs, qualityModel ?? issueDelivery.planningModel, readOnly),
          trustedVerification, deviceEvidence, typeof recheck === "string" ? {
            raw: recheck, repo: issueTracker.repo, image: issueDelivery.image, timeoutMs: issueDelivery.timeoutMs,
            store: audit.checkpoint(`github-pr-rechecks:${issueTracker.repo.toLowerCase()}`),
          } : undefined)
        : undefined;
      const scopedReview = repository && review
        ? Object.assign(repository.limit(review), review.version ? { version: review.version } : {}) : review;
      const github: ReturnType<typeof createIssueDispatch> | undefined = issueTracker && monitor && verify ? createIssueDispatch(issueTracker,
        audit.checkpoint<Claim>(`github-issues:${issueTracker.repo.toLowerCase()}`),
        repository ? repository.limit(verify) : verify,
        audit.record, dispatchConcurrency, memberTrackers, issueDelivery && prepare && {
          specs: issueDelivery.specs, pollMs: issueDelivery.pollMs, conversation: true, requireQuality: true,
          executionMode: deliveryWorkers ? "device" : "local",
          ...createDeliveryRecoveryHistory(audit.readBusinessDetails),
          ...(issueDelivery.repositoryJest ? { repositoryJest: issueDelivery.repositoryJest } : {}),
          ...(issueDelivery.recoverDeviceWait ? { recoverDeviceWait: issueDelivery.recoverDeviceWait } : {}),
          ...(issueDelivery.recoverFailedIssue ? { recoverFailedIssue: issueDelivery.recoverFailedIssue } : {}),
          ...(issueDelivery.localCandidates ? { localCandidates: issueDelivery.localCandidates } : {}),
          ...(issueDelivery.recoverDeviceTestAttempts ? { recoverDeviceTestAttempts: issueDelivery.recoverDeviceTestAttempts } : {}),
          ...(issueDelivery.recoverCheckedHeads ? { recoverCheckedHeads: issueDelivery.recoverCheckedHeads } : {}),
          ...(issueDelivery.reviewFix ? { reviewFix: issueDelivery.reviewFix } : {}),
          ...(issueDelivery.reviewFixes ? { reviewFixes: issueDelivery.reviewFixes } : {}),
          ...(issueDelivery.reviewIntegrationRetry ? { reviewIntegrationRetry: issueDelivery.reviewIntegrationRetry } : {}),
          ...(issueDelivery.sourceRefresh ? { sourceRefresh: issueDelivery.sourceRefresh } : {}),
          ...deviceEvidence,
          ...(deliveryWorkers ? { automaticWorkerRepair: {
            authorized(claim): boolean {
              return issuePlanning?.automaticRepairAuthorized(claim,
                flows.list().find(flow => flow.id === claim.approval?.flowId)) === true;
            },
            confirmationBinding(claim): string | undefined {
              return issuePlanning?.repairConfirmationBinding(claim,
                flows.list().find(flow => flow.id === claim.approval?.flowId));
            },
            attemptsForIssue: deliveryWorkers.attemptsForIssue,
          } } : {}),
          ...(remoteLink?.code ? { hasWorkerAttempt: remoteLink.code.hasAttempt } : {}),
          ...(publishIssues ? { publishRepair: publishIssues } : {}),
          isStageBackfillIssue: (key, number) => readStageBackfillIssue(issueTracker.repo, key, number)
            || (!!issueTracker.remoteRepo && readStageBackfillIssue(issueTracker.remoteRepo, key, number)),
          ...(remoteLink?.code ? { failedWorkerAttempt: remoteLink.code.failedAttempt,
            confirmedWorkerInterruption: remoteLink.code.confirmedInterruption } : {}),
          inspectRepairCandidate: createRepairCandidateInspector({ ...issueDelivery, root: `${database}.artifacts/github` }),
          async reviewSourceHandoff(claim, proof, sources, signal) {
            if (!reviewSourceHandoff) throw Error("无法复核上游源码交接。");
            return reviewSourceHandoff(claim, proof, sources, signal);
          },
          ...(scopedReview ? { review: scopedReview,
            reviewScopeCurrent: issueDelivery.reviewScopeCurrent ?? (claim => !!reviewScope?.(claim)) } : {}),
          prepare: repository ? repository.limit(prepare) : prepare,
        }, candidateDiscovery || !!stageBackfill, deliveryWorkers?.hasAvailableDevice, issueUsage, mergeOptions) : undefined;
      const issuePlanning = live && github && issueTracker && issueDelivery?.conversation && reviewQuality
        ? createConversationDelivery(github, audit.checkpoint<IssueProposal>(`github-proposals:${issueTracker.repo.toLowerCase()}`),
          createGitHubSelector(live[0], { timeoutMs: issueDelivery.timeoutMs, newIssues: !!(dispatch && issueTracker.creation),
            ...(issueDelivery.planningModel ? { model: issueDelivery.planningModel } : {}) }, createPlanningFileCatalog(live[0]), async (input, signal, timeoutMs) => {
            const attempt = readOnly({ ...input, issueUsage: { stage: "selection", flowId: input.admissionGroup },
              localLoginOnly: true, onEvent() {} });
            return finishCodexTask(attempt, signal, timeoutMs, outcome => {
              if (outcome !== "completed") throw Error("Issue 选单未完成。");
              signal.throwIfAborted();
              return attempt.output();
            });
          }), qualityReviewer ?? createCodexQualityReviewer(live[0], qualityModel ?? issueDelivery.planningModel, undefined, readOnly, "github"),
          (revision, paths, signal) => qualitySources(live[0], revision, paths, signal),
          dispatch && publishIssues ? {
            draft: (flow, id, correction) => dispatch.planGitHub(flow, id, correction, createFilesAllowed, {
              reviewFiles: qualitySourceMaxFiles(), ...(deliveryWorkers ? { deviceFiles: readCodeWorkerConfig().maxFiles } : {}),
            }),
            ...(createFilesAllowed ? { createFilesAllowed } : {}),
            verifyCreatePath: (revision, path, signal) => assertGitPathMissing(live[0], revision, path, signal),
            publish: publishIssues,
            connection: actor => github.permits(actor) ? memberTrackers?.get(actor) ?? issueTracker : undefined,
            ...(!qualityReviewer || ticketSourceReviewer ? { sourceReview: { concurrency: dispatchConcurrency,
              reviewer: ticketSourceReviewer ?? createCodexTicketSourceReviewer(live[0], qualityModel ?? issueDelivery.planningModel,
                issueDelivery.timeoutMs, readOnly, "github") } } : {}),
          } : undefined, issueTracker, readGoalAcceptance) : undefined;
      draftUsageKeys = issuePlanning?.draftUsageKeys;
      const projectContext = loadProject && live ? async (flow: Flow) => {
        const suggestions = issuePlanning && github && issueTracker
          ? loadPlanningCandidates(flow, issueTracker, github.suggest) : Promise.resolve(undefined);
        const [context, issues] = await Promise.all([loadProject(), suggestions]);
        if (issuePlanning && issueTracker) {
          const requested = !flow.discoveredIssue && requestedIssueNumber(flow.prompt,
            planningRepositories(issueTracker.repo, issueTracker.remoteRepo));
          const connected = context.evidence.github.repo?.toLowerCase() === issueTracker.repo.toLowerCase();
          context.evidence.issueCandidates = snapshotIssueCandidates(requested && !connected ? [] : issues ?? []);
          if (context.evidence.github.repo?.toLowerCase() === issueTracker.repo.toLowerCase()) {
            const related = await readRelatedIssues(issueTracker, issues ?? [], context.planText);
            context.evidence.relatedIssues = related.issues;
            if (related.pullRequests.length) context.evidence.relatedPullRequests = related.pullRequests;
            if (related.omissions) context.evidence.relatedIssueOmissions = related.omissions;
          }
        }
        const revision = context.evidence.repository?.revision;
        if (revision) {
          const target = flow.discoveredIssue?.number ?? (issueTracker && requestedIssueNumber(flow.prompt,
            planningRepositories(issueTracker.repo, issueTracker.remoteRepo)));
          const bound = context.evidence.issueCandidates?.find(issue => issue.number === target);
          const sources = await freezePlanningSources(live[0], revision,
            [flow.replan?.findings ?? "", context.planText ?? "",
              ...(context.evidence.issueCandidates ?? []).map(issue => issue.body ?? ""),
              ...(context.evidence.relatedIssues ?? []).flatMap(issue => issue.status === "read" ? [issue.source.body ?? ""] : []),
              ...(context.evidence.relatedPullRequests ?? []).map(pr => pr.source.body ?? "")], undefined,
            { question: flow.prompt, priority: [...(flow.replan?.sourcePaths ?? []), bound?.body ?? ""] });
          if (sources) context.evidence.planningSources = sources;
        }
        return context;
      } : undefined;
      const flows = createConversationFlows(inbox.runPhase, codex ? limits.codex : limits.demo, audit.record, projectContext,
        recovery ? audit.checkpoint<StoredFlow>("flows") : undefined, issuePlanning?.begin,
        codex ? flowId => codex.snapshot().requests.flatMap(card => card.flowId === flowId && card.status === "closed"
          ? card.questions.flatMap(question => {
            const answer = card.answers?.[question.id];
            return answer === undefined ? [] : [{ cardId: card.id, questionId: question.id, question: scrubAuditText(question.prompt), answer,
              ...(card.clarificationOrigin ? { origin: card.clarificationOrigin } : {}) }];
          }) : []) : undefined,
        live?.[2] ?? (live?.[1] ? undefined : codex?.researchEvaluator));
      reviewScope = claim => {
        const scope = issuePlanning?.reviewScope(claim, flows.list().find(flow => flow.id === claim.approval?.flowId));
        return scope && { ...scope, files: [...scope.files, ...(claim.reviewTestFiles ?? [])] };
      };
      if (issuePlanning) reviewSourceHandoff = (claim, proof, sources, signal) =>
        issuePlanning.reviewHandoff(claim, flows.list().find(flow => flow.id === claim.approval?.flowId), proof, sources, signal);
      const issueAmendments = github && issuePlanning && issueTracker ? createPrePrAmendments(
        audit.checkpoint<PrePrAmendmentEvent>(`github-pre-pr-amendments:${issueTracker.repo.toLowerCase()}`), {
          candidate: github.amendmentCandidate, claim: github.amendmentClaim,
          scope: claim => issuePlanning.reviewScope(claim, flows.list().find(flow => flow.id === claim.approval?.flowId)),
          authorize: github.authorizeAmendment,
        }) : undefined;
      queueFlows = flows;
      const planCandidates = autoPlanIssues && issueTracker && issuePlanning && github
        ? planDiscoveredIssues({ repo: issueTracker.repo, candidates: github.planningCandidates }, discoveryActor, autoPlanIssues, flows)
        : undefined;
      const backfill = stageBackfill && stageTracker && loadProject && github && backfillAudit ? createStageBackfill({
        config: stageBackfill, tracker: stageTracker, actor: discoveryActor, readProject: loadProject,
        store: backfillAudit.checkpoint(stageBackfillArea(stageTracker.repo)),
        queuedWorkCount: claims => [...claims.keys()].filter(number => {
          const claim = github.amendmentClaim(number);
          return claim?.state === "OPEN" && ["claiming", "waiting", "waitingDevice", "checkingSources"].includes(claim.phase);
        }).length,
        report(result) {
          audit.record({ kind: "github.issue", subject: `${stageTracker.repo}:${stageBackfill.approval.stage}`,
            details: { action: "stage-backfill", ...result } });
          console.info("GitHub 阶段补单", stageTracker.repo, stageBackfill.approval.stage, result);
        },
      }) : undefined;
      if (github && (planCandidates || backfill)) {
        github.enableCandidatePlanning(async (claims, signal) => {
          await planCandidates?.(claims, signal);
          await backfill?.(claims, signal);
        });
      }
      flows.reopenReady();
      if (codex && recovery) flows.openQueue(codex.canBegin);
      return { codex, inbox, flows, dispatch, acceptance, github, issuePlanning, issueAmendments };
    },
  );
  return initialize(() => {
    const planRevision = createPlanRevision({ flows, dispatch, acceptance, issuePlanning,
      replanEnabled: !!(loadProject && codex), record: audit.record });
    const readPage = createWorkbenchSnapshot({ flows, dispatch, inbox, acceptance, github, issuePlanning, issueAmendments,
      preparation: issueUsage && issuePlanning && issueTracker && github ? {
        repo: issueTracker.repo, permits: actor => github.permits(actor), read: issueUsage.preparation,
      } : undefined,
      replanFeedback: planRevision.replanFeedback, inputLimits, acceptanceNoteMaxLength: maxAcceptanceNote });
    const snapshot: typeof readPage = member => {
      const page = readPage(member);
      return { ...page, flows: page.flows.map(flow => ({ ...flow,
        outputs: flow.outputs.map(output => ({ ...output, artifacts: output.artifacts.map(archiveResearchNotice) })),
        ...(flow.planHistory ? { planHistory: flow.planHistory.map(archiveResearchNotice) } : {}),
      })) };
    };
    const dispatchStatus = createDispatchStatus({ flows, dispatch, monitor, localCodex, remoteLink });
    // 只使用服务端的单仓绑定。未配置或启用成员、多仓时不创建知识连接。
    knowledge = knowledgeDatabase && personal && repo
      ? openKnowledge(knowledgeDatabase, repo, () => github?.experienceDrafts() ?? [],
        reference => publicPlanningFile(live[0], repo, reference), () => delegatedReview(live[0], repo)) : undefined;
    const server: Server = createServer(createWorkbenchRequestHandler({
      ...(live && !memberFor && !repository ? { content: contentEndpoint(createArticleWriter(localCodex.readOnly())) } : {}),
      ...(knowledge ? { knowledge } : {}),
      address, getAddress: repository?.getAddress ?? (() => server.address()), memberFor, workspace: live?.[0], audit, codexLimit: limits.codex,
      inputLimits, demo, codex, inbox, flows, dispatch, acceptance, github, projectCandidates,
      issuePlanning, issueAmendments, remoteLink, snapshot, dispatchStatus, replanFeedback: planRevision.replanFeedback, planRevision, ticketDrafts,
    }, issueTracker?.repo, !!repository, assets));
    if (remoteLink) server.once("listening", remoteLink.ingress.start);
    server.on("close", () => {
      flows.closeQueue();
      remoteLink?.code?.close();
      remoteLink?.ingress.close();
      const attempts = inbox.close();
      localCodex.close();
      // 结束尝试时仍会产生最终状态，先让编排写完这些事件再关闭存储。
      void Promise.allSettled([attempts, flows.settled(), dispatch?.close(), issuePlanning?.close(), github?.close()])
        .then(() => Promise.allSettled([knowledge?.close()])).then(() => {
          try {
            issueUsage?.close();
          } finally {
            closeStore();
          }
          server.emit("workbenchClosed");
        });
    });
    return server;
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { runWorkbenchCli } = await import("./cli.mts");
  await runWorkbenchCli(createWorkbenchServer, address);
}
