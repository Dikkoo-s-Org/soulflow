import { createHash } from "node:crypto";
import { scrubAuditText } from "../audit/redaction.mts";
import { runtimeInteger } from "../config/runtime.mts";
import { issueRevision, type IssueDetail, type IssueTracker, type PlanningReference } from "../connections/issue-tracker.mts";
import { sha256Hex } from "../integrity/sha256.mts";

const historyLimit = 8;
const issueBodyLimit = 3000;

export type ProjectSettings = { planPath?: string; githubRepo?: string };
type PullRequest = { number: number; state: "OPEN" | "CLOSED" | "MERGED"; title: string; url: string };
type IssueSource = { number: number; title: string; body?: string; truncated?: boolean; revision?: string };
type RelatedIssue = { number: number; url: string } & ({ status: "unavailable" }
  | { status: "read"; state: "OPEN" | "CLOSED"; assigned: boolean; source: IssueSource });
type RelatedPullRequest = PullRequest & { head: string; mergeCommit?: string; source: IssueSource };
export type PlanningSourceFile = { path: string } & (
  { status: "unavailable" } | { status: "read"; bytes: number; sha256: string }
);
export type ProjectEvidence = {
  repository?: { revision: string; commits: { revision: string; subject: string }[] };
  plan: { status: "unconfigured" | "unavailable" | "read"; path?: string; sha256?: string };
  issueCandidates?: IssueSource[];
  relatedIssues?: RelatedIssue[];
  relatedPullRequests?: RelatedPullRequest[];
  relatedIssueOmissions?: { count: number; examples: number[] };
  planningSources?: { files: PlanningSourceFile[]; omitted: number };
  github: { status: "unconfigured" | "unavailable" | "read"; repo?: string; pullRequests?: PullRequest[] };
};
export type ProjectContext = { evidence: ProjectEvidence; planText?: string };

function concise(text: string) {
  return scrubAuditText(text).replace(/[\r\n]+/g, " ").slice(0, 200);
}

function snapshotIssueSource(issue: Pick<IssueDetail, "number" | "title" | "body">): IssueSource {
  const body = scrubAuditText(issue.body);
  return { number: issue.number, title: concise(issue.title), body: body.slice(0, issueBodyLimit),
    truncated: body.length > issueBodyLimit, revision: issueRevision(issue) };
}

export function snapshotIssueCandidates(issues: readonly IssueDetail[]): NonNullable<ProjectEvidence["issueCandidates"]> {
  return issues.slice(0, historyLimit).map(snapshotIssueSource);
}

