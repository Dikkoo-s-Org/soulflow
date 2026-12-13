import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { pathToFileURL } from "node:url";

// Biome JSON 含说明和源码片段；跨隔离边界只输出有限的结构化定位信息。
export function biomeDiagnostics(report) {
  if (!report || !Array.isArray(report.diagnostics)) return [];
  return report.diagnostics.flatMap(({ category, severity, location }) => {
    if (!/^(lint|suspicious|correctness)\/[a-zA-Z0-9/]+$/.test(category ?? "")
      || !["error", "warning", "info"].includes(severity)
      || !/^(src|tests)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.(?:[cm]?[jt]s|css|html)$/.test(location?.path ?? "")
      || !Number.isSafeInteger(location.start?.line) || location.start.line < 1
      || !Number.isSafeInteger(location.start?.column) || location.start.column < 1) return [];
    return [`${location.path}:${location.start.line}:${location.start.column} BIOME:${severity}:${category}`];
  });
}

function assertionLocation(file, stack) {
  if (typeof file !== "string" || !isAbsolute(file) || typeof stack !== "string") return;
  const path = relative(process.cwd(), file);
  if (!/^tests\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.test\.[cm]?[jt]s$/.test(path)) return;
  const url = pathToFileURL(file).href;
  for (const frame of stack.split(/\r?\n/)) {
    if (!frame.startsWith("    at ")) continue;
    const match = /((?:file:\/\/\/|\/)[^()]+):([1-9]\d*):([1-9]\d*)\)?$/.exec(frame);
    if (!match || (match[1] !== file && match[1] !== url)) continue;
    const line = Number(match[2]);
    const column = Number(match[3]);
    if (Number.isSafeInteger(line) && Number.isSafeInteger(column)) return { path, line, column };
  }
}

// 只读取测试运行器的事件，测试打印的 stdout 和 stderr 事件不参与判断。
export default async function* assertionReporter(source) {
  const failures = [];
  let summarized = false;
  let invalid = false;
  for await (const { type, data } of source) {
    if (type === "test:summary" && data.file === undefined) {
      if (summarized || data.success !== false || !Number.isSafeInteger(data.counts?.failed)
        || data.counts.failed < 1 || data.counts.cancelled !== 0) invalid = true;
      summarized = true;
    } else if (type === "test:fail") {
      const error = data.details?.error;
      if (error?.failureType === "subtestsFailed") continue;
      const location = error?.failureType === "testCodeFailure" && error.cause?.code === "ERR_ASSERTION"
        ? assertionLocation(data.file, error.cause.stack) : undefined;
      if (summarized || data.todo || !location || failures.length >= 16) invalid = true;
      else failures.push(location);
    }
  }
  yield JSON.stringify(summarized && !invalid && failures.length ? failures : null);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const path = process.argv[2];
    if (path && statSync(path).size <= 4 * 1024 * 1024) {
      const report = JSON.parse(readFileSync(path, "utf8"));
      const diagnostics = biomeDiagnostics(report).filter(line => !line.includes(" BIOME:info:"));
      if (!Array.isArray(report.diagnostics) || diagnostics.length > 64
        || diagnostics.length !== report.diagnostics.filter(row => ["error", "warning"].includes(row.severity)).length) {
        process.stdout.write("SOUFLOW_DIAGNOSTICS_INCOMPLETE\n");
      }
      for (const diagnostic of diagnostics.slice(0, 64)) {
        process.stdout.write(`SOUFLOW_DIAGNOSTIC ${diagnostic}\n`);
      }
    } else process.stdout.write("SOUFLOW_DIAGNOSTICS_INCOMPLETE\n");
  } catch { process.stdout.write("SOUFLOW_DIAGNOSTICS_INCOMPLETE\n"); }
}
