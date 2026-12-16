import { gitSha1Pattern } from "../git/object-id.mts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runtimeTimeout } from "../../config/runtime.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { createGitHubDelivery, githubPull, githubPullFields } from "./delivery.mts";
import { maxIssueBodyCharacters, type DeliveryTracker, type IssueDetail, type PlanningReference } from "../issue-tracker.mts";

const exec = promisify(execFile);
const repoPattern = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const queryLimits = () => ({ timeout: runtimeTimeout("SOULFLOW_GITHUB_QUERY_TIMEOUT_MS"), maxBuffer: 2 * 1024 * 1024 });

export function validateGitHubRepo(repo: string) {
  if (!repoPattern.test(repo) || repo.endsWith("/.") || repo.endsWith("/..")) throw Error("GitHub 仓库应为 owner/repository。");
}

export async function matchesGitHubOrigin(workspace: string, repo: string, signal?: AbortSignal) {
  const { stdout } = await exec("git", ["-C", workspace, "remote", "get-url", "origin"], { ...queryLimits(), signal });
  const found = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+)$/i.exec(stdout.trim())?.[1];
  return found?.replace(/\.git$/i, "").toLowerCase() === repo.toLowerCase();
}

async function githubCredentials(account?: string) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1" };
  // 按连接取本机凭据，无需切换 gh 的活动账号。
  if (account !== undefined) {
    if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(account)) throw Error("GitHub 登录名格式无效。");
    const credential = await exec("gh", ["auth", "token", "--hostname", "github.com", "--user", account], queryLimits());
    Object.assign(env, { GH_TOKEN: credential.stdout.trim() });
  }
  return env;
}

export async function verifyGitHubRepositoryTransfer(workspace: string, repo: string, remoteRepo: string, login?: string) {
  validateGitHubRepo(repo);
  validateGitHubRepo(remoteRepo);
  if (repo.toLowerCase() === remoteRepo.toLowerCase() || !await matchesGitHubOrigin(workspace, repo)) {
    throw Error("仓库迁移前的标识或工作区 origin 不符。");
  }
  const [owner, name] = repo.split("/");
  const [remoteOwner, remoteName] = remoteRepo.split("/");
  const query = `query($owner:String!,$name:String!,$remoteOwner:String!,$remoteName:String!){
    previous:repository(owner:$owner,name:$name){id}
    current:repository(owner:$remoteOwner,name:$remoteName){id nameWithOwner}
  }`;
  try {
    const { stdout } = await exec("gh", ["api", "--hostname", "github.com", "graphql",
      "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`,
      "-f", `remoteOwner=${remoteOwner}`, "-f", `remoteName=${remoteName}`], {
      ...queryLimits(), cwd: workspace, env: await githubCredentials(login),
    });
    const { data } = JSON.parse(stdout);
    if (data?.current?.id && data.previous?.id === data.current.id
      && data.current.nameWithOwner?.toLowerCase() === remoteRepo.toLowerCase()) return remoteRepo;
  } catch { /* 查询失败时保留原工作台记录并拒绝切换 GitHub 连接。 */ }
  throw Error("无法证实迁移前后的 GitHub 仓库是同一仓库。");
}

