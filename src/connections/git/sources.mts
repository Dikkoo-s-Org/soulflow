import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scrubAuditText } from "../../audit/redaction.mts";
import { qualitySourceFileBytes, qualitySourceGitTimeoutMs, qualitySourceInputBytes, qualitySourceMaxFiles } from "../../config/runtime.mts";
import { deliveryPath } from "../../delivery/plan.mts";

const exec = promisify(execFile);
const planningCatalogLimit = 240;
const regularPath = /^(?:(?:docs|src|tests)\/[a-zA-Z0-9._/-]+\.(?:md|mts|mjs|html|css)|AGENTS\.md)$/;

export function qualitySourcePath(path: string) {
  return (regularPath.test(path) || deliveryPath.test(path)) && !path.split("/").some(part => part.startsWith("."));
}

export function createPlanningFileCatalog(workspace: string) {
  return async (revision: string, signal: AbortSignal, priorityPaths: readonly string[] = []) => {
    if (!/^[a-f0-9]{40}$/.test(revision)) throw Error("缺少冻结的仓库和计划版本。");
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
      throw Error(`工单校验未通过：正文声明了 ${selected.length} 个合规文件，选单目录上限为 ${planningCatalogLimit} 个。`);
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
  if (!/^[a-f0-9]{40,64}$/.test(revision)) throw Error("工单校验未通过：缺少固定仓库提交。");
  const candidates = [...new Set(paths)].filter(qualitySourcePath);
  const timeout = qualitySourceGitTimeoutMs();
  const git = (args: string[]) => exec("git", ["-C", workspace, ...args], {
    signal, timeout, maxBuffer: Math.max(96_000, fileMaxBytes), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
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