const dependencyLine = /^\s*(?:[-*+]\s+)?(?:依赖|depends on)(?=\s|[:：#]|$)/iu;
function linkedReferences(text: string, repositories: ReadonlySet<string>) {
  const urlsOrShorthand = /https:\/\/github\.com\/([a-z\d_.-]+\/[a-z\d_.-]+)\/(issues|pull)\/([1-9]\d*)\b|(?<![\w/#])#([1-9]\d*)\b/gi;
  const links = text.replace(/\[[^\]\r\n]*\]\((https:\/\/github\.com\/[^)\s]+)\)/gi, "$1");
  return [...links.matchAll(urlsOrShorthand)].flatMap(match => {
    if (match[1] && !repositories.has(match[1].toLowerCase())) return [];
    const number = Number(match[3] ?? match[4]);
    const pull = match[2]?.toLowerCase() === "pull" || (!match[1] && /(?:\bPR|pull request)\s*$/i.test(links.slice(0, match.index)));
    return Number.isSafeInteger(number) ? [{ number, pull }] : [];
  });
}

export async function readRelatedIssues(tracker: Pick<IssueTracker, "repo" | "remoteRepo" | "read" | "readPlanningReferences">,
  candidates: readonly IssueDetail[], planText = "") {
  const known = new Set(candidates.map(issue => issue.number));
  const lines = [planText, ...candidates.map(issue => issue.body)].flatMap(text => text.split(/\r?\n/));
  const ordered = [...lines.filter(line => dependencyLine.test(line)), ...lines.filter(line => !dependencyLine.test(line))];
  const repositories = new Set([tracker.repo.toLowerCase(), (tracker.remoteRepo ?? tracker.repo).toLowerCase()]);
  const links = ordered.flatMap(line => linkedReferences(line, repositories));
  if (tracker.readPlanningReferences) {
    const limit = runtimeInteger("SOULFLOW_PROJECT_GITHUB_REFERENCE_LIMIT", 1, 32);
    const numbers = [...new Set(links.map(link => link.number))].filter(number => !known.has(number));
    const batch = numbers.slice(0, limit);
    const resolved = batch.length ? await tracker.readPlanningReferences(batch).catch(() => undefined) : undefined;
    const issues: RelatedIssue[] = [];
    const pullRequests: RelatedPullRequest[] = [];
    for (const number of batch) {
      const found: PlanningReference | undefined = resolved?.get(number);
      if (found?.number === number && found.kind === "pull") {
        const { head, mergeCommit, title, body, state } = found;
        const source = snapshotIssueSource(found);
        source.revision = createHash("sha256").update(JSON.stringify([title, body, state, head, mergeCommit])).digest("hex");
        pullRequests.push({ number, url: `https://github.com/${tracker.repo}/pull/${number}`,
          title: concise(title), state, head, ...(mergeCommit ? { mergeCommit } : {}), source });
        continue;
      }
      const url = `https://github.com/${tracker.repo}/${links.some(link => link.number === number && link.pull) ? "pull" : "issues"}/${number}`;
      if (found?.number === number && found.kind === "issue") {
        issues.push({ number, url: `https://github.com/${tracker.repo}/issues/${number}`,
          status: "read", state: found.state, assigned: found.assigned, source: snapshotIssueSource(found) });
      } else {
        issues.push({ number, url, status: "unavailable" });
      }
    }
    return { issues, pullRequests, ...(numbers.length > limit ? {
      omissions: { count: numbers.length - limit, examples: numbers.slice(limit, limit + historyLimit) },
    } : {}) };
  }
  const numbers = [...new Set(links.filter(link => !link.pull).map(link => link.number))].filter(number => !known.has(number));
  const issues = await Promise.all(numbers.slice(0, historyLimit).map(async (number): Promise<RelatedIssue> => {
    const url = `https://github.com/${tracker.repo}/issues/${number}`;
    try {
      const issue = await tracker.read(number);
      if (issue.number === number && (issue.state === "OPEN" || issue.state === "CLOSED")) {
        const [source] = snapshotIssueCandidates([issue]);
        if (source) return { number, url, status: "read", state: issue.state, assigned: issue.assignees.length > 0, source };
      }
    } catch { /* 只记录不可读状态，连接凭据与远端错误留在适配器边界。 */ }
    return { number, url, status: "unavailable" };
  }));
  return { issues, pullRequests: [] as RelatedPullRequest[], ...(numbers.length > historyLimit ? {
    omissions: { count: numbers.length - historyLimit, examples: numbers.slice(historyLimit, historyLimit * 2) },
  } : {}) };
}

type ProjectContextSources = {
  revision: () => Promise<string | undefined>;
  planText: (revision: string) => Promise<string | undefined>;
  recentCommits: (revision: string, limit: number) => Promise<{ revision: string; subject: string }[]>;
  pullRequests: (limit: number) => Promise<PullRequest[] | undefined>;
};

export function createProjectContextReader({ planPath, githubRepo }: ProjectSettings, sources: ProjectContextSources) {
  return async (): Promise<ProjectContext> => {
    const evidence: ProjectEvidence = {
      plan: planPath ? { status: "unavailable", path: planPath } : { status: "unconfigured" },
      github: githubRepo ? { status: "unavailable", repo: githubRepo } : { status: "unconfigured" },
    };
    const revision = await sources.revision().catch(() => undefined);
    if (!revision) return { evidence };
    const [plan, github, history] = await Promise.allSettled([
      sources.planText(revision), sources.pullRequests(historyLimit), sources.recentCommits(revision, historyLimit),
    ]);
    const commits = history.status === "fulfilled"
      ? history.value.map(commit => ({ ...commit, subject: concise(commit.subject) })) : [];
    evidence.repository = { revision, commits };
    if (github.status === "fulfilled" && github.value) {
      evidence.github.status = "read";
      evidence.github.pullRequests = github.value.map(pr => ({ ...pr, title: concise(pr.title) }));
    }
    const original = plan.status === "fulfilled" && plan.value?.trim() ? plan.value : undefined;
    if (!original) return { evidence };
    evidence.plan.status = "read";
    // 后续审批按计划原文核对版本，脱敏处理的变化不会改变同一计划的摘要。
    if (planPath) evidence.plan.sha256 = sha256Hex(original);
    return { evidence, planText: scrubAuditText(original) };
  };
}
