import { readRecurringDiagnostics } from "../src/workbench/issue/recurring-diagnostics.mts";

const [, , file, repo] = process.argv;
if (!file || !repo || process.argv.length !== 4) {
  console.error("用法：npm run diagnostics -- <工作台数据库> <owner/repo>");
  process.exitCode = 1;
} else {
  try {
    const report = readRecurringDiagnostics(file, repo);
    if (!report.attempts) throw Error();
    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error("未读到设备记录，请核对数据库、读取权限和工作台登记的仓库名。");
    process.exitCode = 1;
  }
}
