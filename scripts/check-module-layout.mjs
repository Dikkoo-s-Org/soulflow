import { performance } from "node:perf_hooks";
import { inspectLayout } from "./quality/layout/report.mjs";

const args = process.argv.slice(2);
const full = args.includes("--all");
const json = args.includes("--json");
const positional = args.filter(argument => !argument.startsWith("--"));
if (args.some(argument => argument.startsWith("--") && !["--all", "--json"].includes(argument)) ||
    (!full && positional.length !== 1) || positional.length > 1) {
  console.error("用法：node scripts/check-module-layout.mjs <基准提交> [--json] 或 --all [提交] [--json]");
  process.exit(2);
}

try {
  const start = performance.now();
  const report = inspectLayout({ full, revision: positional[0] ?? "HEAD" });
  report.elapsedMs = Math.round(performance.now() - start);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`目录检查：${report.mode}，版本 ${report.revision}；覆盖 ${JSON.stringify(report.coverage)}；${report.findings.length} 条待复核，${report.exceptions.length} 条例外，耗时 ${report.elapsedMs}ms。`);
    for (const finding of [...report.findings, ...report.exceptions]) {
      const evidence = finding.references.map(edge => `${JSON.stringify(edge.from)}:${edge.line} → ${JSON.stringify(edge.to)} (${edge.kind})`).join("、");
      const message = `[${finding.status}/${finding.rule}] ${JSON.stringify(finding.file)} → ${JSON.stringify(finding.suggestion)}；调用方：${finding.callers.map(path => JSON.stringify(path)).join("、") || "未找到静态调用方"}；相关路径：${finding.relatedPaths.map(path => JSON.stringify(path)).join("、") || "无"}；${finding.reason}；引用方向：${evidence || "没有可解析的静态引用"}${finding.exception ? `；保留依据：${finding.exception}` : ""}`;
      console.log(process.env.GITHUB_ACTIONS === "true"
        ? `::notice title=模块目录归属::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`
        : message);
    }
    for (const blindSpot of report.blindSpots) console.log(`需人工复核：${JSON.stringify(blindSpot)}`);
    for (const warning of report.warnings) console.log(`例外记录待复核：${warning}`);
  }
} catch (error) {
  console.error(`目录检查未完成：${error.message}`);
  process.exitCode = 2;
}
