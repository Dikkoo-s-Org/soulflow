import { gitFileMode } from "../../connections/git/file-mode.mts";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertCreationTree } from "./creation.mts";
import { isolatedDeliveryCheck, isolatedIssueCheck } from "./isolation.mts";
import { promisify } from "node:util";
import { contentDigest, workerCommit, workerDigest } from "../code-worker/protocol.mts";
import { deliveryPath } from "../../delivery/plan.mts";
import { readEditableFile } from "../local-code-changes.mts";

const exec = promisify(execFile);

export async function recoverCheckedWorkspace(root: string, workspace: string, issue: number, head: string, revision: string,
  patch: string, allowed: readonly string[], timeout: number, signal: AbortSignal) {
  if (!workerCommit.test(head) || !workerCommit.test(revision) || !workerDigest.test(patch)) throw Error("交付回执无效。");
  const git = (repo: string, ...args: string[]) => exec("git", ["-C", repo, "-c", "core.hooksPath=/dev/null",
    ...args], { timeout, signal, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } }).then(result => result.stdout);
  const candidates = (await readdir(root, { withFileTypes: true })).filter(item => item.isDirectory() && item.name.startsWith(`issue-${issue}-`));
  for (const candidate of candidates) {
    const source = join(root, candidate.name, "source");
    const parents = await git(source, "show", "-s", "--format=%P", head).catch(() => "");
    if (parents.trim() !== revision) continue;
    signal.throwIfAborted();
    await git(workspace, "fetch", "--no-tags", "--no-recurse-submodules", source, head);
    const diff = await git(workspace, "diff", "--name-status", "--no-renames", "--no-ext-diff", "-z", revision, head, "--");
    const entries = diff.split("\0").slice(0, -1);
    if (!entries.length) throw Error("交付提交没有改动。");
    const files: string[] = [];
    for (let index = 0; index < entries.length; index += 2) {
      const path = entries[index + 1];
      if (entries[index] !== "M" || !path || !deliveryPath.test(path) || !allowed.includes(path)) {
        throw Error("交付提交修改超出原工单范围。");
      }
      files.push(path);
    }
    const originals = new Map(await Promise.all(files.map(async path => [path, await readEditableFile(workspace, path)] as const)));
    await git(workspace, "switch", "--detach", head);
    const changes = await Promise.all(files.sort().map(async path => {
      const entry = await git(workspace, "ls-tree", head, "--", path);
      const original = originals.get(path);
      const mode = original && gitFileMode(original.mode);
      if (!original || !mode || !entry.startsWith(`${mode.toString(8)} blob `)) throw Error("交付提交改变了文件类型或执行权限。");
      const current = await readEditableFile(workspace, path);
      return { path, before: contentDigest(original.content), after: contentDigest(current.content), mode };
    }));
    if (contentDigest(JSON.stringify(changes)) !== patch) throw Error("交付提交与设备测试补丁不一致。");
    return;
  }
  throw Error("未找到已核对的交付提交。");
}

type PublishedRecheck = {
  head: string; mergeBase: string; dependencyRevision: string; files: readonly string[];
  image: string; timeoutMs: number; signal: AbortSignal;
  checkout: (workspace: string, signal: AbortSignal) => Promise<void>;
  verifyCurrent: () => Promise<void>;
};

export async function recheckPublishedWorkspace({ head, mergeBase, dependencyRevision, files, image, timeoutMs,
  signal, checkout, verifyCurrent }: PublishedRecheck) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const workspace = await mkdtemp(join(tmpdir(), "souflow-pr-recheck-"));
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" };
  const git = (...args: string[]) => exec("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", ...args],
    { signal: deadline, env }).then(result => result.stdout);
  try {
    if (![head, mergeBase, dependencyRevision].every(value => workerCommit.test(value))
      || !files.length || files.some(path => !deliveryPath.test(path))) throw Error("补验提交或文件范围无效。");
    await git("init", "--template=");
    await checkout(workspace, deadline);
    const tree = (await git("rev-parse", "HEAD^{tree}")).trim();
    const changed = (await git("diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", mergeBase, head, "--"))
      .split("\0").filter(Boolean).sort();
    if ((await git("rev-parse", "HEAD")).trim() !== head || !workerCommit.test(tree)
      || JSON.stringify(changed) !== JSON.stringify([...files].sort())) throw Error("补验检出与受审差异不一致。");
    const verifyTree = () => assertCreationTree(async args => (await git(...args)).trimEnd(), head, tree);
    await verifyTree();
    // 删除项也要通过授权范围核对，但不能交给 Node 当作现存文件运行。
    const runnable = (await git("diff", "--name-only", "--no-renames", "--diff-filter=AM", "-z", mergeBase, head, "--"))
      .split("\0").filter(Boolean);
    // 安装阶段可访问网络，安装输入必须与获批执行基线一致。
    await git("diff", "--quiet", "--no-ext-diff", dependencyRevision, head, "--",
      "package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc");
    await verifyCurrent();
    deadline.throwIfAborted();
    await isolatedIssueCheck(workspace, image, timeoutMs, deadline, true);
    await verifyTree();
    await verifyCurrent();
    const { validation } = await isolatedDeliveryCheck(workspace, image, timeoutMs, deadline, dependencyRevision, runnable);
    if (!validation) throw Error("补验缺少固定树的检查结果。");
    await verifyTree();
    await verifyCurrent();
    deadline.throwIfAborted();
    return { tree, validation };
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
