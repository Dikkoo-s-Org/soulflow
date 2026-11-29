import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { scrubAuditText } from "../audit/redaction.mts";
import { codeEditFileHardLimit, localGitTimeoutMs, qualitySourceInputBytes } from "../config/runtime.mts";
import { deliveryPath } from "../delivery/plan.mts";

const exec = promisify(execFile);
const sourceLimit = 12;
export const qualitySourceFileBytes = codeEditFileHardLimit;
const regularPath = /^(?:(?:docs|src|tests)\/[a-zA-Z0-9._/-]+\.(?:md|mts|mjs|html|css)|AGENTS\.md)$/;

export function qualitySourcePath(path: string) {
  return (regularPath.test(path) || deliveryPath.test(path)) && !path.split("/").some(part => part.startsWith("."));
}

export async function qualitySources(workspace: string, revision: string, paths: readonly string[], signal: AbortSignal,
  inputMaxBytes = qualitySourceInputBytes(), fileMaxBytes = qualitySourceFileBytes) {
  if (!/^[a-f0-9]{40,64}$/.test(revision)) throw Error("工单校验未通过：缺少固定仓库提交。");
  const candidates = [...new Set(paths)].filter(qualitySourcePath);
  const inputs = await Promise.all(candidates.slice(0, sourceLimit).map(async path => {
    const git = (args: string[]) => exec("git", ["-C", workspace, ...args], {
      signal, timeout: localGitTimeoutMs(), maxBuffer: Math.max(96_000, fileMaxBytes), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    });
    // 内容只取指定 Git 对象，跳过符号链接和过大的文件。
    const { stdout } = await git(["ls-tree", "-l", revision, "--", path]);
    const blob = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t(.+)$/.exec(stdout.trimEnd());
    if (!blob?.[1] || blob[3] !== path || Number(blob[2]) > Math.min(inputMaxBytes, fileMaxBytes)) return;
    const raw = await git(["cat-file", "blob", blob[1]]);
    return [path, scrubAuditText(raw.stdout)] as const;
  }));
  let remaining = inputMaxBytes;
  const selected: Record<string, string> = {};
  for (const entry of inputs) {
    if (!entry) continue;
    const [path, source] = entry;
    const bytes = Buffer.byteLength(source);
    if (bytes > remaining) continue;
    selected[path] = source;
    remaining -= bytes;
  }
  return selected;
}
