import type { PatchDiagnostic, PatchIssue } from "../delivery/candidate-evidence.mts";
import { codeEditFileHardLimit } from "../config/runtime.mts";
import { maxCodeProposalBytes, PatchRejection } from "./local-code-changes.mts";

export type { PatchDiagnostic } from "../delivery/candidate-evidence.mts";
const codes: Record<PatchIssue["code"], string> = {
  "output-missing": "没有结构化回复", "output-too-large": "回复超过容量", json: "JSON 格式无效",
  envelope: "回复字段无效", "edit-count": "替换数量无效", "edit-fields": "替换字段无效",
  "unauthorized-file": "包含未授权文件", "redaction-marker": "涉及脱敏内容", "anchor-missing": "原文未匹配",
  "anchor-ambiguous": "原文匹配多处", "file-size": "文件为空或超过容量", "patch-size": "补丁超过容量",
  "no-change": "没有实际差异", "workspace-changed": "应用前工作区已变化", "apply-failed": "补丁应用失败",
  "prepare-failed": "补丁准备失败",
};

function validDiagnosticNumber(value: unknown, min = 0, max = maxCodeProposalBytes): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function readPatchDiagnostics(value: unknown): PatchDiagnostic[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return;
  const parsed: PatchDiagnostic[] = [];
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const { code, attempt, edit, count, bytes, limitBytes, fileState } = item;
    if (typeof code !== "string" || !Object.hasOwn(codes, code) || attempt !== index + 1
      || Object.keys(item).some(key => !["code", "attempt", "edit", "count", "bytes", "limitBytes", "fileState"].includes(key))
      || (edit !== undefined && !validDiagnosticNumber(edit, 1))
      || (count !== undefined && !validDiagnosticNumber(count))) return;
    if (fileState !== undefined && (code !== "file-size" || fileState !== "empty"
      || bytes !== undefined || limitBytes !== undefined)) return;
    // 设备上报执行时的容量，按协议硬上限校验，避免读取端配置变化影响历史回执。
    if (limitBytes !== undefined) {
      if (code !== "file-size" || !validDiagnosticNumber(limitBytes, 1, codeEditFileHardLimit)
        || !validDiagnosticNumber(bytes, limitBytes + 1, limitBytes + maxCodeProposalBytes)) return;
    } else if (bytes !== undefined && !validDiagnosticNumber(bytes)) return;
    parsed.push({ code: code as PatchIssue["code"], attempt: attempt as 1 | 2,
      ...(edit === undefined ? {} : { edit }), ...(count === undefined ? {} : { count }),
      ...(bytes === undefined ? {} : { bytes }), ...(limitBytes === undefined ? {} : { limitBytes }),
      ...(fileState === undefined ? {} : { fileState }) });
  }
  return parsed;
}

// 仅允许固定分类和数字进入设备回执；子进程异常可能携带源码、路径或凭据。
export function patchFailureDiagnostic(error: unknown, attempt: 1 | 2, applying: boolean): PatchDiagnostic {
  const issue = error instanceof PatchRejection ? error.issue : { code: applying ? "apply-failed" : "prepare-failed" } as const;
  return { ...issue, attempt };
}

export function createPatchOutputGuard() {
  let overflow = false;
  return {
    observe(bytes: number | undefined) { overflow = bytes !== undefined; },
    read(output: string | undefined) {
      if (overflow) throw new PatchRejection("size", { code: "output-too-large" }, "补丁回复超过接收容量。");
      return output;
    },
  };
}

function describePatchIssue(item: PatchIssue) {
  const fields = [item.code,
    ...(item.edit === undefined ? [] : [`第 ${item.edit} 项替换`]),
    ...(item.count === undefined ? [] : [`${item.count} 项`])];
  if (item.bytes !== undefined && item.limitBytes !== undefined) {
    return [...fields, "文件超过容量", `实际 ${item.bytes} 字节`, `上限 ${item.limitBytes} 字节`].join(" · ");
  }
  const reason = item.fileState === "empty" ? "文件为空" : codes[item.code];
  return [reason, ...fields, ...(item.bytes === undefined ? [] : [`${item.bytes} 字节`])].join(" · ");
}

export function describeLegacyFileSize(issue: PatchIssue | undefined) {
  if (issue?.code !== "file-size") return;
  return describePatchIssue({ code: issue.code, ...(validDiagnosticNumber(issue.edit, 1) ? { edit: issue.edit } : {}) });
}

export function describePatchDiagnostics(diagnostics: readonly PatchDiagnostic[]) {
  return diagnostics.map(item => [item.attempt === 1 ? "首次补丁" : "自动修正补丁", describePatchIssue(item)].join(" · ")).join("；");
}
