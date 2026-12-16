import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitSha1Pattern } from "../git/object-id.mts";
import { localGitTimeoutMs, runtimeSetting } from "../../config/runtime.mts";
import { matchesGitHubOrigin, validateGitHubRepo } from "./tracker.mts";

const git = promisify(execFile);

async function readPublic(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, credentials: "omit", redirect: "error" });
  if (response.ok) return response.json();
  await response.body?.cancel();
}

export async function publicRepositoryId(workspace: string, repo: string, revision: string, signal: AbortSignal) {
  validateGitHubRepo(repo);
  const host = runtimeSetting("SOULFLOW_PUBLIC_GITHUB_HOST");
  if (host !== "api.github.com") return;
  const api = `https://${host}`;
  if (!gitSha1Pattern.test(revision) || !await matchesGitHubOrigin(workspace, repo)) return;
  // 只允许 GitHub 自身将旧仓库名解析为稳定数字 ID。路径和提交均不进入请求。
  const response = await fetch(`${api}/repos/${repo}`, { signal, redirect: "manual", credentials: "omit" });
  if (!response.ok) await response.body?.cancel();
  const location = response.headers.get("location") ?? "";
  const moved = response.status === 301 && /^https:\/\/api\.github\.com\/repositories\/([1-9]\d*)$/.exec(location)?.[1];
  const data = moved ? await readPublic(location, signal) : response.ok ? await response.json() : undefined;
  if (data?.private !== false || data.visibility !== "public" || !Number.isSafeInteger(data.id) || data.id <= 0
    || typeof data.full_name !== "string" || typeof data.default_branch !== "string" || !data.default_branch
    || (moved ? String(data.id) !== moved : data.full_name.toLowerCase() !== repo.toLowerCase())) return;
  validateGitHubRepo(data.full_name);
  const branch = data.default_branch.split("/").map(encodeURIComponent).join("/");
  const ref = await readPublic(`${api}/repos/${data.full_name}/git/ref/heads/${branch}`, signal);
  const tip = ref?.object;
  if (tip?.type !== "commit" || typeof tip.sha !== "string" || !gitSha1Pattern.test(tip.sha)) return;
  // 本机也有未发布的分支。只有能从公开主干追溯的提交可以提供调研材料。
  await git("git", ["-C", workspace, "merge-base", "--is-ancestor", revision, tip.sha], {
    signal, timeout: localGitTimeoutMs(), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  });
  return await matchesGitHubOrigin(workspace, repo) ? String(data.id) : undefined;
}
