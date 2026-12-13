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

function assertionLocation(file, cause) {
  if (cause?.name !== "AssertionError" || cause.code !== "ERR_ASSERTION") return;
  const { stack, message } = cause;
  if (typeof file !== "string" || !isAbsolute(file) || typeof stack !== "string") return;
  // 消息可能含有看似合法的栈帧。只解析 Node 序列化的完整消息之后的部分。
  if (typeof message !== "string") return;
  const header = `AssertionError [ERR_ASSERTION]${message ? `: ${message}` : ""}\n`;
  if (!stack.startsWith(header)) return;
  const path = relative(process.cwd(), file);
  if (!/^tests\/(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.test\.[cm]?[jt]s$/.test(path)) return;
  const url = pathToFileURL(file).href;
  for (const frame of stack.slice(header.length).split(/\r?\n/)) {
    if (!frame.startsWith("    at ")) continue;
    const match = /((?:file:\/\/\/|\/)[^()]+):([1-9]\d*):([1-9]\d*)\)?$/.exec(frame);
    if (!match || (match[1] !== file && match[1] !== url)) continue;
    const line = Number(match[2]);
    const column = Number(match[3]);
    if (Number.isSafeInteger(line) && Number.isSafeInteger(column)) return { path, line, column };
  }
}

// Node 按子测试先于父测试的顺序报告结果。同层失败的兄弟节点共用一个待核对的父级。
function matchFailedSubtests(pending, type, data) {
  const { nesting, file } = data;
  const parentFailure = type === "test:fail" && data.details.error?.failureType === "subtestsFailed";
  if (parentFailure !== pending.has(nesting)) return false;
  for (const [level, source] of pending) {
    if (level > nesting || source !== file) return false;
  }
  pending.delete(nesting);
  if (type === "test:fail" && !data.skip && !data.todo && nesting > 0) pending.set(nesting - 1, file);
  return true;
}

// 只保留最多 16 条定位及统计状态，不保留事件、错误对象或测试输出。
export function createAssertionCollector() {
  const failures = [];
  const pending = new Map();
  const observed = { tests: 0, passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, suites: 0, topLevel: 0 };
  let ambiguous = false;
  let summarized = false;
  let invalid = false;
  return {
    get success() { return summarized && !invalid && observed.failed === 0; },
    collect(type, data) {
      if (invalid) return;
      // Node 22 把测试结束后的异常挂在文件起点，不追加失败计数。
      // 与同位置的普通诊断无法区分时，保留原失败，不推断为纯断言。
      if (type === "test:diagnostic" && data.nesting === 0 && data.file && data.line === 1 && data.column === 1) {
        ambiguous = true;
      } else if (type === "test:summary" && data.file === undefined) {
        const counts = data.counts;
        if (summarized || pending.size || data.success !== (observed.failed === 0) || !counts
          || !Object.keys(observed).every(key =>
            Number.isSafeInteger(counts[key]) && counts[key] === observed[key])) {
          invalid = true;
          return;
        }
        summarized = true;
      } else if (type === "test:pass" || type === "test:fail") {
        const details = data.details;
        const error = details?.error;
        if (summarized || !["test", "suite"].includes(details?.type)
          || !Number.isSafeInteger(data.nesting) || data.nesting < 0
          || !matchFailedSubtests(pending, type, data)) {
          invalid = true;
          return;
        }
        // 顶层数量包含套件，测试数量包含父测试但不包含套件。
        if (data.nesting === 0) observed.topLevel++;
        if (details.type === "suite") observed.suites++;
        else {
          const status = data.skip ? "skipped" : data.todo ? "todo" : type === "test:pass" ? "passed" : "failed";
          observed.tests++;
          observed[status]++;
        }
        if (type === "test:pass") return;
        // 跳过或待办后抛错不影响成功回执，与真实失败并存时不能认定为纯断言。
        if (data.skip || data.todo) {
          ambiguous = true;
          return;
        }
        if (error?.failureType === "subtestsFailed") return;
        const location = details.type === "test" && error?.failureType === "testCodeFailure"
          ? assertionLocation(data.file, error.cause) : undefined;
        if (!location || failures.length >= 16) invalid = true;
        else failures.push(location);
      }
    },
    result() {
      return summarized && !invalid && !ambiguous && observed.failed > 0 && failures.length > 0 ? failures : null;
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
