import { createGitHubSelector } from "../planning/github-selection.mts";
import { createConversationDelivery, type IssueProposal } from "./conversation-delivery.mts";
import { createPlannedIssuePublication, type IssuePublication } from "./planned-issue-publication.mts";
import { X509Certificate } from "node:crypto";
import { createIssueDeveloper } from "../execution/issue-delivery.mts";
import { createDeliveryRecoveryHistory } from "../delivery/recovery-history.mts";
import { createRepairCandidateInspector } from "../execution/repair-candidate-inspection.mts";
import { createCodexDeliveryReviewer } from "../execution/codex-delivery-review.mts";
import { createCodexQualityReviewer, createCodexTicketSourceReviewer } from "../execution/codex-quality-review.mts";
import { qualitySources } from "../connections/git-sources.mts";
import type { DeliveryReviewScope } from "../planning/delivery-review.mts";
import type { QualityReviewer, TicketSourceReviewer } from "../planning/dispatch-quality.mts";
import type { IssueTracker } from "../connections/issue-tracker.mts";
import { createIssueVerifier, type VerifyIssue } from "../execution/issue-verification.mts";
import { createIssueDispatch, type Claim, type IssueDeliveryOptions } from "./issue-dispatch.mts";
import { createGitHubDeliveryReviewer } from "./github-delivery-review.mts";
import { loadTrustedVerifications, type TrustedVerificationConfigs } from "./trusted-verification.mts";
import { createPrePrAmendments, type PrePrAmendmentEvent } from "./pre-pr-amendment.mts";
import { createServer, type Server } from "node:http";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultAuditThresholds, openActivityStore } from "../audit/activity-store.mts";
import { scrubAuditText } from "../audit/redaction.mts";
import { codeReviewOptions, createLocalDispatch, type Run } from "../execution/local-dispatch.mts";
import { createDispatchMonitor, dispatchOverview } from "../execution/dispatch-monitor.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../execution/remote-handoff.mts";
import { createCodeWorkerPool, type WorkerAttempt } from "../execution/code-worker-pool.mts";
import { readCodeWorkerConfig, runtimeInteger } from "../config/runtime.mts";
import { dispatchConcurrency as readDispatchConcurrency,
  githubExecutionMode as readGitHubExecutionMode, inputLimits as readInputLimits, workbenchLimits } from "../config/workbench.mts";
import { createLocalCodexRuntime } from "./local-codex-runtime.mts";
import { codexDeadline } from "../execution/codex-admission.mts";
import { startCodexQuestionAttempt } from "../execution/codex-command-attempt.mts";
import { createRemoteWorkerIngress, type RemoteLanConfig } from "./remote-worker-ingress.mts";
import type { CodexAccountDispatch } from "../execution/codex-account-dispatch.mts";
import { createConversationFlows, currentDevelopmentPlan, maxArtifactTextLength, phases, type Flow, type StoredFlow } from "../planning/conversation-flow.mts";
import { createProjectContextReader, readRelatedIssues, snapshotIssueCandidates, type ProjectSettings } from "../planning/project-context.mts";
import { createCodexInbox } from "./codex-inbox.mts";
import { freezePlanningSources } from "../execution/frozen-planning-sources.mts";
import { createDecisionDemo, type DecisionCard } from "./demo-state.mts";
import { createAcceptance, maxAcceptanceNote, type StoredAcceptance } from "./acceptance.mts";
import { createMembers, type Member, type MemberKeys } from "./members.mts";
import { bindWorkbench, lockWorkbench } from "./recovery.mts";
import { createWorkbenchRequestHandler } from "./workbench-http.mts";
import { createPlanRevision } from "./plan-revision.mts";
import { type CandidatePlanningScope, planDiscoveredIssues } from "./discovered-issue-planning.mts";

const address = "127.0.0.1";
const recentMonitorRuns = 4;
const defaultLimits = workbenchLimits({});
const defaultInputLimits = readInputLimits({});

