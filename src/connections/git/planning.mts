import { gitObjectIdPattern } from "./object-id.mts";
import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runtimeTimeout } from "../../config/runtime.mts";

const exec = promisify(execFile);
const invalidPlanPathCharacters = /[\\:*?[\]\p{Cc}]/u;
const budget = { bytes: 64 * 1024, planChars: 16000 };

export function assertRelativeMarkdownPlanPath(planPath: string) {
  if (!planPath.toLowerCase().endsWith(".md") || invalidPlanPathCharacters.test(planPath)
    || planPath.split("/").some(segment => segment === "" || segment.startsWith("."))) {
    throw Error("SOULFLOW_PROJECT_PLAN 必须是仓库内的相对 Markdown 路径。");
  }
}

export function createPlanningRepositorySources(workspace: string, planPath?: string) {
  if (planPath !== undefined) assertRelativeMarkdownPlanPath(planPath);
  const limits = { timeout: runtimeTimeout("SOULFLOW_PROJECT_GIT_TIMEOUT_MS"), maxBuffer: budget.bytes };

  async function git(...args: string[]) {
    return (await exec("git", ["-C", workspace, ...args], limits)).stdout;
  }

  return {
    async revision() {
      const revision = (await git("rev-parse", "--verify", "HEAD")).trim();
      return gitObjectIdPattern.test(revision) ? revision : undefined;
    },
    async planText(revision: string) {
      if (!planPath || !gitObjectIdPattern.test(revision)) return;
      const entry = await git("ls-tree", revision, "--", planPath);
      const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
      if (!blob || !gitObjectIdPattern.test(blob)) return;
      const { stdout: bytes } = await exec("git", ["-C", workspace, "cat-file", "blob", blob], { ...limits, encoding: "buffer" });
      // 先确认 UTF-8 完整，版本摘要才不会把不能解码的字节当成同一个替换字符。
      if (!isUtf8(bytes)) return;
      const text = bytes.toString("utf8");
      if (text.length <= budget.planChars && !text.includes("\0") && text.trim()) return text;
    },
    async recentCommits(revision: string, limit: number) {
      if (!gitObjectIdPattern.test(revision)) return [];
      const history = await git("log", "--no-show-signature", `-${limit}`, "--format=%H%x09%s", revision);
      return history.trim().split("\n").flatMap(line => {
        const [commit, ...subject] = line.split("\t");
        return commit && gitObjectIdPattern.test(commit) ? [{ revision: commit, subject: subject.join(" ") }] : [];
      });
    },
  };
}
