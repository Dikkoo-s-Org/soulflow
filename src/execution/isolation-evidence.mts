import { gitSha1Pattern } from "../connections/git/object-id.mts";
import { readCodeWorkerConfig } from "../config/runtime.mts";
import { deliveryPath } from "../delivery/plan.mts";

import type { DiagnosticsIncompleteReason, IsolationEvidence } from "../delivery/execution-contracts.mts";

export type { IsolationEvidence } from "../delivery/execution-contracts.mts";

const reasonDescriptions = {
  "count-limit": "诊断条数达到上限",
  "byte-limit": "诊断超过字节预算",
  "outside-scope": "文件不在许可范围",
  "parse-failed": "诊断解析失败",
  "no-location": "没有可披露位置",
} satisfies Record<DiagnosticsIncompleteReason, string>;
const reasonOrder = Object.keys(reasonDescriptions) as DiagnosticsIncompleteReason[];
const diagnosticLimit = 16;

function readIncompleteReasons(value: unknown, diagnostics: unknown, exitCode: unknown): DiagnosticsIncompleteReason[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > reasonOrder.length || new Set(value).size !== value.length) return;
  const reasons = reasonOrder.filter(reason => value.includes(reason));
  if (reasons.length !== value.length) return;
  // 查重报告超限或损坏时整体舍弃。能回读查重位置时，只有范围过滤可以造成缺失。
  if (Array.isArray(diagnostics) && diagnostics.some(line => typeof line === "string" && line.includes(duplicateCode))) {
    return reasons.length === 1 && reasons[0] === "outside-scope" ? reasons : undefined;
  }
  // 查重和全检断言报告都在筛选路径前整份限流，退出码为 1 时可能没有可回读的位置。
  if (reasons.includes("count-limit")) {
    if (diagnostics === undefined) {
      if (exitCode !== 1) return;
    } else if (!Array.isArray(diagnostics) || diagnostics.length !== diagnosticLimit) return;
  }
  return reasons;
}

const assertionCode = "TEST:ERR_ASSERTION";
const duplicateCode = " JSCPD:NEW ";
const duplicatePrefix = "SOUFLOW_JSCPD ";

function duplicatePath(endpoint: unknown): string | undefined {
  if (typeof endpoint !== "string") return;
  const match = /^(src\/(?:[\w-]+\/)*[\w.-]+\.(?:[cm]?[jt]s|[jt]sx)):([1-9]\d*)-([1-9]\d*)$/i.exec(endpoint);
  if (!match?.[1]?.startsWith("src/")
    || !Number.isSafeInteger(Number(match[3])) || Number(match[2]) > Number(match[3])) return;
  return match[1];
}

// 两端是一个不可拆分的诊断。缺失的一侧只能显式标记，不能跨派发补齐。
export function validIsolationDiagnostics(evidence: IsolationEvidence, approvedFiles?: readonly string[]) {
  const lines = evidence.diagnostics ?? [];
  if (!lines.some(line => line.includes(duplicateCode))) return lines.every(line => validDiagnostic(line, approvedFiles));
  return lines.every(line => {
    const endpoints = line.split(duplicateCode);
    if (evidence.step !== "quality" || evidence.outcome !== "exit" || evidence.exitCode !== 1 || endpoints.length !== 2) return false;
    return endpoints.every((endpoint, index) => {
      if (index === 1 && endpoint === "?") return evidence.diagnosticsIncomplete === true;
      const path = duplicatePath(endpoint);
      return !!path && approvedDiagnosticPath(path, approvedFiles);
    });
  });
}

function duplicateDiagnostics(json: string, files: readonly string[], reasons: Set<DiagnosticsIncompleteReason>) {
  if (Buffer.byteLength(json) > 16 * 1024) {
    reasons.add("byte-limit");
    return;
  }
  try {
    const rows: unknown = JSON.parse(json);
    if (!Array.isArray(rows) || !rows.length) { reasons.add("parse-failed"); return; }
    if (rows.length > diagnosticLimit) { reasons.add("count-limit"); return; }
    const lines: string[] = [];
    for (const pair of rows) {
      if (!Array.isArray(pair) || pair.length !== 2) { reasons.add("parse-failed"); return; }
      const visible: string[] = [];
      for (const endpoint of pair) {
        const path = duplicatePath(endpoint);
        if (!path) { reasons.add("parse-failed"); return; }
        if (approvedDiagnosticPath(path, files)) visible.push(endpoint);
        else reasons.add("outside-scope");
      }
      if (visible.length) lines.push(`${visible[0]}${duplicateCode}${visible[1] ?? "?"}`);
    }
    return lines;
  } catch { reasons.add("parse-failed"); return; }
}

