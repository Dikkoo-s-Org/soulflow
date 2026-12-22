import { gitSha1Pattern } from "../git/object-id.mts";
import { isIssueBranch } from "../git/issue-branch.mts";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { githubPrDiffMaxBytes, runtimeTimeout } from "../../config/runtime.mts";
import type { IssuePublisher, IssuePull } from "../issue-tracker.mts";

const exec = promisify(execFile);
const revision = gitSha1Pattern;

export const githubPullFields = "number state isDraft headRefOid baseRefName mergeable mergeStateStatus reviewDecision baseRefOid mergeCommit{oid} mergedBy{login} commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}";
type PullNode = {
  number: number; state: string; isDraft: boolean; headRefOid: string; mergeCommit: { oid: string } | null;
  baseRefName?: string;
  baseRefOid?: unknown;
  mergedBy?: { login?: unknown } | null;
  mergeable?: unknown;
  mergeStateStatus?: unknown;
  reviewDecision?: unknown;
  commits: { nodes: { commit: { oid: string; statusCheckRollup: { state: string } | null } }[] };
};

function pullFact<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find(candidate => candidate === value);
}

export function githubPull(repo: string, pr: PullNode): IssuePull {
  const commit = pr.commits.nodes[0]?.commit;
  const mergeable = pullFact(pr.mergeable, ["CONFLICTING", "MERGEABLE", "UNKNOWN"]);
  const mergeStateStatus = pullFact(pr.mergeStateStatus, [
    "BEHIND", "BLOCKED", "CLEAN", "DIRTY", "DRAFT", "HAS_HOOKS", "UNKNOWN", "UNSTABLE",
  ]);
  const reviewDecision = pullFact(pr.reviewDecision, ["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]);
  // 合并事实只随同一响应里的头提交和目标分支返回。
  const mergeFacts = typeof pr.headRefOid === "string" && revision.test(pr.headRefOid)
    && typeof pr.baseRefName === "string" && pr.baseRefName.trim() ? {
      ...(typeof pr.baseRefOid === "string" && revision.test(pr.baseRefOid) ? { baseRevision: pr.baseRefOid } : {}),
      ...(mergeable ? { mergeable } : {}),
      ...(mergeStateStatus ? { mergeStateStatus } : {}),
      ...(reviewDecision ? { reviewDecision } : {}),
    } : {};
  return { number: pr.number, state: pr.state, url: `https://github.com/${repo}/pull/${pr.number}`,
    draft: pr.isDraft, head: pr.headRefOid, ...(pr.baseRefName ? { baseName: pr.baseRefName } : {}),
    ...(pr.mergeCommit ? { mergeCommit: pr.mergeCommit.oid } : {}),
    ...(pr.state === "MERGED" && typeof pr.mergedBy?.login === "string" && /^[\w-]+(?:\[bot\])?$/.test(pr.mergedBy.login)
      ? { mergedBy: pr.mergedBy.login } : {}),
    ci: commit?.oid === pr.headRefOid ? commit.statusCheckRollup?.state ?? "NONE" : "NONE",
    ...mergeFacts };
}

export function createGitHubDelivery(repo: string, api: (args: string[]) => Promise<string>,
  credentialEnv: () => Promise<NodeJS.ProcessEnv>,
  { rulesApi = api, remoteRepo = repo }: { rulesApi?: typeof api; remoteRepo?: string } = {}): IssuePublisher {
  const commandLimit = { timeout: runtimeTimeout("SOULFLOW_GITHUB_TRANSFER_TIMEOUT_MS"), maxBuffer: 2 * 1024 * 1024 };
  const [owner, name] = remoteRepo.split("/");
  const apiRepo = `repos/${remoteRepo}`;
  const repoKey = remoteRepo.toLowerCase();
  function publicId(metadata: { visibility?: unknown; private?: unknown; full_name?: unknown; id?: unknown }) {
    if (metadata.visibility === "public" && metadata.private === false && typeof metadata.full_name === "string"
      && metadata.full_name.toLowerCase() === repoKey && typeof metadata.id === "number" && Number.isSafeInteger(metadata.id)
      && metadata.id > 0) return String(metadata.id);
  }
  const url = `https://github.com/${remoteRepo}.git`;
  async function git(args: string[], signal: AbortSignal, env?: NodeJS.ProcessEnv, rawOutput = false) {
    // 凭据只进入固定 Git 命令。测试与 Codex 不使用此环境，也不读取全局 Git 助手。
    try {
      const { stdout } = await exec("git", ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential",
        "-c", "core.hooksPath=/dev/null", ...args], {
        ...commandLimit, env: { ...(env ?? await credentialEnv()), GIT_NO_REPLACE_OBJECTS: "1" }, signal,
      });
      return rawOutput ? stdout : stdout.trim();
    } catch { throw Error("GitHub 工作区操作失败。"); }
  }
  async function find(branch: string, head: string, knownPull?: number) {
    const query = `query($owner:String!,$name:String!,$branch:String!){
      repository(owner:$owner,name:$name){pullRequests(first:10,headRefName:$branch,
      orderBy:{field:CREATED_AT,direction:DESC}){nodes{headRepository{nameWithOwner} ${githubPullFields}}}}}`;
    const { data } = JSON.parse(await api(["graphql", "-f", `query=${query}`, "-f", `owner=${owner}`,
      "-f", `name=${name}`, "-f", `branch=${branch}`]));
    const match = (data.repository.pullRequests.nodes as (PullNode & { headRepository: { nameWithOwner: string } | null })[])
      .find(pr => (knownPull === undefined ? pr.headRefOid === head : pr.number === knownPull) && pr.headRepository?.nameWithOwner.toLowerCase() === repoKey);
    return match && githubPull(repo, match);
  }
  return {
    find,
    async mergeChecks({ number, base, head }, signal) {
      if (!Number.isSafeInteger(number) || number < 1 || !base || !revision.test(head)) return "unknown";
      const branchPath = `${apiRepo}/branches/${encodeURIComponent(base)}`;
      const read = async (args: string[], request = api) => {
        signal.throwIfAborted();
        const result = JSON.parse(await request(args));
        signal.throwIfAborted();
        return result;
      };
      try {
        const branch = await read([branchPath]);
        if (branch.name !== base || !revision.test(branch.commit?.sha ?? "")) return "unknown";
        if (branch.protected === false) return "unprotected";
        if (branch.protected !== true) return "unknown";
        const [protection, rulePages] = await Promise.all([
          read([`${branchPath}/protection`], rulesApi).catch((error: unknown) => {
            if (error && typeof error === "object" && "stdout" in error && typeof error.stdout === "string"
              && JSON.parse(error.stdout).message === "Branch not protected") return null;
            throw error;
          }),
          read([`${apiRepo}/rules/branches/${encodeURIComponent(base)}?per_page=100`, "--paginate", "--slurp"], rulesApi),
        ]);
        if (!Array.isArray(rulePages) || !rulePages.length || !rulePages.every(Array.isArray)) return "unknown";
        const rules = rulePages.flat();
        const knownRules = new Set(["creation", "deletion", "non_fast_forward",
          "required_signatures", "pull_request", "required_status_checks"]);
        if ((protection === null ? !rules.length : typeof protection !== "object" || Array.isArray(protection)
          || typeof protection.url !== "string") || rules.some(rule => !knownRules.has(rule?.type))) return "unknown";
        if (protection?.allow_force_pushes?.enabled !== false && !rules.some(rule => rule.type === "non_fast_forward")) return "unknown";
        if (protection?.required_linear_history?.enabled === true || rules.some(rule =>
          rule.type === "pull_request" && Array.isArray(rule.parameters?.allowed_merge_methods)
          && !rule.parameters.allowed_merge_methods.includes("merge"))) return "unknown";

        const required: { context: string; app?: number }[] = [];
        let strict = false;
        function requireCheck(context: unknown, app: unknown) {
          if (typeof context !== "string" || !context.trim()) throw Error("必需检查名称无效。");
          if (app === undefined || app === null || app === -1) {
            required.push({ context });
          } else {
            if (typeof app !== "number" || !Number.isSafeInteger(app) || app < 1) throw Error("必需检查应用无效。");
            required.push({ context, app });
          }
        }
        const classic = protection?.required_status_checks;
        if (classic !== undefined && classic !== null) {
          if (!Array.isArray(classic.contexts) || (classic.checks !== undefined && !Array.isArray(classic.checks))) return "unknown";
          strict = classic.strict === true;
          const checks: { context: unknown; app_id?: unknown }[] = classic.checks ?? [];
          for (const check of checks) requireCheck(check.context, check.app_id);
          for (const context of classic.contexts) {
            if (!checks.some(check => check.context === context)) requireCheck(context, undefined);
          }
        }
        for (const rule of rules) {
          if (rule.type !== "required_status_checks") continue;
          const checks = rule.parameters?.required_status_checks;
          if (!Array.isArray(checks) || !checks.length) return "unknown";
          strict ||= rule.parameters?.strict_required_status_checks_policy === true;
          for (const check of checks) requireCheck(check.context, check.integration_id);
        }
        // 合并请求只锁定 head。由 GitHub 严格检查阻止落后于目标分支的 PR 被合并。
        if (!strict || !required.length) return "unknown";

        const commitPath = `${apiRepo}/commits/${head}`;
        const [statusPages, runPages] = await Promise.all([
          read([`${commitPath}/statuses?per_page=100`, "--paginate", "--slurp"]),
          read([`${commitPath}/check-runs?filter=latest&per_page=100`, "--paginate", "--slurp"]),
        ]);
        if (!Array.isArray(statusPages) || !statusPages.length || !statusPages.every(Array.isArray)
          || !Array.isArray(runPages) || !runPages.length || runPages.some(page => !Array.isArray(page?.check_runs))) return "unknown";
        const statuses = new Map<string, string>();
        // Commit Status API 按创建时间倒序返回，旧状态不能覆盖同名的新状态。
        for (const row of statusPages.flat()) {
          if (typeof row?.context !== "string" || typeof row.state !== "string") return "unknown";
          if (!statuses.has(row.context)) statuses.set(row.context, row.state);
        }
        type CheckRun = { name: string; head_sha: string; app: { id: number } | null; status: string; conclusion: string | null };
        const runs = runPages.flatMap(page => page.check_runs as CheckRun[]);
        if (runs.some(run => typeof run?.name !== "string" || run.head_sha !== head || typeof run.status !== "string")) return "unknown";
        for (const { context, app } of required) {
          const matching = runs.filter(run => run.name === context && (app === undefined || run.app?.id === app));
          const status = statuses.get(context);
          if (status === "failure" || status === "error") return "failed";
          if (status === "pending") return "pending";
          if (status !== undefined && status !== "success") return "unknown";
          if (!matching.length && (app !== undefined || status === undefined)) return "pending";
          for (const run of matching) {
            if (run.status !== "completed") return "pending";
            if (!["success", "neutral", "skipped"].includes(run.conclusion ?? "")) return "failed";
          }
        }
        const pull = await read([`${apiRepo}/pulls/${number}`]);
        if (pull.number !== number || pull.state !== "open" || pull.draft !== false || pull.merged !== false
          || pull.mergeable !== true || pull.mergeable_state !== "clean" || pull.head?.sha !== head
          || pull.base?.ref !== base || pull.base?.sha !== branch.commit.sha
          || [pull.head?.repo, pull.base?.repo].some(item => item?.full_name?.toLowerCase() !== repoKey)) return "changed";
        return { baseRevision: branch.commit.sha };
      } catch {
        return "unknown";
      }
    },
    async merge({ number, head, base, baseRevision }, signal, beforeWrite) {
      if (!Number.isSafeInteger(number) || number < 1 || !revision.test(head) || !base || !revision.test(baseRevision)) {
        throw Error("自动合并目标无效。");
      }
      signal.throwIfAborted();
      const pull = JSON.parse(await api([`${apiRepo}/pulls/${number}`]));
      if (pull.number !== number || pull.state !== "open" || pull.draft !== false || pull.head?.sha !== head || pull.base?.ref !== base
        || pull.mergeable !== true || pull.mergeable_state !== "clean" || pull.base?.sha !== baseRevision
        || [pull.head?.repo, pull.base?.repo].some(item => item?.full_name?.toLowerCase() !== repoKey)) {
        throw Error("自动合并前 GitHub PR 目标已变化。");
      }
      signal.throwIfAborted();
      await beforeWrite();
      signal.throwIfAborted();
      const raw = await api(["--method", "PUT", `${apiRepo}/pulls/${number}/merge`,
        "-f", "merge_method=merge", "-f", `sha=${head}`]).catch((error: unknown) => {
        // 仅把 GitHub 明确拒绝合并的响应交给下一轮重查。断线和超时仍要回读。
        if (error && typeof error === "object" && "code" in error && error.code === 1
          && "stderr" in error && typeof error.stderr === "string" && /^gh: [^\r\n]+ \(HTTP (?:405|409)\)$/.test(error.stderr.trimEnd())) return null;
        throw error;
      });
      if (raw === null) return null;
      const result = JSON.parse(raw);
      if (result.merged === false) return null;
      if (result.merged !== true || typeof result.sha !== "string" || !revision.test(result.sha)) throw Error("GitHub 未确认合并。");
      return result.sha;
    },
    async currentRevision() {
      const query = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{target{oid}}}}";
      const { data } = JSON.parse(await api(["graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`]));
      const head = data?.repository?.defaultBranchRef?.target?.oid;
      if (typeof head !== "string" || !revision.test(head)) throw Error("无法固定 GitHub 默认分支提交。");
      return head;
    },
    async reviewChanges(pull, signal, expectedBaseRevision) {
      if (!pull.head || !revision.test(pull.head) || !Number.isSafeInteger(pull.number) || pull.number < 1) {
        throw Error("缺少可复核的 PR 提交。");
      }
      const maxReviewDiffBytes = githubPrDiffMaxBytes();
      const merged = pull.state === "MERGED";
      const merge = merged ? pull.mergeCommit : undefined;
      if (merged && (!merge || !revision.test(merge))) throw Error("已合并 PR 缺少合并提交。");
      const endpoint = `${apiRepo}/pulls/${pull.number}`;
      type PullRefs = { head: { sha: string; repo: { full_name: string } | null }; base: { sha: string; repo: { full_name: string } };
        merged: boolean; merge_commit_sha: string | null };
      const read = async () => {
        signal.throwIfAborted();
        const detail = JSON.parse(await api([endpoint])) as PullRefs;
        const { head, base } = detail;
        if (head.sha !== pull.head || !revision.test(base.sha) || detail.merged !== merged || (merged && detail.merge_commit_sha !== merge)
          || [head.repo, base.repo].some(item => item?.full_name.toLowerCase() !== repoKey)) {
          throw Error("PR 提交或关联仓库已变化。");
        }
        return base.sha;
      };
      const base = await read();
      if (expectedBaseRevision && expectedBaseRevision !== base) throw Error("PR 的目标分支已变化。");
      const workspace = await mkdtemp(join(tmpdir(), "souflow-pr-review-"));
      try {
        const env = await credentialEnv();
        const run = (args: string[]) => git(["-C", workspace, ...args], signal, env);
        // 只取 Git 对象，不检出或执行 PR 的文件、过滤器和钩子。
        await run(["init", "--bare", "--template="]);
        await run(["fetch", "--no-tags", url, `refs/pull/${pull.number}/head:refs/review/head`, `${base}:refs/review/base`,
          ...(merge ? [`${merge}:refs/review/merge`] : [])]);
        if (await run(["rev-parse", "refs/review/head"]) !== pull.head) throw Error("PR 提交已变化。");
        let comparison = base;
        if (merge) {
          const [, first, second] = (await run(["rev-list", "--parents", "-n", "1", merge])).split(" ");
          // 普通合并的第一父提交保留当时的目标分支。压缩合并也可以从其唯一父提交计算分叉点。
          if (first && revision.test(first) && (second === pull.head || (!second && merge !== pull.head))) comparison = first;
        }
        const mergeBase = await run(["merge-base", comparison, pull.head]);
        if (!revision.test(mergeBase) || mergeBase === pull.head) throw Error("无法固定 PR 的合并前比较起点。");
        const diffArgs = ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames"];
        const paths = (await run([...diffArgs, "--name-only", "-z", mergeBase, pull.head, "--"])).split("\0").filter(Boolean);
        const files: { path: string; diff: string }[] = [];
        let bytes = 0;
        for (const path of paths) {
          const diff = await run([...diffArgs, "--full-index", "--binary", mergeBase, pull.head, "--", path]);
          bytes += Buffer.byteLength(path) + Buffer.byteLength(diff);
          if (bytes > maxReviewDiffBytes) throw Error("PR 差异超出完整复核范围。");
          if (!diff) throw Error("无法读取 PR 文件的完整差异。");
          files.push({ path, diff });
        }
        if (await read() !== base && comparison === base) throw Error("PR 目标分支提交已变化。");
        return { mergeBase, files };
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    },
    async takeoverPaths({ pull, branch, base, from, head }, signal) {
      if (!Number.isSafeInteger(pull) || pull < 1 || !isIssueBranch(branch) || !base
        || !revision.test(from) || !revision.test(head)) return null;
      signal.throwIfAborted();
      const workspace = await mkdtemp(join(tmpdir(), "souflow-takeover-"));
      try {
        const env = await credentialEnv();
        const run = (args: string[], rawOutput = false) => git(["-C", workspace, ...args], signal, env, rawOutput);
        await run(["init", "--bare", "--template="]);
        await run(["fetch", "--no-tags", url, `refs/pull/${pull}/head:refs/review/head`, `${from}:refs/review/start`]);
        if (await run(["rev-parse", "refs/review/head"]) !== head || await run(["merge-base", from, head]) !== from) return null;
        // 逐个提交核对路径，避免漏掉区间内改动后又还原的文件。
        const paths = (await run(["log", "--format=", "--name-only", "-z", "--no-renames", "--diff-merges=first-parent",
          `${from}..${head}`, "--"], true)).split("\0").filter(Boolean);
        if (paths.some(path => path.includes("\ufffd"))) throw Error("无法无损读取接手提交路径。");
        const observed = await find(branch, head, pull);
        if (observed?.number !== pull || observed.head !== head || observed.baseName !== base
          || (observed.state !== "OPEN" && observed.state !== "MERGED")) return null;
        return [...new Set(paths)];
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    },
    async checkoutPublished(workspace, { branch, head }, signal) {
      if (!isIssueBranch(branch) || !revision.test(head)) throw Error("续修目标无效。");
      const run = (args: string[]) => git(["-C", workspace, ...args], signal);
      await run(["fetch", "--no-tags", url, `refs/heads/${branch}`]);
      if (await run(["rev-parse", "FETCH_HEAD"]) !== head) throw Error("续修分支已经变化。");
      await run(["switch", "--detach", head]);
    },
    async updatePublished({ workspace, branch, from, head, pull, base, integrationRevision, tested }, signal) {
      if (!isIssueBranch(branch) || ![from, head].every(sha => revision.test(sha))) {
        throw Error("续修提交目标无效。");
      }
      const previous = await find(branch, from, pull);
      const run = (args: string[]) => git(["-C", workspace, ...args], signal);
      const parents = (await run(["rev-list", "--parents", "-n", "1", head])).split(" ");
      if (previous?.state !== "OPEN" || previous.head !== from || previous.baseName !== base
        || parents.length !== 2 || parents[0] !== head) {
        throw Error("PR 已变化，或续修提交不满足快进条件。");
      }
      if (tested && (!revision.test(tested.baseRevision) || !revision.test(tested.tree)
        || previous.baseRevision !== tested.baseRevision
        || (integrationRevision !== undefined && integrationRevision !== tested.baseRevision)
        || await run(["rev-parse", `${head}^{tree}`]) !== tested.tree)) {
        throw Error("续修受检树或目标分支版本已变化。");
      }
      const parent = parents[1] as string;
      if (integrationRevision) {
        if (!revision.test(integrationRevision)
          || await run(["rev-list", "--parents", "-n", "1", parent]) !== `${parent} ${from} ${integrationRevision}`
          || await run(["rev-parse", `${parent}^{tree}`]) !== await run(["merge-tree", "--write-tree", from, integrationRevision])) {
          throw Error("续修集成树或目标分支已变化。");
        }
      } else if (parent !== from) {
        throw Error("续修提交不满足快进条件。");
      }
      const expectedBase = tested?.baseRevision ?? integrationRevision;
      if (expectedBase && (await run(["ls-remote", "--heads", url, `refs/heads/${base}`])).split(/\s+/)[0] !== expectedBase) {
        throw Error("续修目标分支已变化。");
      }
      const ref = `refs/heads/${branch}`;
      await git(["-C", workspace, "push", `--force-with-lease=${ref}:${from}`, url, `${head}:${ref}`], signal);
      const updated = await find(branch, head, pull);
      if (updated?.head !== head || updated.baseName !== base) throw Error("无法确认续修发布。");
      return updated;
    },
    async checkout(target, signal) {
      const metadata = JSON.parse(await api([apiRepo]));
      const base = metadata.default_branch;
      const { login: author, id } = JSON.parse(await api(["user"]));
      if (typeof base !== "string" || !base || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(author) || !Number.isSafeInteger(id)) {
        throw Error("无法核对 GitHub 默认分支或作者。");
      }
      await git(["clone", "--template=", "--single-branch", "--branch", base, "--", url, target], signal);
      const repoId = publicId(metadata);
      return { base, author, email: `${id}+${author}@users.noreply.github.com`, ...(repoId ? { publicRepo: {
        repo, id: repoId, current: async () => publicId(JSON.parse(await api([apiRepo]))) === repoId,
      } } : {}) };
    },
    async publish({ workspace, issue, branch, base, head, title, body }, signal) {
      if (!Number.isSafeInteger(issue) || !isIssueBranch(branch, issue) || !revision.test(head)) {
        throw Error("推送目标不符合工单分支约定。");
      }
      const prior = await find(branch, head);
      if (prior) return prior;
      const ref = `refs/heads/${branch}`;
      await git(["-C", workspace, "push", `--force-with-lease=${ref}:`, url, `${head}:${ref}`], signal);
      signal.throwIfAborted();
      const { number } = JSON.parse(await api(["--method", "POST", `${apiRepo}/pulls`,
        "-f", `head=${branch}`, "-f", `base=${base}`, "-f", `title=${title}`,
        "-f", `body=${body ?? "工单改动说明。检查结果待核实，请核对 GitHub CI 和实际效果。"}\n\nCloses #${issue}`, "-F", "draft=true"]));
      const pull = await find(branch, head);
      if (!pull || pull.number !== number) throw Error("无法确认关联 PR。");
      return pull;
    },
  };
}
