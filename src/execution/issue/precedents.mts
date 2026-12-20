import { isDeepStrictEqual } from "node:util";
import { matchesGitHubOrigin } from "../../connections/github/tracker.mts";
import { type PriorChange, verifiedChanges } from "../../connections/git/precedents.mts";
import type { WorkerProof } from "../../delivery/execution-contracts.mts";
import { deliveryTestPath } from "../../delivery/validation.mts";

export type PrecedentSource = {
  workspace: string;
  checkoutRepo: string;
  read: (issue: number, proof: WorkerProof) => readonly PriorChange[];
};

export async function regressionHint(source: PrecedentSource, issue: number, proof: WorkerProof,
  workspace: string, revision: string, files: readonly string[], signal: AbortSignal) {
  try {
    signal.throwIfAborted();
    const candidates = source.read(issue, proof);
    if (!candidates.length || !await matchesGitHubOrigin(workspace, source.checkoutRepo, signal)
      || !await matchesGitHubOrigin(source.workspace, proof.repo, signal)) return;
    const groups = await verifiedChanges(workspace, revision, files, candidates, signal);
    if (!groups.length || !await matchesGitHubOrigin(workspace, source.checkoutRepo, signal)
      || !await matchesGitHubOrigin(source.workspace, proof.repo, signal)
      || !isDeepStrictEqual(source.read(issue, proof), candidates)) return;
    // 只返回本单已经可见的路径，不转发历史正文、失败详情、外部指令或额外读权限。
    const paired = groups.filter(paths => paths.some(p => p.startsWith("src/")) && paths.some(p => deliveryTestPath.test(p)));
    return { previouslyChangedFiles: [...new Set(groups.flat())], ...(paired.length ? { changedTogether: paired } : {}),
      note: "历史改动仅供核对回归测试。同组文件曾在同一 PR 中修改，不能推断覆盖关系或改变本单验收。" };
  } catch {
    signal.throwIfAborted();
    return;
  }
}
