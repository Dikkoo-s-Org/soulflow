import { gitObjectIdPattern } from "../connections/git/object-id.mts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { codeEditFileBytes, qualitySourceFileBytes } from "../config/runtime.mts";
import { qualitySourcePath } from "../connections/git/sources.mts";
import { deliveryPath } from "../delivery/plan.mts";

const exec = promisify(execFile);

export async function evidenceCatalog(workspace: string, revision: string, github = false) {
  const fileLimit = github ? qualitySourceFileBytes() : undefined;
  const entries = (await exec("git", ["-C", workspace, "ls-tree", "-r", "-z", "-l", revision, "--", "docs", "src", "tests"],
    { env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } })).stdout;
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