const diagnosticCode = /^(src\/[^\s]+|tests\/[^\s]+):(\d+):(\d+) (TS\d{4,5}|BIOME:(?:error|warning|info):lint\/[a-zA-Z0-9/]+|TEST:ERR_ASSERTION)$/;

export function blockingTestDiagnostic(value: string) {
  const match = diagnosticCode.exec(value);
  return match && validDiagnostic(value) && /^tests\/.+\.test\.[cm]?[jt]s$/.test(match[1] ?? "")
    && !value.includes(" BIOME:info:") ? { path: match[1] as string, key: `${match[1]} ${match[4]}` } : undefined;
}

// 结构回读允许省略名单；显式空名单表示本次没有可披露的位置。
function approvedDiagnosticPath(path: string, approvedFiles?: readonly string[]) {
  return deliveryPath.test(path) && (approvedFiles === undefined || approvedFiles.includes(path));
}

function normalizedDiagnostic(value: string) {
  if (value.includes("\n") || value.includes("\r")) return;
  const match = /^((?:src|tests)\/[^\s(]+)\((\d+),(\d+)\): error (TS\d{4,5}):/.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !approvedDiagnosticPath(match[1])) return;
  const line = Number(match[2]);
  const column = Number(match[3]);
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1) return;
  return `${match[1]}:${line}:${column} ${match[4]}`;
}

function validDiagnostic(value: unknown, approvedFiles?: readonly string[]): value is string {
  if (typeof value !== "string" || value.includes("\n") || value.includes("\r")) return false;
  const match = diagnosticCode.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !approvedDiagnosticPath(match[1], approvedFiles)) return false;
  return Number.isSafeInteger(Number(match[2])) && Number(match[2]) > 0
    && Number.isSafeInteger(Number(match[3])) && Number(match[3]) > 0;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function assertionDiagnostics(output: string, approvedFiles: readonly string[], maxBytes: number,
  fullCheckFailures?: number): string[] | DiagnosticsIncompleteReason {
  const fullCheck = fullCheckFailures !== undefined;
  if (Buffer.byteLength(output) > maxBytes) return "byte-limit";
  let rows: unknown;
  try { rows = JSON.parse(output); } catch { return "parse-failed"; }
  if (rows === null || (Array.isArray(rows) && !rows.length)) return "no-location";
  if (!Array.isArray(rows)) return "parse-failed";
  if (rows.length > diagnosticLimit) return "count-limit";
  const diagnostics = new Set<string>();
  for (const row of rows) {
    const location = record(row);
    const { path, line, column } = location;
    if (typeof path !== "string" || typeof line !== "number" || typeof column !== "number"
      || !Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 1
      || (fullCheck && Object.keys(location).length !== 3)) return "parse-failed";
    const diagnostic = `${path}:${line}:${column} ${assertionCode}`;
    if (blockingTestDiagnostic(diagnostic)?.path !== path) return "parse-failed";
    if (!approvedFiles.includes(path)) return "outside-scope";
    // 双端标准全检只运行 tests/**/*.test.mts，不能将其他测试类型归因到这次执行。
    if (fullCheck && !path.endsWith(".test.mts")) return "no-location";
    diagnostics.add(diagnostic);
  }
  // 失败数可能包含父测试，实际断言位置数只能作为下界。
  if (fullCheck && rows.length > fullCheckFailures) return "parse-failed";
  const result = [...diagnostics];
  return Buffer.byteLength(JSON.stringify(result)) <= maxBytes ? result : "byte-limit";
}

export function readAssertionDiagnostics(output: string, approvedFiles: readonly string[],
  maxBytes = readCodeWorkerConfig().diagnosticMaxBytes): string[] | undefined {
  const result = assertionDiagnostics(output, approvedFiles, maxBytes);
  return Array.isArray(result) ? result : undefined;
}

