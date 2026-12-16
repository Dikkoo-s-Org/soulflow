import { relative } from "node:path";
import { createAssertionCollector } from "./quality-diagnostics.mjs";

// 使用 Node 事件定位实际运行的叶子测试，测试打印的 stdout 不参与回执。
export default async function* acceptanceReporter(events) {
  const matches = new Map();
  const parents = new Map();
  const results = [];
  const assertions = createAssertionCollector();
  let summary;
  for await (const { type, data } of events) {
    assertions.collect(type, data);
    const location = JSON.stringify([data.file, data.line, data.column, data.nesting]);
    if (type === "test:plan" && data.count > 0 && data.nesting > 0) {
      const parent = JSON.stringify([data.file, data.line, data.column, data.nesting - 1]);
      parents.set(parent, (parents.get(parent) ?? 0) + 1);
    } else if (type === "test:pass" || type === "test:fail") {
      const plans = parents.get(location) ?? 0;
      if (plans === 1) parents.delete(location);
      else if (plans > 1) parents.set(location, plans - 1);
      const { name, details, skip, todo } = data;
      const path = typeof data.file === "string" ? relative(process.cwd(), data.file) : undefined;
      const status = todo !== undefined && todo !== false ? "todo" : skip !== undefined && skip !== false ? "skipped"
        : type === "test:fail" ? "failed" : "passed";
      const kind = details?.type === "suite" ? "suite" : details?.type !== "test" ? undefined
        : plans || name === path || name === data.file || !(data.line > 0) ? "parent" : "leaf";
      results.push({ path, line: data.line ?? 0, column: data.column ?? 0, name, kind, status });
      if (!path || kind !== "leaf" || status !== "passed" || typeof name !== "string" || name.length > 240
        || /[\r\n]/u.test(name) || !/\bAC-\d+\b/.test(name) || matches.size >= 48) continue;
      matches.set(JSON.stringify([path, name]), { path, name });
    } else if (type === "test:summary" && data.file === undefined) {
      // 全局统计包含未标注编号及超过收录上限的测试，不能从叶子记录推算。
      summary = { success: data.success, counts: data.counts };
    }
  }
  yield JSON.stringify(assertions.success
    ? { nodeVersion: process.version, passed: [...matches.values()], ...summary,
      ...(results.some(row => /\[Issue #\d+\]/u.test(row.name)) ? { events: results } : {}) } : assertions.result());
}
