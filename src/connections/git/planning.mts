import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runtimeTimeout } from "../../config/runtime.mts";

const exec = promisify(execFile);
const sha = /^[a-f0-9]{40,64}$/;
const planFile = /^docs\/(?:[a-z\d_-]+\/)*[a-z\d_-]+\.md$/i;
const budget = { bytes: 64 * 1024, planChars: 16000 };

export function createPlanningRepositorySources(workspace: string, planPath?: string) {
  if (planPath && !planFile.test(planPath)) throw Error("SOULFLOW_PROJECT_PLAN 必须是 docs/ 下的相对 Markdown 路径。");
  const limits = { timeout: runtimeTimeout("SOULFLOW_PROJECT_GIT_TIMEOUT_MS"), maxBuffer: budget.bytes };

  async function git(...args: string[]) {
    return (await exec("git", ["-C", workspace, ...args], limits)).stdout;
  }

  return {
    async revision() {
      const revision = (await git("rev-parse", "--verify", "HEAD")).trim();
      return sha.test(revision) ? revision : undefined;
    },
    async planText(revision: string) {
      if (!planPath || !sha.test(revision)) return;
      const entry = await git("ls-tree", revision, "--", planPath);
      const blob = /^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(entry)?.[1];
      if (!blob) return;
      const { stdout: bytes } = await exec("git", ["-C", workspace, "cat-file", "blob", blob], { ...limits, encoding: "buffer" });
      // 先确认 UTF-8 完整，版本摘要才不会把不能解码的字节当成同一个替换字符。
      if (!isUtf8(bytes)) return;
      const text = bytes.toString("utf8");
      if (text.length <= budget.planChars && !text.includes("\0") && text.trim()) return text;
    },
    async recentCommits(revision: string, limit: number) {
      if (!sha.test(revision)) return [];
      const history = await git("log", "--no-show-signature", `-${limit}`, "--format=%H%x09%s", revision);
      return history.trim().split("\n").flatMap(line => {
        const [commit, ...subject] = line.split("\t");
        return commit && sha.test(commit) ? [{ revision: commit, subject: subject.join(" ") }] : [];
      });
    },
  };
}