// 主机和设备全检共用同次执行的失败证据，专项检查仍通过原接口取得完整的位置数组。
export function fullCheckAssertionEvidence(stdout: string, stderr: unknown,
  summary: { afterSummary: string; consistent: boolean; failed: number; cancelled: number },
  approvedFiles: readonly string[], maxBytes = readCodeWorkerConfig().diagnosticMaxBytes):
  Pick<IsolationEvidence, "diagnostics" | "diagnosticsIncomplete" | "diagnosticsIncompleteReasons"> {
  const incomplete = (reason: DiagnosticsIncompleteReason) => ({
    diagnosticsIncomplete: true as const, diagnosticsIncompleteReasons: [reason],
  });
  if (!summary.consistent) return incomplete("parse-failed");
  if (summary.cancelled) return incomplete("no-location");
  const prefix = "SOUFLOW_ASSERTIONS ";
  const reports = stdout.match(/^SOUFLOW_ASSERTIONS[^\r\n]*$/gm) ?? [];
  if (typeof stderr === "string" && /^SOUFLOW_ASSERTIONS/m.test(stderr)) return incomplete("parse-failed");
  if (!reports.length) return incomplete("no-location");
  const report = reports[0];
  if (reports.length !== 1 || !report?.startsWith(prefix)
    || summary.afterSummary.trim() !== report.trimEnd()) return incomplete("parse-failed");
  // 整份报告共同证明失败来源，任一位置不可信时都不能交给后续修复流程。
  const result = assertionDiagnostics(report.slice(prefix.length), approvedFiles, maxBytes, summary.failed);
  return Array.isArray(result) ? { diagnostics: result } : incomplete(result);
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
  const { step, outcome, exitCode, diagnostics, diagnosticsIncomplete, diagnosticsIncompleteReasons, reviewCheckout } = record(value);
  const checkout = readReviewCheckout(reviewCheckout);
  const reasons = readIncompleteReasons(diagnosticsIncompleteReasons, diagnostics, exitCode);
  if ((step !== "dependencies" && step !== "quality")
    || (outcome !== "exit" && outcome !== "timeout" && outcome !== "cancelled" && outcome !== "infrastructure")
    || (exitCode !== undefined && (typeof exitCode !== "number" || !Number.isInteger(exitCode) || exitCode < 1 || exitCode > 255))
    || (outcome === "exit" && (exitCode === undefined || exitCode >= 125))
    || (exitCode !== undefined && outcome !== "exit" && outcome !== "infrastructure")
    || (diagnosticsIncomplete !== undefined && diagnosticsIncomplete !== true)
    || (diagnosticsIncompleteReasons !== undefined && (!reasons || diagnosticsIncomplete !== true
      || step !== "quality" || outcome !== "exit"))
    || (reviewCheckout !== undefined && (step !== "quality" || !checkout))
    || (diagnostics !== undefined && (step !== "quality" || outcome !== "exit" || !Array.isArray(diagnostics)
      || diagnostics.length < 1 || diagnostics.length > diagnosticLimit || new Set(diagnostics).size !== diagnostics.length
      || !diagnostics.every(line => typeof line === "string" && Buffer.byteLength(line) <= maxBytes)
      || exitCode === undefined || !validIsolationDiagnostics({ step, outcome, exitCode, diagnostics, ...(diagnosticsIncomplete ? { diagnosticsIncomplete } : {}) })
      || Buffer.byteLength(JSON.stringify(diagnostics)) > maxBytes))) return;
  return { step, outcome, ...(exitCode === undefined ? {} : { exitCode }), ...(diagnostics ? { diagnostics: [...diagnostics] as string[] } : {}),
    ...(diagnosticsIncomplete ? { diagnosticsIncomplete: true } : {}),
    ...(reasons ? { diagnosticsIncompleteReasons: reasons } : {}), ...(checkout ? { reviewCheckout: checkout } : {}) };
}

