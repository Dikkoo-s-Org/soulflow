import { gitFileMode } from "../connections/git/file-mode.mts";
import { sha256Hex } from "../integrity/sha256.mts";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { codeEditFileBytes, codeEditFileHardLimit } from "../config/runtime.mts";
import { assertNewFileAvailable, newFileMode, writeNewFile } from "./create-file-path.mts";

import type { PatchIssue } from "../delivery/candidate-evidence.mts";

export type { PatchIssue } from "../delivery/candidate-evidence.mts";
import { deliveryPlanMaxFiles } from "../delivery/plan.mts";
export { deliveryPath } from "../delivery/plan.mts";

const exec = promisify(execFile);
// 替换次数与最终涉及的文件数分别计量，避免把多处修改误当成文件授权。
export const maxEdits = 128;
const maxPatchBytes = 160_000;
// JSON 同时携带替换前后文本和转义，按独立的传输体积限制接收。
export const maxCodeProposalBytes = 320_000;

// Git 对普通文件只追踪可执行位，回放重建文件时其他权限位可随 umask 变化。
type PatchFile = { path: string; before: string; after: string; mode: number; created?: true };
export type LocalCodePatch = { patchSha256: string; changes: PatchFile[] };
type PatchRejectionReason = "format" | "scope" | "redacted" | "match" | "size" | "empty" | "apply";
export class PatchRejection extends Error {
  readonly reason: PatchRejectionReason;
  readonly issue: PatchIssue;
  constructor(reason: PatchRejectionReason, issue: PatchIssue, message: string) {
    super(message);
    this.reason = reason;
    this.issue = issue;
  }
}

export const codeResultSchema = {
  type: "object", additionalProperties: false, required: ["report", "edits"], properties: {
    report: { type: "string" }, edits: { type: "array", minItems: 1, maxItems: maxEdits, items: {
      type: "object", additionalProperties: false, required: ["path", "before", "after"], properties: {
        path: { type: "string" }, before: { type: "string" }, after: { type: "string" },
      },
    } },
  },
};

function checkOutputSize(output: string) {
  if (Buffer.byteLength(output) > maxCodeProposalBytes) {
    throw new PatchRejection("size", { code: "output-too-large" }, "补丁回复超过接收容量。");
  }
}

