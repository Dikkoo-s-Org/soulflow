import { scrubAuditText } from "../../audit/redaction.mts";
import { fullCheckFields, readFocusedCounts, readFocusedRun, readFullCheckCounts, type DeliveryValidation,
  type FullCheckCounts } from "../../delivery/validation.mts";

export function readFocusedTests(output: string, testFiles: readonly string[]):
  Pick<DeliveryValidation, "passed" | "nodeVersion" | "focusedCounts" | "focusedRun"> {
  let report: {
    nodeVersion?: unknown;
    passed?: unknown;
    success?: unknown;
    events?: unknown;
    counts?: { tests?: unknown; cancelled?: unknown; suites?: unknown };
  } | null;
  try { report = JSON.parse(output); } catch { return { passed: [] }; }
  const rows = report?.passed;
  const nodeVersion = report?.nodeVersion;
  if (!report || !Array.isArray(rows) || rows.length > 48 || typeof nodeVersion !== "string" || !/^v\d+\.\d+\.\d+$/.test(nodeVersion)) {
    return { passed: [] };
  }
  const tests = new Map<string, DeliveryValidation["passed"][number]>();
  for (const row of rows) {
    const { path, name } = row ?? {};
    if (typeof path !== "string" || !testFiles.includes(path) || typeof name !== "string"
      || !name.trim() || name.length > 240 || /[\r\n]/.test(name) || !/\bAC-\d+\b/.test(name)) return { passed: [] };
    const safe = scrubAuditText(name);
    tests.set(JSON.stringify([path, safe]), { path, name: safe });
  }
  const passed = [...tests.values()];
  const keys = Object.keys(report);
  // 旧报告只有版本和逐条记录。新报告缺失任一汇总字段时不得退回旧格式。
  if (keys.length === 2) return { passed, nodeVersion };
  const counts = report.counts;
  const focusedCounts = readFocusedCounts(counts, rows.length);
  const hasEvents = Object.hasOwn(report, "events");
  if (keys.length !== (hasEvents ? 5 : 4) || report.success !== true || !counts || counts.cancelled !== 0 || !focusedCounts
    || counts.tests !== focusedCounts.passed + focusedCounts.failed + focusedCounts.skipped + focusedCounts.todo) {
    return { passed: [] };
  }
  if (!hasEvents) return { passed, nodeVersion, focusedCounts };
  const focusedRun = readFocusedRun({ counts, events: report.events });
  if (!focusedRun || focusedRun.events.some(event => !testFiles.includes(event.path))) return { passed: [] };
  for (const event of focusedRun.events) event.name = scrubAuditText(event.name);
  return { passed, nodeVersion, focusedCounts, focusedRun };
}

function readFullCheckSummary(lines: readonly string[], skippedTotal: number | undefined) {
  // 仅允许末行的一个换行符。顶层计划之后必须紧接完整、有序的 Node 统计。
  const end = lines.length - (lines.at(-1) === "" ? 1 : 0);
  const planIndex = end - fullCheckFields.length - 1;
  const plan = /^1\.\.(\d+)$/.exec(lines[planIndex] ?? "");
  if (!plan || !Number.isSafeInteger(Number(plan[1]))) return;
  let headers = 0;
  for (let index = 0; index < planIndex; index++) {
    const line = lines[index] ?? "";
    if (line === "TAP version 13" && ++headers > 1) return;
    // npm 的前置日志和嵌套计划可以存在，其他顶层计划或统计会使来源不唯一。
    const label = /^# (\w+)\b/.exec(line)?.[1];
    if (line.startsWith("1..") || (label && fullCheckFields.some(field => field === label))) return;
  }
  const counts: Partial<FullCheckCounts> = {};
  for (const [index, field] of fullCheckFields.entries()) {
    const line = lines[planIndex + index + 1];
    const prefix = `# ${field} `;
    if (!line?.startsWith(prefix)) return;
    const value = line.slice(prefix.length);
    const pattern = field === "duration_ms" ? /^\d+(?:\.\d+)?$/ : /^\d+$/;
    if (!pattern.test(value)) return;
    counts[field] = Number(value);
  }
  return readFullCheckCounts(counts, skippedTotal);
}

export function readSkippedTests(output: string): Pick<DeliveryValidation, "skipped" | "skippedTotal" | "fullCheckCounts"> {
  const lines = output.split(/\r?\n/);
  const reported = lines.flatMap(line => {
    const match = /^# skipped (\d+)$/.exec(line);
    return match ? [Number(match[1])] : [];
  });
  const skipped = lines.flatMap((line, index) => {
    const match = /^( *)ok \d+ - (.{1,240}?) # SKIP(?: (.{1,240}))?$/.exec(line);
    if (!match?.[2]) return [];
    const detail = `${match[1]}  `;
    const suite = lines[index + 3] === `${detail}type: 'suite'`;
    if (lines[index + 1] !== `${detail}---` || !lines[index + 2]?.startsWith(`${detail}duration_ms: `)
      || (!suite && lines[index + 3] !== `${detail}type: 'test'`) || lines[index + 4] !== `${detail}...`) return [];
    return [{ name: scrubAuditText(match[2]), reason: scrubAuditText(match[3] ?? "声明跳过，未提供原因"),
      ...(suite ? { suite: true as const } : {}) }];
  });
  const [skippedTotal] = reported;
  const uniqueTotal = reported.length === 1 && Number.isSafeInteger(skippedTotal) ? skippedTotal : undefined;
  const fullCheckCounts = readFullCheckSummary(lines, uniqueTotal);
  return { skipped: skipped.slice(0, 32),
    ...(uniqueTotal === undefined ? {} : { skippedTotal: uniqueTotal }),
    ...(fullCheckCounts ? { fullCheckCounts } : {}) };
}

export function readJestTests(output: string, testFile: string) {
  const result = JSON.parse(output) as {
    success?: unknown; numPassedTests?: unknown; numFailedTests?: unknown;
    testResults?: { name?: unknown; assertionResults?: { status?: unknown; fullName?: unknown }[] }[];
  };
  if (result.success !== true || result.numFailedTests !== 0 || result.testResults?.length !== 1
    || result.testResults[0]?.name !== `/workspace/${testFile}`) throw Error("缺少指定 Jest 专项的通过结果。");
  const assertions = result.testResults[0]?.assertionResults ?? [];
  const rows = assertions.filter(row => row.status === "passed");
  const names = rows.flatMap(row => typeof row.fullName === "string" && row.fullName.trim()
    ? [scrubAuditText(row.fullName)] : []);
  if (!names.length || names.length !== result.numPassedTests) throw Error("Jest 专项未执行或没有通过用例。");
  return { names, skippedTotal: assertions.length - names.length };
}
