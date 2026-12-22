import { codeReviewOptions } from "../../local-dispatch/state.mts";
import { expectsIssueSelection, projectArtifact } from "../../planning/conversation/phase-output.mts";
import { maxArtifactTextLength, phases } from "../../planning/conversation/phases.mts";
import type { DecisionCard } from "../decisions/demo.mts";
import type { WorkbenchHttpOptions, WorkbenchSnapshot } from "../http/options.mts";
import type { Member } from "../members.mts";
import type { IssueUsage } from "../issue/usage.mts";

type Api = WorkbenchHttpOptions;
type PageSources = {
  flows: Pick<Api["flows"], "list"> & Partial<Pick<Api["flows"], "planningStarted">>;
  dispatch?: Pick<NonNullable<Api["dispatch"]>, "reviews" | "list"> | undefined;
  inbox: Pick<Api["inbox"], "snapshot">;
  acceptance?: Pick<NonNullable<Api["acceptance"]>, "history"> | undefined;
  github?: Pick<NonNullable<Api["github"]>, "repairCards" | "reviewStatus"> | undefined;
  issuePlanning?: Pick<NonNullable<Api["issuePlanning"]>, "cards" | "statuses"> | undefined;
  issueAmendments?: Pick<NonNullable<Api["issueAmendments"]>, "cards"> | undefined;
  preparation?: { repo: string; permits(actor: string): boolean; read: IssueUsage["preparation"] } | undefined;
  replanFeedback: Api["replanFeedback"];
  inputLimits: Api["inputLimits"];
  acceptanceNoteMaxLength: number;
};

export function createWorkbenchSnapshot({ flows, dispatch, inbox, acceptance, github, issuePlanning, issueAmendments,
  preparation, replanFeedback, inputLimits, acceptanceNoteMaxLength }: PageSources) {
  return (member?: Member): WorkbenchSnapshot => {
    const conversations = flows.list();
    const indexedFlows = conversations.map(flow => ({
      flow, seen: new Set<string>(), planningQuestions: { cards: 0, questions: 0, pendingCards: 0 },
    }));
    const byFlow = new Map(indexedFlows.map(entry => [entry.flow.id, entry] as const));
    const actor = member?.login ?? member?.id ?? "personal";
    const reviewCards = dispatch?.reviews().filter(({ run }) => !run.intakeOwner || member?.id === "reviewer")
      .map(({ run, job, artifact, patchPath, successors }): DecisionCard => ({
      id: artifact.id,
      kind: "code-review",
      flowId: run.flowId,
      title: `${job.id} ${job.title} · ${byFlow.get(run.flowId)?.flow.title ?? ""}`,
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
    // 保留工作台共享的对话目录和审查者的历史回查，当前提问及答复仅发给原成员。
    const requests = state.requests.filter(card => {
      if (!card.flowId) return true;
      const owner = byFlow.get(card.flowId)?.flow.requestedBy;
      return !owner || owner === actor || (member?.id === "reviewer" && card.status === "closed");
    });
    // 只统计原收件箱中的规划提问，兼容没有来源标记的旧卡。重放时以流程内首次出现的卡片为准。
    for (const card of requests) {
      if (card.kind !== undefined || card.flowId === undefined) continue;
      const entry = byFlow.get(card.flowId);
      if (!entry || entry.seen.has(card.id)) continue;
      entry.seen.add(card.id);
      entry.planningQuestions.cards += 1;
      entry.planningQuestions.questions += card.questions.length;
      if (card.status === "pending") entry.planningQuestions.pendingCards += 1;
    }
    const issueCards = issuePlanning?.cards(conversations, actor) ?? [];
    const repairCards = github?.repairCards(actor) ?? [];
    const deliveryReviews = github ? conversations.flatMap(flow => {
      const reviews = github.reviewStatus(flow.id, actor, member?.id === "reviewer");
      return reviews.length ? [{ flowId: flow.id, reviews }] : [];
    }) : [];
    return {
      ...state, requests: [...requests, ...reviewCards, ...issueCards, ...repairCards, ...(issueAmendments?.cards(actor) ?? [])],
      ...(issuePlanning ? { issuePlans: issuePlanning.statuses(conversations, actor) } : {}),
      ...(deliveryReviews.length ? { deliveryReviews } : {}),
      flows: indexedFlows.map(({ flow, planningQuestions }) => {
        // GitHub 目标保留共享目录位置。本机协作仍共享公开文档，但不能经由文档引用回读他人原卡。
        const foreign = member?.id === "implementer" && flow.requestedBy && flow.requestedBy !== actor;
        if (foreign && issuePlanning) {
          return { id: flow.id, status: flow.status, source: flow.source, title: "其他成员的需求",
            prompt: "此需求由其他成员推进。", outputs: [], planningQuestions };
        }
        // 只接受本次按成员投影的摘要，历史对话对象不能自行携带读取权限。
        const source: typeof flow & { preparationUsage?: unknown; planningStarted?: boolean } = flow;
        const { clarifications, preparationUsage: _previousUsage, planningStarted: _previousStart, goal: _goal, brief: _brief, ...shared } = source;
        const started = actor === flow.requestedBy ? flows.planningStarted?.(flow.id) : undefined;
        const project = (artifact: Parameters<typeof projectArtifact>[0]) => {
          const { clarificationInputs, ...published } = projectArtifact(artifact);
          return foreign || !clarificationInputs ? published : { ...published, clarificationInputs };
        };
        const plan = flow.project?.plan;
        // 共享目录和验收回查权限不包含原成员的用量。个人模式也必须有明确的原始归属。
        const preparationUsage = preparation && (!member || (member.id === "implementer" && actor !== "personal"))
          && !!flow.requestedBy && flow.requestedBy === actor && !!preparation.repo
          && flow.project?.github.repo?.toLowerCase() === preparation.repo.toLowerCase()
          && preparation.permits(actor) ? preparation.read(flow.id) : undefined;
        return { ...shared, ...(!foreign && clarifications ? { clarifications } : {}), planningQuestions,
          ...(started === undefined ? {} : { planningStarted: started }),
          ...(preparationUsage ? { preparationUsage } : {}),
          ...(issuePlanning && flow.project?.github.repo && plan?.status === "unavailable" && plan.path
            && plan.readFailure && expectsIssueSelection(flow) ? { selectionPlanProblem: plan.readFailure } : {}),
          outputs: flow.outputs.map(output => ({ title: output.title, artifacts: output.artifacts.map(project) })),
          ...(flow.planHistory ? { planHistory: flow.planHistory.map(project) } : {}),
          ...(replanFeedback(flow, actor, member) ? { canReplan: true } : {}) };
      }),
      phases: phases.map(phase => phase.title), inputLimits,
      ...(member ? { member: {
        id: member.id, label: member.label, ...(member.login !== undefined ? { login: member.login } : {}),
      } } : {}),
      githubEnabled: !!github,
      acceptanceNoteMaxLength,
      planMaxLength: maxArtifactTextLength, dispatches: dispatch?.list().filter(run => !run.intakeOwner || run.intakeOwner === actor).map(run =>
        acceptance ? { ...run, acceptance: acceptance.history(run.id) } : run) ?? [],
    };
  };
}
