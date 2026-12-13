import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { pathToFileURL } from "node:url";

// Biome JSON 含说明和源码片段；跨隔离边界只输出有限的结构化定位信息。
function biomeDiagnostics(report) {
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

// 只保留最多 16 条定位及统计状态，不保留事件、错误对象或测试输出。
export function createAssertionCollector() {
  const failures = [];
  const observed = { tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
  let summarized = false;
  let invalid = false;
  let failed = false;
  return {
    get failed() { return failed; },
    collect(type, data) {
      // TODO 内的断言失败仍计入待办，不能阻断原生成功回执。
      if (type === "test:fail" && !data.todo) failed = true;
      if (invalid) return;
      if (type === "test:summary" && data.file === undefined) {
        const counts = data.counts;
        if (summarized || data.success !== false || !counts
          || !Object.keys(observed).every(key =>
            Number.isSafeInteger(counts[key]) && counts[key] === observed[key])
          || counts.failed < 1 || counts.cancelled !== 0
          || counts.tests !== counts.passed + counts.failed + counts.skipped + counts.todo + counts.cancelled) {
          invalid = true;
          return;
        }
        summarized = true;
      } else if (type === "test:pass" || type === "test:fail") {
        const details = data.details;
        const error = details?.error;
        if (summarized || !["test", "suite"].includes(details?.type)) {
          invalid = true;
          return;
        }
        // 原生统计包含父测试但不包含套件；每种结果都必须有对应事件。
        if (details.type === "test") {
          const status = data.skip ? "skipped" : data.todo ? "todo" : type === "test:pass" ? "passed" : "failed";
          observed.tests++;
          observed[status]++;
          if (!Number.isSafeInteger(observed.tests)) {
            invalid = true;
            return;
          }
        }
        if (type === "test:pass" || data.todo) return;
        if (data.skip) {
          invalid = true;
          return;
        }
        if (error?.failureType === "subtestsFailed") return;
        const location = details.type === "test" && error?.failureType === "testCodeFailure"
          && error.cause?.code === "ERR_ASSERTION" ? assertionLocation(data.file, error.cause.stack) : undefined;
        if (!location || failures.length >= 16) invalid = true;
        else failures.push(location);
      }
    },
    result() {
      return summarized && !invalid && failures.length > 0 ? failures : null;
    },
  };
}

// 只读取测试运行器的事件，测试打印的 stdout 和 stderr 事件不参与判断。
export default async function* assertionReporter(source) {
  const assertions = createAssertionCollector();
  for await (const { type, data } of source) assertions.collect(type, data);
  yield JSON.stringify(assertions.result());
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