export function diagnoseIsolationFailure(error: unknown, install: boolean, signal: AbortSignal,
  maxBytes = readCodeWorkerConfig().diagnosticMaxBytes, approvedFiles?: readonly string[]): IsolationEvidence {
  const { code, killed, stdout, stderr } = record(error);
  const step = install ? "dependencies" : "quality";
  if (signal.aborted) return { step, outcome: signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled" };
  const exitCode = typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 255 ? code : undefined;
  if (killed === true || exitCode === undefined || exitCode >= 125) {
    return { step, outcome: "infrastructure", ...(exitCode ? { exitCode } : {}) };
  }
  // 只提取受控的路径、位置和编译器编号，拒绝错误消息、源码行与命令参数。
  const lines = new Set<string>();
  const reasons = new Set<DiagnosticsIncompleteReason>();
  let incomplete = false;
  let duplicates: string | undefined;
  let assertionReport = false;
  let mixedAssertions = false;
  if (!install) for (const output of [stdout, stderr]) {
    if (typeof output !== "string") continue;
    for (const raw of output.split(/\r?\n/)) {
      // 设备在查重失败、尚未运行测试时仍会追加唯一的空断言报告。
      if (raw.startsWith("SOUFLOW_ASSERTIONS")) {
        if (assertionReport || raw !== "SOUFLOW_ASSERTIONS null" || output !== stdout) mixedAssertions = true;
        assertionReport = true;
      }
      if (raw.startsWith("SOUFLOW_JSCPD")) {
        if (duplicates !== undefined || output !== stdout || !raw.startsWith(duplicatePrefix)) {
          reasons.add("parse-failed");
        }
        duplicates = raw.slice(duplicatePrefix.length);
        continue;
      }
      if (raw === "SOUFLOW_DIAGNOSTICS_INCOMPLETE") incomplete = true;
      const text = raw.trim();
      const safe = normalizedDiagnostic(text);
      const structured = raw.startsWith("SOUFLOW_DIAGNOSTIC ") ? raw.slice("SOUFLOW_DIAGNOSTIC ".length) : undefined;
      const selected = safe ?? (structured && validDiagnostic(structured) && !structured.includes(" BIOME:info:")
        && !structured.endsWith(` ${assertionCode}`) ? structured : undefined);
      if (!selected) {
        if (/^error TS\d{4,5}:/.test(text)) reasons.add("no-location");
        else if (structured !== undefined || raw === "SOUFLOW_DIAGNOSTIC" || /^.+(?:\): | - )error TS\d{4,5}:/.test(text)) {
          reasons.add("parse-failed");
        }
        continue;
      }
      // 先确认格式再核对授权，越界项和重复项都不占用诊断预算。
      if (!validDiagnostic(selected, approvedFiles)) { reasons.add("outside-scope"); continue; }
      if (lines.has(selected)) continue;
      const countExceeded = lines.size >= diagnosticLimit;
      const bytesExceeded = Buffer.byteLength(JSON.stringify([...lines, selected])) > maxBytes;
      if (countExceeded) reasons.add("count-limit");
      if (bytesExceeded) reasons.add("byte-limit");
      if (!countExceeded && !bytesExceeded) lines.add(selected);
    }
  }
  if (duplicates !== undefined) {
    if (mixedAssertions || lines.size || exitCode !== 1) reasons.add("parse-failed");
    else if (!reasons.has("parse-failed")) {
      // 已知缺失时仍可判断查重报告是否损坏，但不能用它补充位置。
      const disclose = !incomplete && !reasons.size;
      const report = duplicateDiagnostics(duplicates, approvedFiles ?? [], reasons);
      if (report && Buffer.byteLength(JSON.stringify(report)) > maxBytes) reasons.add("byte-limit");
      else if (disclose && report) for (const line of report) lines.add(line);
    }
  }
  const diagnostics = [...lines];
  const ordered = reasonOrder.filter(reason => reasons.has(reason));
  return { step, outcome: "exit", exitCode, ...(diagnostics.length ? { diagnostics } : {}),
    ...(incomplete || ordered.length ? { diagnosticsIncomplete: true } : {}),
    ...(ordered.length ? { diagnosticsIncompleteReasons: ordered } : {}) };
}

export function describeIsolationEvidence(evidence: IsolationEvidence) {
  const step = evidence.step === "dependencies" ? "安装依赖" : "隔离质量检查";
  const outcome = { exit: "命令失败", timeout: "超时", cancelled: "已取消", infrastructure: "执行环境错误" }[evidence.outcome];
  const reasons = reasonOrder.filter(reason => evidence.diagnosticsIncompleteReasons?.includes(reason));
  return [step, outcome, ...(evidence.exitCode ? [`退出码 ${evidence.exitCode}`] : []),
    ...reasons.map(reason => reasonDescriptions[reason]), ...(evidence.diagnostics ?? [])].join(" · ");
}
