import { createHash } from "node:crypto";
import { scrubAuditText } from "../../audit/redaction.mts";
import { runtimeTimeout } from "../../config/runtime.mts";
import { createGitHubIssues, validateGitHubRepo } from "../../connections/github/tracker.mts";
import type { IssueSummary, IssueTracker } from "../../connections/issue-tracker.mts";
import type { createConversationFlows } from "../../planning/conversation/flow.mts";

export type CandidatePlanningScope = "all" | ReadonlySet<number>;
export type ClaimedIssueNumbers = Pick<ReadonlyMap<number, unknown>, "has" | "keys">;

type RepositoryCandidateConnection = {
  readonly tracker: Pick<IssueTracker, "repo" | "candidates">;
  readonly claims: ClaimedIssueNumbers;
};

type RepositoryCandidateResult =
  | { repo: string; ok: true; candidates: IssueSummary[] }
  | { repo: string; ok: false; error: "timeout" | "read_failed" };

type PreparedCandidateConnection = {
  readonly repo: string;
  prepare(): RepositoryCandidateConnection | Promise<RepositoryCandidateConnection>;
};

export function readCandidatesByRepository(
  connections: readonly (RepositoryCandidateConnection | PreparedCandidateConnection)[],
  timeoutMs: number,
): Promise<RepositoryCandidateResult[]> {
  const deadline = Date.now() + timeoutMs;
  const expired = () => Date.now() >= deadline;
  return Promise.all(connections.map(async (source): Promise<RepositoryCandidateResult> => {
    const repo = ("prepare" in source ? source.repo : source.tracker.repo).toLowerCase();
    const timedOut = { repo, ok: false, error: "timeout" } as const;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return timedOut;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<RepositoryCandidateResult>(resolve => {
      timer = setTimeout(() => resolve(timedOut), remaining);
    });
    // 准备和读取共享截止时间，竞速会接住迟到的拒绝。
    const read = Promise.resolve().then(async (): Promise<RepositoryCandidateResult> => {
      if (expired()) return timedOut;
      const connection = "prepare" in source ? await source.prepare() : source;
      if (expired()) return timedOut;
      if ("prepare" in source && connection.tracker.repo.toLowerCase() !== repo) {
        throw Error("候选连接的仓库不符。");
      }
      const excluded = new Set(connection.claims.keys());
      if (expired()) return timedOut;
      const candidates = await connection.tracker.candidates(excluded);
      return expired() ? timedOut : { repo, ok: true, candidates };
    });
    try {
      return await Promise.race([read, timeout]);
    } catch {
      return expired() ? timedOut : { repo, ok: false, error: "read_failed" };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }));
}

type CandidateProject = { repo: string; workspace: string; members: readonly string[] };

export type CandidateProjectOptions = {
  projects: readonly CandidateProject[];
  accounts: Readonly<Record<string, string>>;
  timeoutMs?: number;
  connect?: (workspace: string, repo: string, login: string) =>
    RepositoryCandidateConnection["tracker"] | Promise<RepositoryCandidateConnection["tracker"]>;
};

function validateCandidateProjects(value: unknown): CandidateProject[] {
  if (!Array.isArray(value)) throw Error("SOULFLOW_GITHUB_CANDIDATE_PROJECTS 必须是 JSON 数组。");
  const seen = new Set<string>();
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== "object") throw Error("候选项目必须包含 repo、workspace 和 members。");
    const { repo, workspace, members } = entry as Partial<CandidateProject>;
    if (typeof repo !== "string" || typeof workspace !== "string" || !workspace.trim()
      || !Array.isArray(members) || !members.length || members.some(member => typeof member !== "string" || !member.trim())) {
      throw Error("候选项目必须包含有效的 repo、workspace 和实施成员列表 members。");
    }
    const canonicalRepo = repo.trim().toLowerCase();
    validateGitHubRepo(canonicalRepo);
    if (seen.has(canonicalRepo)) throw Error("候选项目仓库在规范化后重复。");
    seen.add(canonicalRepo);
    return { repo: canonicalRepo, workspace, members: members.map((member: string) => member.trim()) };
  });
}

