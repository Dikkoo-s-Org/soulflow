import { gitSha1Pattern } from "../connections/git/object-id.mts";
import { readCodeWorkerConfig } from "../config/runtime.mts";
import { deliveryPath } from "../delivery/plan.mts";

import type { IsolationEvidence } from "../delivery/execution-contracts.mts";

export type { IsolationEvidence } from "../delivery/execution-contracts.mts";

const assertionCode = "TEST:ERR_ASSERTION";
const diagnosticCode = /^(src\/[^\s]+|tests\/[^\s]+):(\d+):(\d+) (TS\d{4,5}|BIOME:(?:error|warning|info):lint\/[a-zA-Z0-9/]+|TEST:ERR_ASSERTION)$/;

export function blockingTestDiagnostic(value: string) {
  const match = diagnosticCode.exec(value);
  return match && validDiagnostic(value) && /^tests\/.+\.test\.[cm]?[jt]s$/.test(match[1] ?? "")
    && !value.includes(" BIOME:info:") ? { path: match[1] as string, key: `${match[1]} ${match[4]}` } : undefined;
}

function normalizedDiagnostic(value: string) {
  if (value.includes("\n") || value.includes("\r")) return;
  const match = /^((?:src|tests)\/[^\s(]+)\((\d+),(\d+)\): error (TS\d{4,5}):/.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !deliveryPath.test(match[1])) return;
  const line = Number(match[2]);
  const column = Number(match[3]);
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) return;
  return `${match[1]}:${line}:${column} ${match[4]}`;
}

function validDiagnostic(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\n") || value.includes("\r")) return false;
  const match = diagnosticCode.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !deliveryPath.test(match[1])) return false;
  return Number.isSafeInteger(Number(match[2])) && Number(match[2]) > 0
    && Number.isSafeInteger(Number(match[3])) && Number(match[3]) > 0;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function readAssertionDiagnostics(output: string, approvedFiles: readonly string[],
  maxBytes = readCodeWorkerConfig().diagnosticMaxBytes): string[] | undefined {
  if (Buffer.byteLength(output) > maxBytes) return;
  let rows: unknown;
  try { rows = JSON.parse(output); } catch { return; }
  if (!Array.isArray(rows) || !rows.length || rows.length > 16) return;
  const diagnostics = new Set<string>();
  for (const row of rows) {
    const { path, line, column } = record(row);
    if (typeof path !== "string" || !approvedFiles.includes(path)
      || typeof line !== "number" || typeof column !== "number"
      || !Number.isSafeInteger(line) || !Number.isSafeInteger(column)) return;
    const diagnostic = `${path}:${line}:${column} ${assertionCode}`;
    if (blockingTestDiagnostic(diagnostic)?.path !== path) return;
    diagnostics.add(diagnostic);
  }
  const result = [...diagnostics];
  if (Buffer.byteLength(JSON.stringify(result)) <= maxBytes) return result;
}

function readReviewCheckout(value: unknown): IsolationEvidence["reviewCheckout"] {
  const { head, base, tree, integrationRevision, candidateHead } = record(value);
  const sha = (value: unknown): value is string => typeof value === "string" && gitSha1Pattern.test(value);
  if (!sha(head) || !sha(tree) || typeof base !== "string" || !base || base.length > 255 || /\s/.test(base)
    || (integrationRevision !== undefined && !sha(integrationRevision))
    || (candidateHead !== undefined && (!sha(candidateHead) || integrationRevision === undefined))) return;
  return { head, base, tree, ...(integrationRevision === undefined ? {} : { integrationRevision }),
    ...(candidateHead === undefined ? {} : { candidateHead }) };
}