type LiveOptions = [workspace: string, startAttempt?: Parameters<typeof createCodexInbox>[1]["startAttempt"]];
type WorkbenchOptions = {
  limits?: typeof defaultLimits;
  inputLimits?: typeof defaultInputLimits;
  auditThresholds?: typeof defaultAuditThresholds;
  dispatchConcurrency?: number;
  githubExecutionMode?: ReturnType<typeof readGitHubExecutionMode>;
  dispatchAdapters?: Omit<NonNullable<Parameters<typeof createLocalDispatch>[2]>, "record" | "store" | "artifactRoot">;
  project?: ProjectSettings;
  members?: MemberKeys;
  issueTracker?: IssueTracker;
  verifyIssue?: VerifyIssue;
  issueDelivery?: Omit<IssueDeliveryOptions, "prepare"> & { image: string; model?: string; planningModel?: string; timeoutMs: number;
    verificationBundle?: TrustedVerificationConfigs };
  memberTrackers?: ReadonlyMap<string, IssueTracker>;
  candidateDiscovery?: boolean;
  autoPlanIssues?: CandidatePlanningScope;
  hostName?: string;
  codexAccounts?: CodexAccountDispatch;
  remoteLan?: RemoteLanConfig;
  codeDevices?: ReadonlySet<string>;
  createWorkers?: typeof createCodeWorkerPool;
  qualityReviewer?: QualityReviewer;
  ticketSourceReviewer?: TicketSourceReviewer;
  qualityModel?: string;
};