function codeEdits(output: string | undefined, sources: EditableSources, creation?: ReadonlySet<string>) {
  if (!output?.trim()) throw new PatchRejection("format", { code: "output-missing" }, "未收到结构化补丁。");
  checkOutputSize(output);
  // 仅解开完整的单个 JSON 代码块，禁止从任意说明文字提取局部补丁。
  const fenced = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]+)\r?\n```[ \t]*\s*$/i.exec(output);
  let parsed: unknown;
  try { parsed = JSON.parse(fenced?.[1] ?? output); }
  catch { throw new PatchRejection("format", { code: "json" }, "补丁回复不是有效 JSON。"); }
  if (parsed && typeof parsed === "object" && "edits" in parsed) checkEditScope(sources, parsed.edits, creation);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length !== 2
    || !("report" in parsed) || typeof parsed.report !== "string" || !("edits" in parsed)) {
    throw new PatchRejection("format", { code: "envelope" }, "补丁需要 report 和 edits 两个字段。");
  }
  return parsed.edits;
}

export async function readEditableFile(workspace: string, path: string) {
  const root = await realpath(workspace);
  const file = join(root, path);
  const info = await lstat(file);
  // 只允许批准的快照普通文件。路径内的链接也可能把写入导向其他工作区。
  if (!info.isFile() || info.size > codeEditFileBytes() || relative(root, await realpath(file)) !== path) {
    throw Error("编辑目标必须是工作目录内的普通文本文件。");
  }
  const bytes = await readFile(file);
  const content = bytes.toString("utf8");
  if (content.includes("\0") || !bytes.equals(Buffer.from(content))) throw Error("编辑目标必须是 UTF-8 文本。");
  return { content, mode: info.mode & 0o777 };
}

type EditableSources = ReadonlyMap<string, Awaited<ReturnType<typeof readEditableFile>>>;

export async function readEditableFiles(workspace: string, paths: readonly string[]) {
  const sources = new Map<string, Awaited<ReturnType<typeof readEditableFile>>>();
  let remaining = codeEditFileHardLimit;
  for (const path of new Set(paths)) {
    const file = await readEditableFile(workspace, path);
    remaining -= Buffer.byteLength(file.content);
    if (remaining < 0) throw Error("批准编辑的文件合计超过源码传输容量。");
    sources.set(path, file);
  }
  return sources;
}

function checkEditScope(sources: EditableSources, edits: unknown, creation?: ReadonlySet<string>) {
  if (!Array.isArray(edits)) return;
  // 先扫描完整提案，确保前面的可纠正错误不会掩盖后面的暂停条件。
  for (const [index, edit] of edits.entries()) {
    const ordinal = index + 1;
    if (!edit || typeof edit !== "object") continue;
    if (typeof edit.path === "string" && !sources.has(edit.path) && !creation?.has(edit.path)) {
      throw new PatchRejection("scope", { code: "unauthorized-file", edit: ordinal }, "改动包含未获批准的文件。");
    }
    if ([edit.before, edit.after].some(value => typeof value === "string" && /\[已隐藏(?:凭据|私钥)\]/.test(value))) {
      throw new PatchRejection("redacted", { code: "redaction-marker", edit: ordinal }, "改动涉及已脱敏内容，请缩小编辑范围。");
    }
  }
}

function locateReplacement(content: string, before: string) {
  const start = content.indexOf(before);
  if (start < 0) return "anchor-missing";
  if (content.indexOf(before, start + 1) >= 0) return "anchor-ambiguous";
  return start;
}

function checkEdits(sources: EditableSources, edits: unknown, strict = false, creation?: ReadonlySet<string>) {
  if (!Array.isArray(edits) || !edits.length || edits.length > maxEdits) {
    throw new PatchRejection("format", { code: "edit-count", ...(Array.isArray(edits) ? { count: edits.length } : {}) }, "未收到有效的代码改动。");
  }
  const proposed = new Map<string, string>();
  for (const [index, edit] of edits.entries()) {
    const ordinal = index + 1;
    if (!edit || typeof edit !== "object" || Array.isArray(edit) || (strict && Object.keys(edit).length !== 3)) {
      throw new PatchRejection("format", { code: "edit-fields", edit: ordinal }, "改动包含无效替换。");
    }
    const { path, before, after } = edit;
    if (typeof path !== "string" || typeof before !== "string" || typeof after !== "string" || after.includes("\0")
      || (!strict && before === after)) {
      throw new PatchRejection("format", { code: "edit-fields", edit: ordinal }, "改动包含无效替换。");
    }
    const source = sources.get(path);
    if (!source && creation?.has(path)) {
      if (before !== "" || proposed.has(path) || !after.trim() || Buffer.from(after).toString("utf8") !== after
        || Buffer.byteLength(after) > codeEditFileBytes()) {
        throw new PatchRejection("format", { code: "edit-fields", edit: ordinal }, "新建文件须用空 before 提交一次完整的 UTF-8 正文。");
      }
      proposed.set(path, after);
      continue;
    }
    if (!before) throw new PatchRejection("format", { code: "edit-fields", edit: ordinal }, "改动包含无效替换。");
    if (!source) throw new PatchRejection("scope", { code: "unauthorized-file", edit: ordinal }, "改动包含未获批准的文件。");
    const previous = proposed.get(path) ?? source.content;
    const start = locateReplacement(previous, before);
    if (typeof start !== "number") throw new PatchRejection("match", { code: start, edit: ordinal }, "改动的原文无法唯一匹配，未应用替换。");
    // 无效果的替换须先经过相同范围和锚点检查，丢弃后不会改变源码。
    if (before === after) continue;
    const next = previous.slice(0, start) + after + previous.slice(start + before.length);
    if (!next.trim()) {
      throw new PatchRejection("size", { code: "file-size", edit: ordinal, fileState: "empty" }, "改动后的文件为空。");
    }
    const bytes = Buffer.byteLength(next, "utf8");
    const limitBytes = codeEditFileBytes();
    if (bytes > limitBytes) {
      throw new PatchRejection("size", { code: "file-size", edit: ordinal, bytes, limitBytes }, "改动后的文件超过容量。");
    }
    proposed.set(path, next);
  }
  for (const [path, content] of proposed) {
    if (content === sources.get(path)?.content) proposed.delete(path);
  }
  if (creation && [...creation].some(path => !proposed.has(path))) {
    throw new PatchRejection("format", { code: "edit-fields" }, "补丁缺少已批准的新建文件。");
  }
  if (!proposed.size) throw new PatchRejection("empty", { code: "no-change" }, "未收到实际代码差异。");
  if (proposed.size > deliveryPlanMaxFiles) {
    throw new PatchRejection("size", { code: "edit-count", count: proposed.size }, "改动涉及的文件超过容量。");
  }
  return proposed;
}

// 每个文件只产生一次替换。先去掉相同两端，遇到插入或重叠锚点时成倍扩展上下文。
function replacement(path: string, original: string, revised: string) {
  const limit = Math.min(original.length, revised.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < limit && original[prefix] === revised[prefix]) prefix++;
  while (suffix < limit - prefix && original.at(-1 - suffix) === revised.at(-1 - suffix)) suffix++;
  for (let padding = 0; padding < original.length; padding = padding ? padding * 2 : 1) {
    let start = Math.max(0, prefix - padding);
    let tail = Math.max(0, suffix - padding);
    // 两端可能分别落在代理对中间。只向外移动被截断的一端，避免同时扩张又切断另一端。
    if ((original.codePointAt(start - 1) ?? 0) > 0xffff) start--;
    if ((original.codePointAt(original.length - tail - 1) ?? 0) > 0xffff) tail--;
    if (!start && !tail) break;
    const before = original.slice(start, original.length - tail);
    if (!before || locateReplacement(original, before) !== start) continue;
    return { path, before, after: revised.slice(start, revised.length - tail) };
  }
  return { path, before: original, after: revised };
}

export async function prepareWorkspaceChanges(target: string, sources: EditableSources, changes: ReadonlyMap<string, string>) {
  const files = [...changes].map(([path, after]) => ({ path, before: sources.get(path)?.content ?? "", after }));
  // 脱敏标记可能在未变的部分。先核对整份副本，再为已有的主机协议压缩。
  checkEditScope(sources, files);
  const edits = files.map(({ path, before, after }) => replacement(path, before, after));
  const output = JSON.stringify({ report: "原生 Codex 隔离工作区变更，测试结果以独立检查为准。", edits });
  checkOutputSize(output);
  const proposed = checkEdits(sources, edits, true);
  for (const [path, content] of changes) {
    if (proposed.get(path) !== content) throw Error("传输改动与工作区副本不一致。");
  }
  return { output, checked: await buildCodePatch(target, sources, proposed) };
}

export async function verifyCodeProposal(target: string, sources: EditableSources, output: string | undefined,
  creation?: ReadonlySet<string>, baseline?: EditableSources) {
  const proposed = checkEdits(sources, codeEdits(output, sources, creation), true, creation);
  if (!baseline) return buildCodePatch(target, sources, proposed);
  // 续修只在候选上匹配锚点，归档及落盘始终相对原始检出，保留本轮未触及的改动。
  const combined = new Map<string, string>();
  for (const [path, source] of sources) {
    const content = proposed.get(path) ?? source.content;
    if (content !== baseline.get(path)?.content) combined.set(path, content);
  }
  if (!combined.size) throw new PatchRejection("empty", { code: "no-change" }, "续修没有留下实际差异。");
  if (combined.size > deliveryPlanMaxFiles) throw new PatchRejection("size", { code: "edit-count", count: combined.size }, "续修合并后的文件过多。");
  return buildCodePatch(target, baseline, combined);
}

export async function prepareCodeProposal(target: string, sources: EditableSources,
  generate: (issue?: PatchIssue) => Promise<string | undefined>, repairing?: (issue: PatchIssue) => void,
  creation?: ReadonlySet<string>, baseline?: EditableSources) {
  const check = async (issue?: PatchIssue) => verifyCodeProposal(target, sources, await generate(issue), creation, baseline);
  try { return await check(); }
  catch (error) {
    if (!(error instanceof PatchRejection) || error.reason === "scope" || error.reason === "redacted") throw error;
    repairing?.(error.issue);
    return check(error.issue);
  }
}

export async function applyLocalCodeChanges(target: string, workspace: string, sources: EditableSources, edits: unknown) {
  checkEditScope(sources, edits);
  const checked = await buildCodePatch(target, sources, checkEdits(sources, edits));
  return applyCheckedCodeChanges(target, workspace, sources, checked);
}

async function buildCodePatch(target: string, sources: EditableSources, proposed: ReadonlyMap<string, string>) {
  const files = [...proposed.keys()].sort();
  const changes: PatchFile[] = [];
  // 先在隔离目录生成最终差异并核对实际大小。纠正前不写入执行工作区。
  const directory = await mkdtemp(join(target, "patch-"));
  try {
    await mkdir(join(directory, "before"));
    await mkdir(join(directory, "after"));
    for (const path of files) {
      const original = sources.get(path);
      const revised = proposed.get(path);
      if (revised === undefined) throw Error("未找到待归档的改动。");
      const mode = original?.mode ?? newFileMode;
      changes.push({ path, before: sha256Hex(original?.content ?? ""), after: sha256Hex(revised),
        mode: gitFileMode(mode), ...(!original ? { created: true as const } : {}) });
      for (const [side, content] of [["before", original?.content], ["after", revised]] as const) {
        if (content === undefined) continue;
        const file = join(directory, side, path);
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(file, content, { flag: "wx", mode });
      }
    }
    const patch = await exec("git", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--binary",
      "--src-prefix=a/", "--dst-prefix=b/", "--", "before", "after"], { cwd: directory, maxBuffer: maxPatchBytes })
      .then(({ stdout }) => stdout, error => {
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          throw new PatchRejection("size", { code: "patch-size" }, "补丁差异超过归档容量。");
        }
        if (error.code === 1 && typeof error.stdout === "string" && error.stdout.startsWith("diff --git ")) return error.stdout as string;
        throw error;
      });
    if (Buffer.byteLength(patch) > maxPatchBytes) throw new PatchRejection("size", { code: "patch-size" }, "补丁差异超过归档容量。");
    return { proposed, files, patch, changes };
  } finally { await rm(directory, { recursive: true }); }
}

export async function applyCheckedCodeChanges(target: string, workspace: string, sources: EditableSources, checked: Awaited<ReturnType<typeof buildCodePatch>>) {
  const { files, proposed, patch, changes } = checked;
  for (const { path, created } of changes) {
    if (created) {
      await assertNewFileAvailable(workspace, path);
      continue;
    }
    const current = await readEditableFile(workspace, path);
    if (current.content !== sources.get(path)?.content) {
      throw new PatchRejection("apply", { code: "workspace-changed" }, "工作区内容在执行期间发生变化。");
    }
  }
  for (const { path, created } of changes) {
    const content = proposed.get(path) ?? "";
    if (created) await writeNewFile(workspace, path, content);
    else await writeFile(join(workspace, path), content);
  }
  const patchPath = join(target, "changes.patch");
  await writeFile(patchPath, patch, { flag: "wx", mode: 0o600 });
  return { files, patchPath, patchSha256: sha256Hex(patch), changes };
}

export async function readLocalCodePatch(patchPath: string, sha256: string) {
  const handle = await open(patchPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const patch = await (async () => {
    try {
      if (!(await handle.stat()).isFile()) throw Error("补丁必须是普通文件。");
      const bytes = Buffer.alloc(maxPatchBytes + 1);
      const { bytesRead } = await handle.read({ buffer: bytes });
      return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  })();
  if (patch.length > maxPatchBytes || sha256Hex(patch) !== sha256) throw Error("补丁版本已变化。");
  return patch;
}

export async function replayLocalCodePatch(workspace: string, patchPath: string, approved: LocalCodePatch) {
  const patch = await readLocalCodePatch(patchPath, approved.patchSha256);
  async function verify(side: "before" | "after") {
    for (const change of approved.changes) {
      const actual = await readEditableFile(workspace, change.path);
      if (change.mode !== gitFileMode(actual.mode) || change[side] !== sha256Hex(actual.content)) throw Error("补丁文件版本不匹配。");
    }
  }
  await verify("before");
  // Git 只接收刚校验过的字节，避免再次读取可能已更换的文件。
  // 持久化工作区可能位于源仓库目录内，补丁只以本次解包目录为根。
  const ceiling = dirname(await realpath(workspace));
  await new Promise<void>((resolve, reject) => {
    const child = execFile("git", ["apply", "--whitespace=nowarn", "-p2", "-"], {
      cwd: workspace, env: { ...process.env, GIT_CEILING_DIRECTORIES: ceiling },
    }, error => {
      if (error) reject(error);
      else resolve();
    });
    child.stdin?.on("error", reject);
    child.stdin?.end(patch);
  });
  await verify("after");
}