export function readIsolationEvidence(value: unknown, maxBytes = readCodeWorkerConfig().diagnosticMaxBytes): IsolationEvidence | undefined {
  const { step, outcome, exitCode, diagnostics, diagnosticsIncomplete, reviewCheckout } = record(value);
  const checkout = readReviewCheckout(reviewCheckout);
  if ((step !== "dependencies" && step !== "quality")
    || (outcome !== "exit" && outcome !== "timeout" && outcome !== "cancelled" && outcome !== "infrastructure")
    || (exitCode !== undefined && (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 1 || exitCode > 255))
    || (outcome === "exit" && (exitCode === undefined || exitCode >= 125))
    || (exitCode !== undefined && outcome !== "exit" && outcome !== "infrastructure")
    || (diagnosticsIncomplete !== undefined && diagnosticsIncomplete !== true)
    || (reviewCheckout !== undefined && (step !== "quality" || !checkout))
    || (diagnostics !== undefined && (step !== "quality" || outcome !== "exit" || !Array.isArray(diagnostics)
      || diagnostics.length < 1 || diagnostics.length > 16 || new Set(diagnostics).size !== diagnostics.length
      || !diagnostics.every(line => typeof line === "string" && Buffer.byteLength(line) <= maxBytes && validDiagnostic(line))
      || Buffer.byteLength(JSON.stringify(diagnostics)) > maxBytes))) return;
  return { step, outcome, ...(exitCode === undefined ? {} : { exitCode }), ...(diagnostics ? { diagnostics: [...diagnostics] as string[] } : {}),
    ...(diagnosticsIncomplete ? { diagnosticsIncomplete: true } : {}), ...(checkout ? { reviewCheckout: checkout } : {}) };
}

export function diagnoseIsolationFailure(error: unknown, install: boolean, signal: AbortSignal,
  maxBytes = readCodeWorkerConfig().diagnosticMaxBytes): IsolationEvidence {
  const { code, killed, stdout, stderr } = record(error);
  const step = install ? "dependencies" : "quality";
  if (signal.aborted) return { step, outcome: signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled" };
  const exitCode = typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 255 ? code : undefined;
  if (killed === true || exitCode === undefined || exitCode >= 125) {
    return { step, outcome: "infrastructure", ...(exitCode ? { exitCode } : {}) };
  }
  // 只提取受控的路径、位置和编译器编号，拒绝错误消息、源码行与命令参数。
  const lines = new Set<string>();
  let incomplete = false;
  if (!install) for (const output of [stdout, stderr]) {
    if (typeof output !== "string") continue;
    for (const raw of output.split(/\r?\n/)) {
      if (raw === "SOUFLOW_DIAGNOSTICS_INCOMPLETE") incomplete = true;
      const text = raw.trim();
      const safe = normalizedDiagnostic(text);
      const structured = raw.startsWith("SOUFLOW_DIAGNOSTIC ") ? raw.slice("SOUFLOW_DIAGNOSTIC ".length) : undefined;
      const selected = safe ?? (structured && validDiagnostic(structured) && !structured.includes(" BIOME:info:")
        && !structured.endsWith(` ${assertionCode}`) ? structured : undefined);
      if (!selected) {
        // 全局类型错误和无法安全定位的诊断仍会影响检查结论。
        if (structured !== undefined || /^(?:.+(?:\): | - ))?error TS\d{4,5}:/.test(text)) incomplete = true;
        continue;
      }
      if (lines.has(selected)) continue;
      if (lines.size >= 16 || Buffer.byteLength(JSON.stringify([...lines, selected])) > maxBytes) { incomplete = true; continue; }
      lines.add(selected);
    }
  }
  const diagnostics = [...lines];
  return { step, outcome: "exit", exitCode, ...(diagnostics.length ? { diagnostics } : {}), ...(incomplete ? { diagnosticsIncomplete: true } : {}) };
}

export function describeIsolationEvidence(evidence: IsolationEvidence) {
  const step = evidence.step === "dependencies" ? "安装依赖" : "隔离质量检查";
  const outcome = { exit: "命令失败", timeout: "超时", cancelled: "已取消", infrastructure: "执行环境错误" }[evidence.outcome];
  return [step, outcome, ...(evidence.exitCode ? [`退出码 ${evidence.exitCode}`] : []), ...(evidence.diagnostics ?? [])].join(" · ");
}