export function createWorkbenchServer(receiptDelay?: number, live?: LiveOptions, auditPath?: string, {
  limits = defaultLimits, inputLimits = defaultInputLimits, auditThresholds = defaultAuditThresholds,
  dispatchConcurrency = readDispatchConcurrency({}), githubExecutionMode = readGitHubExecutionMode({}),
  dispatchAdapters, project, members, issueTracker, verifyIssue, issueDelivery, candidateDiscovery, autoPlanIssues,
  memberTrackers, hostName = hostname(), codexAccounts, remoteLan, codeDevices, qualityReviewer, ticketSourceReviewer, qualityModel,
  createWorkers = createCodeWorkerPool,
}: WorkbenchOptions = {}) {
  if (codeDevices?.size && (!remoteLan || !issueDelivery || !issueTracker)) {
    throw Error("代码设备需要开启设备接入和 GitHub 对话工单交付。");
  }
  const memberFor = members && createMembers(members);
  if (memberFor && !live) throw Error("两位成员模式需要 Codex 工作台。");
  const loadProject = live && project ? createProjectContextReader(live[0], project) : undefined;
  const discoveryActor = memberFor ? "implementer" : "personal";
  if (autoPlanIssues && (!candidateDiscovery || !issueDelivery?.conversation || !issueTracker
    || !project?.planPath || project.githubRepo?.toLowerCase() !== issueTracker.repo.toLowerCase()
    || !memberTrackers?.has(discoveryActor) || !auditPath || auditPath === ":memory:")) {
    throw Error("自动规划需要持久化、匹配仓库的项目计划和已绑定 GitHub 的默认实施成员，并开启后台发现。");
  }
  const database = auditPath && auditPath !== ":memory:" ? resolve(auditPath) : undefined;
  const release = database ? lockWorkbench(database) : undefined;
  const audit = (() => {
    try {
      return openActivityStore(database, Date.now, auditThresholds);
    } catch (error) {
      release?.();
      throw error;
    }
  })();
  const closeStore = () => {
    try { audit.close(); } finally { release?.(); }
  };
  const { answerMaxLength } = inputLimits;
  const demo = createDecisionDemo(receiptDelay, audit.record, answerMaxLength);
  const localCodex = createLocalCodexRuntime(dispatchConcurrency);
  const recovery = !!(live && database);
  const monitor = (() => {
    if (!live) return;
    try {
      return createDispatchMonitor(hostName, Date.now, recovery ? audit.checkpoint("dispatch-monitor") : undefined);
    } catch (error) {
      closeStore();
      throw error;
    }
  })();
  const remoteLink = (() => {
    if (!remoteLan) return undefined;
    try {
      if (!recovery) throw Error("局域网设备接入需要持久化的 Codex 工作台。");
      const handoff = createRemoteHandoff(audit.checkpoint<RemoteDevice>("remote-devices"),
        audit.checkpoint<RemoteJob>("remote-jobs"), remoteLan.offlineMs, Date.now, audit.record);
      const code = issueDelivery && issueTracker ? createWorkers(audit.checkpoint<WorkerAttempt>("remote-code"),
        codeDevices ?? new Set<string>(), readCodeWorkerConfig(), Date.now, audit.record,
        (id, repo, issue, flowId): boolean => {
          const claim = issueTracker.repo.toLowerCase() === repo.toLowerCase() ? github?.amendmentClaim(issue) : undefined;
          return !!claim && claim.approval?.flowId === flowId && claim.state === "OPEN"
            && claim.assignees.length === 1 && claim.assignees[0]?.toLowerCase() === claim.account.toLowerCase()
            && handoff.ownsDevice(id, claim.claimedBy);
        }) : undefined;
      const timing = {
        pollMs: runtimeInteger("SOULFLOW_WORKER_POLL_MS", 250, 60_000),
        requestTimeoutMs: runtimeInteger("SOULFLOW_WORKER_REQUEST_TIMEOUT_MS", 1, 60_000),
      };
      return { handoff, code, timing, ingress: createRemoteWorkerIngress(handoff, remoteLan, code), cert: new X509Certificate(remoteLan.cert).toString() };
    } catch (error) {
      closeStore();
      throw error;
    }
  })();
  let queueFlows: ReturnType<typeof createConversationFlows> | undefined;
  const { codex, inbox, flows, dispatch, acceptance, github, issuePlanning, issueAmendments } = (() => {
    try {
      const readOnly = localCodex.readOnly();
      const deliveryWorkers = githubExecutionMode === "auto" && codeDevices?.size ? remoteLink?.code : undefined;
      if (database) bindWorkbench(audit, live ? resolve(live[0]) : "", !!memberFor);
      const startQuestion = live?.[1] ?? startCodexQuestionAttempt;
      const codex = live ? createCodexInbox(live[0], {
        limit: limits.codex, answerMaxLength,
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
          // 共享执行位分配后才领取，Codex 确认实际启动后再记录开工。
          let confirmed = false;
          const attempt = startQuestion(flowId && queued && attemptId ? { ...options, onThread: thread => {
            if (confirmed) return;
            if (!queued.confirmAdmissionStart(flowId, attemptId)) throw Error("无法持久化规划启动回执。");
            confirmed = true;
            options.onThread?.(thread);
          } } : options);
          const wake = () => { setImmediate(() => queueFlows?.wakeQueued()); };
          void attempt.finished.then(wake, wake);
          return attempt;
        }),
        onParkingChange: (flowId, parked) => queueFlows?.setParked(flowId, parked),
        ...(monitor ? { monitor } : {}),
        ...(recovery ? { store: audit.checkpoint<DecisionCard>("decisions") } : {}),
      }) : undefined;
      const inbox = codex ?? demo;
      const reviewQuality = live ? qualityReviewer ?? createCodexQualityReviewer(live[0],
        qualityModel ?? issueDelivery?.planningModel, undefined, readOnly) : undefined;
      const dispatch = live ? createLocalDispatch(live[0], dispatchConcurrency, { ...dispatchAdapters, record: audit.record,
        split: localCodex.questions(dispatchAdapters?.split), execute: localCodex.readOnly(dispatchAdapters?.execute),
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
      const offlineWorkerHistory = issueDelivery?.localCandidates && !remoteLink?.code
        ? audit.checkpoint<WorkerAttempt>("remote-code").load() : undefined;
      const github = issueTracker && monitor ? createIssueDispatch(issueTracker,
        audit.checkpoint<Claim>(`github-issues:${issueTracker.repo.toLowerCase()}`),
        verifyIssue ?? createIssueVerifier(monitor, { startAttempt: readOnly, ...(codexAccounts ? { codexAccounts } : {}) }),
        audit.record, dispatchConcurrency, memberTrackers, issueDelivery && {
          specs: issueDelivery.specs, pollMs: issueDelivery.pollMs, conversation: true, requireQuality: true,
          executionMode: deliveryWorkers ? "device" : "local",
          ...createDeliveryRecoveryHistory(audit.readBusinessDetails),
          ...(issueDelivery.recoverDeviceWait ? { recoverDeviceWait: issueDelivery.recoverDeviceWait } : {}),
          ...(issueDelivery.recoverFailedIssue ? { recoverFailedIssue: issueDelivery.recoverFailedIssue } : {}),
          ...(issueDelivery.localCandidates ? { localCandidates: issueDelivery.localCandidates } : {}),
          ...(issueDelivery.recoverDeviceTestAttempts ? { recoverDeviceTestAttempts: issueDelivery.recoverDeviceTestAttempts } : {}),
          ...(issueDelivery.recoverCheckedHeads ? { recoverCheckedHeads: issueDelivery.recoverCheckedHeads } : {}),
          ...(issueDelivery.reviewFix ? { reviewFix: issueDelivery.reviewFix } : {}),
          ...(issueDelivery.reviewFixes ? { reviewFixes: issueDelivery.reviewFixes } : {}),
          ...(issueDelivery.reviewIntegrationRetry ? { reviewIntegrationRetry: issueDelivery.reviewIntegrationRetry } : {}),
          ...(issueDelivery.sourceRefresh ? { sourceRefresh: issueDelivery.sourceRefresh } : {}),
          ...(remoteLink?.code ? { hasWorkerAttempt: remoteLink.code.hasAttempt, hasAnyWorkerAttempt: remoteLink.code.hasAnyAttempt }
            : offlineWorkerHistory ? { hasAnyWorkerAttempt: (repo, issue) => offlineWorkerHistory.some(attempt =>
              attempt.repo.toLowerCase() === repo.toLowerCase() && attempt.issue === issue) } : {}),
          ...(publishIssues ? { publishRepair: publishIssues } : {}),
          ...(remoteLink?.code ? { failedWorkerAttempt: remoteLink.code.failedAttempt } : {}),
          inspectRepairCandidate: createRepairCandidateInspector({ ...issueDelivery, root: `${database}.artifacts/github` }),
          async reviewSourceHandoff(claim, proof, sources, signal) {
            if (!reviewSourceHandoff) throw Error("无法复核上游源码交接。");
            return reviewSourceHandoff(claim, proof, sources, signal);
          },
          ...(live ? { review: issueDelivery.review ?? createGitHubDeliveryReviewer(live[0], claim => reviewScope?.(claim),
            createCodexDeliveryReviewer(live[0], issueDelivery.timeoutMs, qualityModel ?? issueDelivery.planningModel, readOnly), trustedVerification),
            reviewScopeCurrent: issueDelivery.reviewScopeCurrent ?? (claim => !!reviewScope?.(claim)) } : {}),
          prepare: createIssueDeveloper(monitor, { ...issueDelivery, root: `${database}.artifacts/github`, startTask: readOnly,
            ...(codexAccounts ? { codexAccounts } : {}),
            ...(deliveryWorkers ? { workers: deliveryWorkers } : {}) }),
        }, candidateDiscovery, deliveryWorkers?.hasAvailableDevice) : undefined;
      const issuePlanning = live && github && issueTracker && issueDelivery?.conversation && reviewQuality
        ? createConversationDelivery(github, audit.checkpoint<IssueProposal>(`github-proposals:${issueTracker.repo.toLowerCase()}`),
          createGitHubSelector(live[0], { timeoutMs: issueDelivery.timeoutMs, newIssues: !!(dispatch && issueTracker.creation),
            ...(issueDelivery.planningModel ? { model: issueDelivery.planningModel } : {}) }, async (input, signal, timeoutMs) => {
            const attempt = readOnly({ ...input, localLoginOnly: true, onEvent() {} });
            const stop = () => attempt.close();
            const cancelDeadline = codexDeadline(attempt, timeoutMs);
            signal.addEventListener("abort", stop, { once: true });
            if (signal.aborted) stop();
            try {
              if (await attempt.finished !== "completed") throw Error("Issue 选单未完成。");
              signal.throwIfAborted();
              return attempt.output();
            } finally {
              cancelDeadline();
              signal.removeEventListener("abort", stop);
            }
          }), reviewQuality,
          (revision, paths, signal) => qualitySources(live[0], revision, paths, signal),
          dispatch && publishIssues ? {
            draft: dispatch.planGitHub,
            publish: publishIssues,
            connection: actor => github.permits(actor) ? memberTrackers?.get(actor) ?? issueTracker : undefined,
            ...(!qualityReviewer || ticketSourceReviewer ? { sourceReview: { concurrency: dispatchConcurrency,
              reviewer: ticketSourceReviewer ?? createCodexTicketSourceReviewer(live[0], qualityModel ?? issueDelivery.planningModel,
                issueDelivery.timeoutMs, readOnly) } } : {}),
          } : undefined) : undefined;
      const projectContext = loadProject && live ? async (flow: Flow) => {
        const suggestions = issuePlanning && github ? github.suggest(flow.discoveredIssue?.number) : Promise.resolve(undefined);
        const [context, issues] = await Promise.all([
          loadProject(), flow.discoveredIssue ? suggestions : suggestions.catch(() => undefined),
        ]);
        if (issuePlanning && issueTracker) {
          context.evidence.issueCandidates = snapshotIssueCandidates(issues ?? []);
          if (context.evidence.github.repo?.toLowerCase() === issueTracker.repo.toLowerCase()) {
            const related = await readRelatedIssues(issueTracker, issues ?? [], context.planText);
            context.evidence.relatedIssues = related.issues;
            if (related.pullRequests.length) context.evidence.relatedPullRequests = related.pullRequests;
            if (related.omissions) context.evidence.relatedIssueOmissions = related.omissions;
          }
        }
        const revision = context.evidence.repository?.revision;
        if (revision) {
          const sources = await freezePlanningSources(live[0], revision,
            [flow.prompt, ...(flow.replan?.sourcePaths ?? []), flow.replan?.findings ?? "", context.planText ?? "",
              ...(context.evidence.issueCandidates ?? []).map(issue => issue.body ?? ""),
              ...(context.evidence.relatedIssues ?? []).flatMap(issue => issue.status === "read" ? [issue.source.body ?? ""] : []),
              ...(context.evidence.relatedPullRequests ?? []).map(pr => pr.source.body ?? "")]);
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
          }) : []) : undefined);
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
      if (autoPlanIssues && issueTracker && issuePlanning && github) {
        github.enableCandidatePlanning(planDiscoveredIssues(issueTracker, discoveryActor, autoPlanIssues, flows));
      }
      flows.reopenReady();
      if (codex && recovery) flows.openQueue(codex.canBegin);
      return { codex, inbox, flows, dispatch, acceptance, github, issuePlanning, issueAmendments };
    } catch (error) {
      closeStore();
      throw error;
    }
  })();
  function replanFeedback(flow: ReturnType<typeof flows.list>[number], actor: string, member?: Member) {
    if (!loadProject || !codex || flow.status !== "ready" || member?.id === "reviewer"
      || (flow.requestedBy && flow.requestedBy !== actor) || (!flow.requestedBy && member)
      || issuePlanning?.locks(flow.id) || dispatch?.isRunning(flow.id)) return;
    const plan = currentDevelopmentPlan(flow);
    if (!plan) return;
    const runs = dispatch?.list() ?? [];
    const decision = acceptance?.decision(flow, runs);
    if (decision === "submitted" || decision === "accepted") return;
    const remote = issuePlanning?.replanFeedback(flow, actor);
    if (remote) return remote;
    const run = runs.reverse().find(item => item.flowId === flow.id && item.kind === "code"
      && item.plan.id === plan.id && item.plan.version === plan.version);
    if (run?.status === "failed" && run.error && run.quality
      && Object.values(run.quality.checks).some(check => check.status === "block")) {
      return { batchId: run.id, findings: run.error };
    }
  }
  const snapshot = (member?: Member) => {
    const conversations = flows.list();
    const reviewCards = dispatch?.reviews().map(({ run, job, artifact, patchPath, successors }): DecisionCard => ({
      id: artifact.id,
      kind: "code-review",
      flowId: run.flowId,
      title: `${job.id} ${job.title} · ${conversations.find(flow => flow.id === run.flowId)?.title ?? ""}`,
      session: `代码产物验收 · 计划 v${run.plan.version}`,
      prompt: [job.report, `本地补丁 ${patchPath}`, `SHA-256 ${artifact.patchSha256}`].filter(Boolean).join("\n"),
      status: "pending",
      questions: [{
        id: "review", title: "代码产物验收", prompt: `复核这份补丁，通过后可继续 ${successors.map(item => item.id).join("、")}。`,
        allowCustom: false,
        options: [{ label: codeReviewOptions[0], description: "仅允许后续工单使用这一版补丁。" },
          { label: codeReviewOptions[1], description: "阻止依赖这份补丁的工单。" }],
      }],
      timeline: [{ label: "前置补丁已就绪", at: new Date(job.finishedAt ?? 0).toISOString() }],
    })) ?? [];
    const state = inbox.snapshot();
    const actor = member?.login ?? member?.id ?? "personal";
    const issueCards = issuePlanning?.cards(conversations, actor) ?? [];
    const repairCards = github?.repairCards(actor) ?? [];
    const deliveryReviews = github ? conversations.flatMap(flow => {
      const reviews = github.reviewStatus(flow.id, actor, member?.id === "reviewer");
      return reviews.length ? [{ flowId: flow.id, reviews }] : [];
    }) : [];
    return {
      ...state, requests: [...state.requests, ...reviewCards, ...issueCards, ...repairCards, ...(issueAmendments?.cards(actor) ?? [])],
      ...(issuePlanning ? { issuePlans: issuePlanning.statuses(conversations, actor) } : {}),
      ...(deliveryReviews.length ? { deliveryReviews } : {}),
      flows: conversations.map(flow => ({ ...flow, ...(replanFeedback(flow, actor, member) ? { canReplan: true } : {}) })),
      phases: phases.map(phase => phase.title), inputLimits,
      member, githubEnabled: !!github,
      acceptanceNoteMaxLength: maxAcceptanceNote,
      planMaxLength: maxArtifactTextLength, dispatches: dispatch?.list().map(run =>
        acceptance ? { ...run, acceptance: acceptance.history(run.id) } : run) ?? [],
    };
  };
  function dispatchStatus(member?: Member) {
    if (!monitor || !dispatch) return;
    const names = new Map(flows.list().map(flow => [flow.id, scrubAuditText(flow.title)]));
    const reviewing = new Set(dispatch.reviews().map(item => item.artifact.id));
    const runs = dispatch.list().filter(run => run.status !== "ready" && run.status !== "preparing");
    const jobs = runs.filter((run, index) => index >= runs.length - recentMonitorRuns || run.status === "running" || run.status === "waiting")
      .flatMap(run => {
        const byId = new Map(run.jobs.map(job => [job.id, job]));
        return run.jobs.map(job => {
          // 旧批次拦截时可能保留草稿状态。批次已失败，这些草稿只作为历史展示。
          const blockedByBatch = run.status === "failed" && job.status === "queued";
          const status = blockedByBatch ? "blocked" as const : job.status;
          return {
            flowId: run.flowId, batchId: run.id, planVersion: run.plan.version, ticketId: job.id, task: scrubAuditText(job.title),
            title: names.get(run.flowId), dependsOn: job.dependsOn, status, ...(blockedByBatch ? { blockedByBatch } : {}),
            waitingOn: status === "queued" ? job.dependsOn.filter(id => {
              const input = byId.get(id);
              return input?.status !== "ready" || (run.kind === "code" && input.artifact?.review !== "accepted");
            }) : [],
            startedAt: job.startedAt, finishedAt: job.finishedAt, accountRef: job.accountRef, accountAssignment: job.accountAssignment,
            reviewing: job.artifact ? reviewing.has(job.artifact.id) : false, review: job.artifact?.review,
          };
        });
      });
    const remote = remoteLink?.handoff.snapshot();
    const code = remoteLink?.code;
    return { ...monitor.snapshot(), localCodex: localCodex.snapshot(), jobs, overview: dispatchOverview(jobs, remote?.jobs ?? []),
      waiting: jobs.filter(job => job.status === "queued"), ...(remoteLink ? {
      remote: { ...remote, devices: remote?.devices.map(device => ({ ...device, code: code?.permits(device.id) ?? false })),
        endpoint: remoteLink.ingress.endpoint(), canManage: !member || member.id === "implementer" },
      ...(code ? { codeWorkers: code.snapshot() } : {}),
    } : {}) };
  }
  const planRevision = createPlanRevision({ flows, dispatch, acceptance, issuePlanning, record: audit.record });
  const server: Server = createServer(createWorkbenchRequestHandler({
    address, getAddress: () => server.address(), memberFor, workspace: live?.[0], audit, codexLimit: limits.codex,
    inputLimits, demo, codex, inbox, flows, dispatch, acceptance, github,
    issuePlanning, issueAmendments, remoteLink, snapshot, dispatchStatus, replanFeedback, planRevision,
  }));
  if (remoteLink) server.once("listening", remoteLink.ingress.start);
  server.on("close", () => {
    flows.closeQueue();
    remoteLink?.code?.close();
    remoteLink?.ingress.close();
    const attempts = inbox.close();
    localCodex.close();
    // 结束尝试时仍会产生最终状态，先让编排写完这些事件再关闭存储。
    void Promise.allSettled([attempts, flows.settled(), dispatch?.close(), issuePlanning?.close(), github?.close()]).then(() => {
      closeStore();
      server.emit("workbenchClosed");
    });
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { runWorkbenchCli } = await import("./workbench-cli.mts");
  await runWorkbenchCli(createWorkbenchServer, address);
}
