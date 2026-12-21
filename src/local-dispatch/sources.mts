import { gitObjectIdPattern } from "../connections/git/object-id.mts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codeEditFileBytes, qualitySourceFileBytes, qualitySourceGitTimeoutMs } from "../config/runtime.mts";
import { qualitySourcePath, qualitySources } from "../connections/git/sources.mts";
import { deliveryPath } from "../delivery/plan.mts";

const exec = promisify(execFile);

export async function evidenceCatalog(workspace: string, revision: string, github = false) {
  const fileLimit = github ? qualitySourceFileBytes() : undefined;
  const options = { timeout: qualitySourceGitTimeoutMs(), env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" } };
  if (github && (!gitObjectIdPattern.test(revision)
    || (await exec("git", ["-C", workspace, "cat-file", "-t", revision], options)).stdout.trim() !== "commit")) {
    throw Error("无法确认目录来自固定提交。");
  }
  const entries = (await exec("git", ["-C", workspace, "ls-tree", "-r", "-z", "-l", revision, "--", "docs", "src", "tests"], options)).stdout;
  const catalog = new Map<string, { blob: string; bytes: number; editable: boolean }>();
  const editLimit = codeEditFileBytes();
  for (const entry of entries.split("\0")) {
    const match = /^100(?:644|755) blob ([a-f0-9]+) +([0-9]+)\t(.+)$/.exec(entry);
    if (!match?.[1] || !gitObjectIdPattern.test(match[1]) || !match[3]) continue;
    const [, blob, size, path] = match;
    const bytes = Number(size);
    const localPath = /^(?:src|docs|tests)\/[a-zA-Z0-9._/-]+\.(?:md|mts|mjs|html|css)$/.test(path);
    const acceptanceJson = /^docs\/acceptance\/[a-zA-Z0-9._/-]+\.json$/.test(path);
    if (fileLimit === undefined ? localPath || acceptanceJson : qualitySourcePath(path) && bytes <= fileLimit) {
      // 复核可以读项目文档和较大的源码，编辑仍限于原有 GitHub 可交付文件。
      catalog.set(path, { blob, bytes, editable: localPath && (!github || (deliveryPath.test(path) && bytes <= editLimit)) });
    }
  }
  return catalog;
}

// 同次拆单的格式纠正共享额度。先扣除读入成本，避免并发请求透支或反复读取同一文件。
export function draftSourceReader(workspace: string, revision: string, catalog: ReadonlyMap<string, { bytes: number }>,
  maxFiles: number, maxBytes: number, signal: AbortSignal) {
  const cache = new Map<string, string>();
  let remaining = maxBytes;
  async function read(path: string, cancel: AbortSignal, sent: Set<string>) {
    const active = AbortSignal.any([signal, cancel]);
    active.throwIfAborted();
    const entry = catalog.get(path);
    if (!entry) return "未读取：只能查阅 availableSources 内的确切路径。";
    if (sent.has(path)) return "本会话已读取或已尝试该路径，不重复返回。";
    sent.add(path);
    const prior = cache.get(path);
    if (prior !== undefined) return prior;
    if (cache.size >= maxFiles || entry.bytes > remaining) return "未读取：超出本轮文件或字节预算。";
    cache.set(path, "未读取：无法核实冻结源码。");
    const allowance = remaining;
    remaining -= entry.bytes;
    const files = await qualitySources(workspace, revision, [path], active, allowance);
    active.throwIfAborted();
    const source = files[path];
    if (source === undefined) return "未读取：无法核实冻结源码。";
    const extra = Math.max(0, Buffer.byteLength(source) - entry.bytes);
    if (extra > remaining) return "未读取：超出本轮字节预算。";
    remaining -= extra;
    const result = JSON.stringify({ revision, path, source });
    cache.set(path, result);
    return result;
  }
  // 纠正格式时启动的是新会话，不能假定它看过上次的工具输出。
  return () => {
    const sent = new Set<string>();
    return (path: string, cancel: AbortSignal) => read(path, cancel, sent);
  };
}
