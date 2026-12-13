import { relative } from "node:path";
import { createAssertionCollector } from "../quality-diagnostics.mjs";

// 使用 Node 事件定位实际运行的叶子测试，测试打印的 stdout 不参与回执。
export default async function* acceptanceReporter(events) {
  const matches = new Map();
  const parents = new Set();
  const assertions = createAssertionCollector();
  let summary;
  for await (const { type, data } of events) {
    assertions.collect(type, data);
    const location = JSON.stringify([data.file, data.line, data.column, data.nesting]);
    if (type === "test:plan" && data.count > 0 && data.nesting > 0) {
      parents.add(JSON.stringify([data.file, data.line, data.column, data.nesting - 1]));
    } else if (type === "test:pass" || type === "test:fail") {
      const parent = parents.delete(location);
      if (type !== "test:pass" || parent || data.details?.type !== "test" || data.skip || data.todo
        || typeof data.file !== "string" || !(data.line > 0) || typeof data.name !== "string"
        || data.name.length > 240 || !/\bAC-\d+\b/.test(data.name) || matches.size >= 48) continue;
      const path = relative(process.cwd(), data.file);
      matches.set(JSON.stringify([path, data.name]), { path, name: data.name });
    } else if (type === "test:summary" && data.file === undefined) {
      // 全局统计包含未标注编号及超过收录上限的测试，不能从叶子记录推算。
      summary = summary === undefined ? { success: data.success, counts: data.counts } : null;
    }
  }
  yield JSON.stringify(summary?.success === true && !assertions.failed
    ? { nodeVersion: process.version, passed: [...matches.values()], ...summary } : assertions.result());
}