export function createGitHubIssues(workspace: string, repo: string, login?: string,
  { rulesAccount, remoteRepo = repo }: { rulesAccount?: string | undefined; remoteRepo?: string | undefined } = {}): DeliveryTracker {
  validateGitHubRepo(repo);
  validateGitHubRepo(remoteRepo);
  const limit = queryLimits();
  if ([login, rulesAccount].some(account => account !== undefined && !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(account))) {
    throw Error("GitHub 登录名格式无效。");
  }
  const [owner, name] = remoteRepo.split("/");
  const apiRepo = `repos/${remoteRepo}`;
  const root = `https://github.com/${remoteRepo}`;
  const transferred = remoteRepo.toLowerCase() !== repo.toLowerCase();
  async function credentialEnv(account = login) {
    if (!await matchesGitHubOrigin(workspace, repo)) throw Error("GitHub 仓库与当前 origin 不一致。");
    return githubCredentials(account);
  }
  async function gh(args: string[], account = login) {
    const env = await credentialEnv(account);
    const result = await exec("gh", ["api", "--hostname", "github.com", ...args], {
      ...limit, cwd: workspace, env,
    });
    return result.stdout;
  }
  async function read(number: number): Promise<IssueDetail> {
    const query = `query($owner:String!, $name:String!, $number:Int!){
      repository(owner:$owner,name:$name){issue(number:$number){number title body state assignees(first:10){nodes{login}}
      closedByPullRequestsReferences(first:50,includeClosedPrs:true){nodes{repository{nameWithOwner} ${githubPullFields}}}}}}`;
    const { data } = JSON.parse(await gh(["graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]));
    const item = data.repository.issue;
    if (item?.number !== number) throw Error("未找到对应的 Issue。");
    const pulls = item.closedByPullRequestsReferences.nodes as (Parameters<typeof githubPull>[1] & { repository: {nameWithOwner: string} })[];
    return { number, title: scrubAuditText(item.title), body: scrubAuditText(item.body).slice(0, maxIssueBodyCharacters), state: item.state,
      url: `${root}/issues/${number}`, assignees: item.assignees.nodes.map((a: {login: string}) => a.login),
      ...(transferred ? { previousUrl: `https://github.com/${repo}/issues/${number}` } : {}),
      pulls: pulls.filter(pr => pr.repository.nameWithOwner.toLowerCase() === remoteRepo.toLowerCase())
        .map(pr => githubPull(repo, pr)) };
  }
  async function readPlanningReferences(numbers: readonly number[]) {
    const fields = numbers.filter(number => Number.isInteger(number) && number > 0 && number <= 2147483647);
    if (!fields.length) return new Map<number, PlanningReference>();
    const selection = fields.map(number => `ref${number}:issueOrPullRequest(number:${number}){
      __typename
      ... on Issue {number title body state assignees{totalCount}}
      ... on PullRequest {number title body state headRefOid mergeCommit{oid}}
    }`).join("\n");
    const query = `query($owner:String!, $name:String!){repository(owner:$owner,name:$name){${selection}}}`;
    // GitHub 为缺失编号返回非零状态，同时保留同批中已读的 GraphQL 字段。
    const raw = await gh(["graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`])
      .catch((error: unknown) => {
        if (error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string" && error.stdout) return error.stdout;
        throw error;
      });
    const { data } = JSON.parse(raw);
    if (!data?.repository) throw Error("关联 GitHub 资料当前不可读取。");
    const references = new Map<number, PlanningReference>();
    for (const number of fields) {
      const item = data.repository[`ref${number}`];
      if (item?.number !== number || typeof item.title !== "string" || typeof item.body !== "string") continue;
      const base = { number, title: scrubAuditText(item.title), body: scrubAuditText(item.body).slice(0, maxIssueBodyCharacters) };
      if (item.__typename === "Issue" && (item.state === "OPEN" || item.state === "CLOSED") && Number.isInteger(item.assignees?.totalCount)) {
        references.set(number, { ...base, kind: "issue", state: item.state, assigned: item.assignees.totalCount > 0 });
      } else if (item.__typename === "PullRequest" && (item.state === "OPEN" || item.state === "CLOSED" || item.state === "MERGED")
        && typeof item.headRefOid === "string" && gitSha1Pattern.test(item.headRefOid)) {
        const merge = item.mergeCommit?.oid;
        if (item.state === "MERGED" && (typeof merge !== "string" || !gitSha1Pattern.test(merge))) continue;
        references.set(number, { ...base, kind: "pull", state: item.state, head: item.headRefOid,
          ...(typeof merge === "string" && gitSha1Pattern.test(merge) ? { mergeCommit: merge } : {}) });
      }
    }
    return references;
  }
  return {
    repo, ...(transferred ? { remoteRepo } : {}), read, readPlanningReferences, delivery: createGitHubDelivery(repo, gh, credentialEnv, {
      remoteRepo, ...(rulesAccount === undefined ? {} : { rulesApi: args => gh(args, rulesAccount) }),
    }),
    repairIssues: {
      async comment(number, body, account) {
        await gh(["--method", "POST", `${apiRepo}/issues/${number}/comments`, "-f", `body=${body}`, "--silent"], account);
      },
      async commentsWithMarker(number, marker, account) {
        const pages = JSON.parse(await gh([`${apiRepo}/issues/${number}/comments?per_page=100`, "--paginate", "--slurp"], account)) as
          { body: string | null; user: { login: string } | null }[][];
        return pages.flat().filter(row => row.user?.login.toLowerCase() === account.toLowerCase()
          && row.body?.split("\n").includes(marker)).flatMap(row => row.body ? [row.body] : []);
      },
      async close(number, account) {
        await gh(["--method", "PATCH", `${apiRepo}/issues/${number}`, "-f", "state=closed", "-f", "state_reason=completed", "--silent"], account);
      },
      async containsCommit(head, ancestor) {
        if (!gitSha1Pattern.test(head) || !gitSha1Pattern.test(ancestor)) return false;
        const status = (await gh([`${apiRepo}/compare/${ancestor}...${head}`, "--jq", ".status"])).trim();
        return status === "ahead" || status === "identical";
      },
    },
    creation: {
      async create({ title, body }, account = login) {
        if (login && account?.toLowerCase() !== login.toLowerCase()) throw Error("建单账号与连接的账号不符。");
        const number = Number(await gh(["--method", "POST", `${apiRepo}/issues`,
          "-f", `title=${title}`, "-f", `body=${body}`, "--jq", ".number"], account));
        if (!Number.isSafeInteger(number) || number < 1) throw Error("GitHub 未返回有效的 Issue 编号。");
        return number;
      },
      async findCreated(marker, creator, since) {
        const result = new Set<number>();
        for (let page = 1; ; page++) {
          const query = new URLSearchParams({ state: "all", creator, since, sort: "created",
            direction: "asc", per_page: "100", page: String(page) });
          const rows = JSON.parse(await gh([`${apiRepo}/issues?${query}`,
            "--jq", "map({number,body,pull_request,creator:.user.login})"])) as
            { number: number; body: string | null; pull_request?: object; creator?: string }[];
          for (const row of rows) {
            if (!row.pull_request && row.creator?.toLowerCase() === creator.toLowerCase()
              && row.body?.split("\n").includes(marker)) result.add(row.number);
          }
          if (rows.length < 100) return [...result];
        }
      },
    },
    async candidates(exclude, allowed) {
      // Issues REST 列表也可能包含 PR，先过滤，再从最早创建的无人负责工单中选择。
      const items = [];
      for (let page = 1; items.length < 30; page++) {
        const rows = JSON.parse(await gh([`${apiRepo}/issues?state=open&assignee=none&sort=created&direction=asc&per_page=100&page=${page}`,
          "--jq", "map({number,title,pull_request,assignees:[.assignees[].login]})"])) as {
          number: number; title: string; pull_request: unknown; assignees: string[];
        }[];
        items.push(...rows.filter(row => !row.pull_request && !row.assignees.length && !exclude?.has(row.number) && (!allowed || allowed.has(row.number))).map(row => ({
          number: row.number, title: scrubAuditText(row.title), state: "OPEN", assignees: row.assignees, url: `${root}/issues/${row.number}`,
        })));
        if (rows.length < 100) break;
      }
      return items.slice(0, 30);
    },
    async account() {
      const actual = (await gh(["user", "--jq", ".login"])).trim();
      if (!/^[\w-]+(?:\[bot\])?$/.test(actual) || (login && actual.toLowerCase() !== login.toLowerCase())) throw Error("未取得 GitHub 登录身份。");
      return actual;
    },
    async assign(number, assignee) {
      if (login && login.toLowerCase() !== assignee.toLowerCase()) throw Error("负责人和连接的账号不符。");
      await gh(["--method", "POST", `${apiRepo}/issues/${number}/assignees`, "-f", `assignees[]=${assignee}`, "--silent"], assignee);
    },
  };
}
