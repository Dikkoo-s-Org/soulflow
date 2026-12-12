import { gitFileMode } from "../../connections/git/file-mode.mts";
import { assertGitPathMissing } from "../../connections/git/sources.mts";
import { IssueDeliverySourcesChanged } from "../../delivery/execution-contracts.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import { assertNewFileAvailable } from "../create-file-path.mts";
import { readEditableFile, type LocalCodePatch } from "../local-code-changes.mts";

type Git = (args: string[]) => Promise<string>;

export async function checkCreationWorkspace(workspace: string, base: string, revision: string, paths: ReadonlySet<string>,
  signal: AbortSignal) {
  try {
    for (const path of paths) {
      await assertGitPathMissing(workspace, base, path, signal);
      if (revision !== base) await assertGitPathMissing(workspace, revision, path, signal);
      await assertNewFileAvailable(workspace, path);
    }
  } catch {
    signal.throwIfAborted();
    throw new IssueDeliverySourcesChanged();
  }
}

async function checkWorktree(git: Git) {
  // 安装完成后只允许依赖目录留在受检 Git 树之外。
  const untracked = await git(["ls-files", "--others", "-z", "--", ".", ":(glob,exclude)**/node_modules/**"]);
  if (untracked) throw new IssueDeliverySourcesChanged();
  await git(["diff", "--quiet", "--"]);
}

export async function stageCreationTree(workspace: string, git: Git, revision: string, changes: LocalCodePatch["changes"]) {
  if (await git(["write-tree"]) !== await git(["rev-parse", `${revision}^{tree}`])) throw new IssueDeliverySourcesChanged();
  const paths = changes.map(change => change.path);
  await git(["--literal-pathspecs", "add", "--", ...paths]);
  const diff = await git(["diff", "--cached", "--name-status", "--no-renames", "-z", revision]);
  const expected = changes.flatMap(({ path, created }) => [created ? "A" : "M", path]).join("\0");
  if (diff !== `${expected}\0`) throw new IssueDeliverySourcesChanged();
  for (const change of changes) {
    const actual = await readEditableFile(workspace, change.path);
    const mode = gitFileMode(actual.mode) & 0o111 ? "100755" : "100644";
    const object = await git(["--literal-pathspecs", "hash-object", "--no-filters", "--", change.path]);
    const entry = await git(["--literal-pathspecs", "ls-files", "--stage", "--", change.path]);
    if (entry !== `${mode} ${object} 0\t${change.path}` || gitFileMode(actual.mode) !== change.mode
      || sha256Hex(actual.content) !== change.after) throw new IssueDeliverySourcesChanged();
  }
  await checkWorktree(git);
  return git(["write-tree"]);
}

export async function assertCreationTree(git: Git, revision: string, tree: string) {
  if (await git(["rev-parse", "HEAD"]) !== revision || await git(["write-tree"]) !== tree) throw new IssueDeliverySourcesChanged();
  await checkWorktree(git);
}
