import { isAbsolute } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { localGitTimeoutMs } from "../config/runtime.mts";
import { matchesGitHubOrigin } from "../connections/github/tracker.mts";
import { constants, open } from "node:fs/promises";
import { exactKeys } from "../integrity/fields.mts";

const exec = promisify(execFile);

// 委托只取本机 Git 配置中的唯一仓库名，不随仓库内容、全局配置或历史回执传播。
export const delegatedReview = (workspace: string, repo: string) => localGrant(workspace, repo, "souflow.knowledgeReviewRepo");
export const excerptGrant = (workspace: string, repo: string) => localGrant(workspace, repo, "souflow.knowledgeExcerptRepo");

async function localGrant(workspace: string, repo: string, key: string) {
  try {
    if (!await matchesGitHubOrigin(workspace, repo)) return false;
    const { stdout } = await exec("git", ["-C", workspace, "config", "--local", "--no-includes", "--null",
      "--get-all", key], { timeout: localGitTimeoutMs() });
    return stdout.toLowerCase() === `${repo.toLowerCase()}\0`;
  } catch { return false; }
}

// 常驻服务仅跟随明确指定的审计库。配置独立存放，避免连接串被执行设备继承。
export async function knowledgeConfig(audit: string | undefined, repo: string) {
  if (!audit || !isAbsolute(audit)) return;
  const path = `${audit}.knowledge.json`;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 4096 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) throw Error();
      const data: unknown = JSON.parse(await file.readFile("utf8"));
      if (!data || typeof data !== "object" || !exactKeys(data, ["repo", "database"])
        || !("repo" in data) || typeof data.repo !== "string" || !("database" in data)
        || typeof data.database !== "string" || !data.database.trim()) throw Error();
      return data.repo.toLowerCase() === repo.toLowerCase() ? data.database : undefined;
    } finally { await file.close(); }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw Error("请核对项目经验库配置文件的格式、归属和权限。");
  }
}
