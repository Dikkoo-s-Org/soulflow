import { gitSha1Pattern, gitObjectIdPattern } from "./object-id.mts";
import { GitSourceError } from "./errors.mts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scrubAuditText } from "../../audit/redaction.mts";
import { qualitySourceFileBytes, qualitySourceGitTimeoutMs, qualitySourceInputBytes, qualitySourceMaxFiles } from "../../config/runtime.mts";
import { deliveryPath } from "./ticket-files.mts";

const exec = promisify(execFile);
const planningCatalogLimit = 240;
const regularPath = /^(?:(?:docs|src|tests)\/[a-zA-Z0-9._/-]+\.(?:md|mts|mjs|html|css)|AGENTS\.md)$/;

export function qualitySourcePath(path: string) {
  return (regularPath.test(path) || deliveryPath.test(path)) && !path.split("/").some(part => part.startsWith("."));
}

// 调用方负责核对路径授权。这里只验证固定提交中的路径，不读取工作区或改变编辑范围。
export async function assertGitPathMissing(workspace: string, revision: string, path: string, signal?: AbortSignal): Promise<void> {
  if (!workspace || !gitObjectIdPattern.test(revision)) {
    throw Error("缺少仓库或固定 Git 提交。");
  }
  const parts = path.split("/");
  if (path.includes("\0") || /[\\:*?]/.test(path) || path.includes("[")
    || parts.some(part => !part || part === "." || part === ".." || /^\.git$/i.test(part))) {
    throw Error("新建路径必须是精确的仓库相对路径。");
  }
  const timeout = qualitySourceGitTimeoutMs();
  const git = async (...args: string[]) => {
    const { stdout, stderr } = await exec("git", ["-C", workspace, ...args], {
      encoding: "buffer", timeout, maxBuffer: 96_000, ...(signal ? { signal } : {}),
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_LITERAL_PATHSPECS: "1" },
    });
    if (stderr.length) throw Error("Git 查询返回了异常诊断，无法确认新建路径。");
    return stdout;
  };

  // ls-tree 也接受树对象和标签，先确认输入恰好是完整的提交对象编号。
  const commit = await git("rev-parse", "--verify", `${revision}^{commit}`);
  if (!commit.equals(Buffer.from(`${revision}\n`))) throw Error("无法确认固定 Git 提交。");
  let tree = revision;
  for (const [index, part] of parts.entries()) {
    const entry = await git("ls-tree", "-z", "--full-tree", tree, "--", part);
    if (entry.length === 0) return;
    if (index === parts.length - 1) break;

    // ls-tree 会解引用提交和标签，需确认目录记录实际指向树对象。
    const oid = /^040000 tree ([a-f0-9]+)\t/.exec(entry.toString("utf8"))?.[1];
    if (!oid || oid.length !== revision.length || /^0+$/.test(oid)
      || !entry.equals(Buffer.from(`040000 tree ${oid}\t${part}\0`))
      || !(await git("cat-file", "-t", oid)).equals(Buffer.from("tree\n"))) {
      throw Error("固定提交中的祖先不是目录或 Git 条目无效。");
    }
    tree = oid;
  }
  throw Error("固定提交中的新建目标已存在或无法确认缺失。");
}

export function createPlanningFileCatalog(workspace: string) {
  return async (revision: string, signal: AbortSignal, priorityPaths: readonly string[] = []) => {
    if (!gitSha1Pattern.test(revision)) throw Error("缺少冻结的仓库和计划版本。");
    const { stdout } = await exec("git", ["-C", workspace, "ls-tree", "-r", "-z", "-l", revision, "--", "src", "tests"],
      { maxBuffer: 512 * 1024, timeout: qualitySourceGitTimeoutMs(), signal });
    const fileLimit = qualitySourceFileBytes();
    const catalog = new Map<string, { path: string; size: number }>();
    for (const entry of stdout.split("\0")) {
      const match = /^100(?:644|755) blob [a-f0-9]+ +([0-9]+)\t(.+)$/.exec(entry);
      const path = match?.[2];
      const size = Number(match?.[1]);
      if (path && size <= fileLimit && deliveryPath.test(path)) catalog.set(path, { path, size });
    }

    const selected: { path: string; size: number }[] = [];
    for (const path of priorityPaths) {
      const entry = catalog.get(path);
      if (!entry) continue;
      selected.push(entry);
      catalog.delete(path);
    }
    if (selected.length > planningCatalogLimit) {
      throw new GitSourceError(`工单校验未通过：正文声明了 ${selected.length} 个合规文件，选单目录上限为 ${planningCatalogLimit} 个。`);
    }
    for (const entry of catalog.values()) {
      if (selected.length === planningCatalogLimit) break;
      selected.push(entry);
    }
    return selected;
  };
}

export async function qualitySources(workspace: string, revision: string, paths: readonly string[], signal: AbortSignal,
  inputMaxBytes = qualitySourceInputBytes(), fileMaxBytes = qualitySourceFileBytes()) {
  if (!gitObjectIdPattern.test(revision)) throw new GitSourceError("工单校验未通过：缺少固定仓库提交。");
  const candidates = [...new Set(paths)].filter(qualitySourcePath);
  const timeout = qualitySourceGitTimeoutMs();
  const git = (args: string[]) => exec("git", ["-C", workspace, ...args], {
    signal, timeout, maxBuffer: Math.max(96_000, fileMaxBytes),
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_LITERAL_PATHSPECS: "1" },
  });
  let remaining = inputMaxBytes;
  const selected: Record<string, string> = {};
  for (const path of candidates.slice(0, qualitySourceMaxFiles())) {
    // 内容只取指定 Git 对象，跳过符号链接和过大的文件。
    const { stdout } = await git(["ls-tree", "-l", revision, "--", path]);
    const blob = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t(.+)$/.exec(stdout.trimEnd());
    if (!blob?.[1] || blob[3] !== path || Number(blob[2]) > Math.min(inputMaxBytes, fileMaxBytes)) continue;
    const raw = await git(["cat-file", "blob", blob[1]]);
    const source = scrubAuditText(raw.stdout);
    const bytes = Buffer.byteLength(source);
    if (bytes > remaining) continue;
    selected[path] = source;
    remaining -= bytes;
  }
  return selected;
}
