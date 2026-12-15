import { codeReviewOptions } from "../../local-dispatch/state.mts";
import { projectArtifact } from "../../planning/conversation/phase-output.mts";
import { maxArtifactTextLength, phases } from "../../planning/conversation/phases.mts";
import type { DecisionCard } from "../decisions/demo.mts";
import type { WorkbenchHttpOptions, WorkbenchSnapshot } from "../http/options.mts";
import type { Member } from "../members.mts";

type Api = WorkbenchHttpOptions;
type PageSources = {
  flows: Pick<Api["flows"], "list">;
  dispatch?: Pick<NonNullable<Api["dispatch"]>, "reviews" | "list"> | undefined;
  inbox: Pick<Api["inbox"], "snapshot">;
  acceptance?: Pick<NonNullable<Api["acceptance"]>, "history"> | undefined;
  github?: Pick<NonNullable<Api["github"]>, "repairCards" | "reviewStatus"> | undefined;
  issuePlanning?: Pick<NonNullable<Api["issuePlanning"]>, "cards" | "statuses"> | undefined;
  issueAmendments?: Pick<NonNullable<Api["issueAmendments"]>, "cards"> | undefined;
  replanFeedback: Api["replanFeedback"];
  inputLimits: Api["inputLimits"];
  acceptanceNoteMaxLength: number;
};

export function createWorkbenchSnapshot({ flows, dispatch, inbox, acceptance, github, issuePlanning, issueAmendments,
  replanFeedback, inputLimits, acceptanceNoteMaxLength }: PageSources) {
  return (member?: Member): WorkbenchSnapshot => {
    const conversations = flows.list();
    const actor = member?.login ?? member?.id ?? "personal";
    const reviewCards = dispatch?.reviews().filter(({ run }) => !run.intakeOwner || member?.id === "reviewer")
      .map(({ run, job, artifact, patchPath, successors }): DecisionCard => ({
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
      flows: conversations.map(flow => {
        return { ...flow,
          outputs: flow.outputs.map(output => ({ title: output.title, artifacts: output.artifacts.map(projectArtifact) })),
          ...(flow.planHistory ? { planHistory: flow.planHistory.map(projectArtifact) } : {}),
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
