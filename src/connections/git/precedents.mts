import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { qualitySourceGitTimeoutMs } from "../../config/runtime.mts";
import { gitSha1Pattern } from "./object-id.mts";
import { deliveryPath } from "./ticket-files.mts";

const exec = promisify(execFile);
export type PriorChange = { head: string; merge: string; files: readonly string[] };

// 合并提交可以汇集多个 PR。分别检查该分支和最终合入结果，不能把批次里的全部改动归给一个 PR。
export async function verifiedChanges(workspace: string, revision: string, editable: readonly string[],
  candidates: readonly PriorChange[], signal: AbortSignal): Promise<string[][]> {
  signal.throwIfAborted();
  if (!gitSha1Pattern.test(revision) || !candidates.length) return [];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(qualitySourceGitTimeoutMs())]);
  const git = async (...args: string[]) => (await exec("git", ["-C", workspace, "--literal-pathspecs", ...args], {
    signal: deadline, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
  })).stdout;
  const verified = new Map<string, string[]>();
  for (const { head, merge, files } of candidates) {
    const paths = editable.filter(path => deliveryPath.test(path) && files.includes(path));
    if (!paths.length || !gitSha1Pattern.test(head) || !gitSha1Pattern.test(merge) || head === merge) continue;
    try {
      await git("merge-base", "--is-ancestor", merge, revision);
      await git("merge-base", "--is-ancestor", head, merge);
      const parent = `${merge}^1`;
      const base = (await git("merge-base", "--all", parent, head)).trim();
      if (!gitSha1Pattern.test(base) || base === head) continue;
      const changed = async (from: string, to: string) => new Set((await git("diff", "--no-ext-diff", "--no-textconv",
        "--no-renames", "--diff-filter=AM", "--name-only", "-z", from, to, "--", ...paths)).split("\0"));
      const branch = await changed(base, head);
      const integrated = await changed(parent, merge);
      const common = paths.filter(path => branch.has(path) && integrated.has(path));
      if (common.length) verified.set(JSON.stringify(common), common);
    } catch {
      signal.throwIfAborted();
      if (deadline.aborted) break;
      // 浅克隆、缺失对象或无法确定祖先时跳过本条，不能为补充参考去远端抓取。
    }
  }
  signal.throwIfAborted();
  return [...verified.values()];
}