export function readCandidateProjects(setting: string | undefined,
  accounts: CandidateProjectOptions["accounts"]): CandidateProjectOptions | undefined {
  if (!setting?.trim()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(setting);
  } catch {
    throw Error("SOULFLOW_GITHUB_CANDIDATE_PROJECTS 不是有效的 JSON。");
  }
  const projects = validateCandidateProjects(parsed);
  return projects.length ? { projects, accounts } : undefined;
}

export function createProjectCandidateReader({ projects, accounts, connect = createGitHubIssues,
  timeoutMs = runtimeTimeout("SOULFLOW_GITHUB_QUERY_TIMEOUT_MS") }: CandidateProjectOptions,
  readClaims: (repo: string) => ReadonlySet<number>) {
  const configured = validateCandidateProjects(projects);
  const logins = new Map(Object.entries(accounts).map(([actor, login]) => [actor, login.trim()]));
  return {
    timeoutMs,
    canRead: (actor: string) => !!logins.get(actor) && configured.some(project => project.members.includes(actor)),
    async read(actor: string) {
      const login = logins.get(actor);
      if (!login) return [];
      const sources = configured.filter(project => project.members.includes(actor)).map(project => ({
        repo: project.repo,
        async prepare() {
          const claims = readClaims(project.repo);
          const tracker = await connect(project.workspace, project.repo, login);
          return { tracker, claims };
        },
      }));
      const results = await readCandidatesByRepository(sources, timeoutMs);
      return results.map(result => {
        if (!result.ok) return result;
        const candidates = result.candidates.filter(issue => Number.isSafeInteger(issue.number) && issue.number > 0
          && issue.state === "OPEN" && !issue.assignees.length).map(issue => ({
          number: issue.number,
          title: scrubAuditText(issue.title),
          url: `https://github.com/${result.repo}/issues/${issue.number}`,
        }));
        return { repo: result.repo, ok: true as const, candidates };
      });
    },
  };
}

export function readCandidatePlanningScope(value: string | undefined): CandidatePlanningScope | undefined {
  const setting = value?.trim();
  if (!setting) return;
  if (setting === "all") return setting;
  const entries = setting.split(",").map(item => item.trim());
  const numbers = entries.map(Number);
  if (entries.some(item => !/^[1-9]\d*$/.test(item)) || numbers.some(number => number > 2147483647)) {
    throw Error("SOULFLOW_GITHUB_AUTO_PLAN_ISSUES 须使用 all 或英文逗号分隔的有效 Issue 编号。");
  }
  return new Set(numbers);
}

export function planDiscoveredIssues(tracker: Pick<IssueTracker, "repo" | "candidates">, actor: string, scope: CandidatePlanningScope,
  flows: Pick<ReturnType<typeof createConversationFlows>, "admit" | "list">) {
  const canonicalRepo = tracker.repo.toLowerCase();
  const admitted = new Set(flows.list().flatMap(flow =>
    flow.discoveredIssue?.repo === canonicalRepo ? [flow.discoveredIssue.number] : []));
  return async (claims: ClaimedIssueNumbers, signal: AbortSignal) => {
    const excluded = new Set([...claims.keys(), ...admitted]);
    const remaining = scope === "all" ? undefined : new Set([...scope].filter(number => !excluded.has(number)));
    if (remaining?.size === 0 || signal.aborted) return;
    // 自动入队另查未处理工单，避免被展示列表的上限截断。
    const candidates = await tracker.candidates(excluded, remaining);
    for (const { number, state, assignees } of candidates) {
      if (signal.aborted) return;
      if ((remaining && !remaining.has(number)) || admitted.has(number) || claims.has(number) || state !== "OPEN" || assignees.length) continue;
      const key = createHash("sha256").update(`github-auto-plan:${canonicalRepo}#${number}`).digest("hex");
      const requestId = [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20, 32)].join("-");
      const prompt = `规划 GitHub 工单 #${number}\n依据 ${canonicalRepo} 的原工单与当前主干，核对剩余验收条件，并为这张现有工单准备下一步。保留真实环境和人工验收要求。`;
      if (flows.admit(prompt, actor, requestId, { repo: canonicalRepo, number }).status === 202) admitted.add(number);
    }
  };
}
