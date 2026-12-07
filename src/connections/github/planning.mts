import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runtimeTimeout } from "../../config/runtime.mts";
import { matchesGitHubOrigin, validateGitHubRepo } from "./tracker.mts";

const exec = promisify(execFile);

export function createPlanningPullRequestReader(workspace: string, githubRepo?: string) {
  if (githubRepo) validateGitHubRepo(githubRepo);
  const timeout = runtimeTimeout("SOULFLOW_PROJECT_GITHUB_TIMEOUT_MS");

  return async (limit: number) => {
    if (!githubRepo || !await matchesGitHubOrigin(workspace, githubRepo)) return;
    const { stdout } = await exec("gh", ["pr", "list", "--repo", `github.com/${githubRepo}`, "--state", "all",
      "--limit", String(limit), "--json", "number,state,title"], {
      cwd: workspace, timeout, maxBuffer: 64 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    const rows: unknown = JSON.parse(stdout);
    if (!Array.isArray(rows)) throw Error("无法识别 GitHub 拉取请求列表。");
    return rows.slice(0, limit).map(row => {
      const { number, state, title } = (row ?? {}) as { number?: unknown; state?: unknown; title?: unknown };
      if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || typeof title !== "string" ||
        (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED")) throw Error("无法识别 GitHub 拉取请求。");
      return { number, state, title, url: `https://github.com/${githubRepo}/pull/${number}` } as const;
    });
  };
}
