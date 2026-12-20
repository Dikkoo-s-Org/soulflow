export const deliveryTestPath = /^tests\/(?:[a-z\d_-]+\/)*[a-z\d_.-]+\.test\.(?:mjs|mts|ts|js)$/i;

export type RepositoryJestCheck = { repo: string; packagePath: string; testFile: string };

const packagePathPattern = /^(?:[a-z\d_][a-z\d_.-]*\/)*[a-z\d_][a-z\d_.-]*$/i;
const jestFilePattern = /^(?:[a-z\d_][a-z\d_.-]*\/)*[a-z\d_][a-z\d_.-]*\.test\.(?:cjs|mjs|js)$/i;

export function readRepositoryJestCheck(repo: string, raw: unknown): RepositoryJestCheck {
  if (!raw || typeof raw !== "object" || Object.keys(raw).length !== 2
    || Object.keys(raw).some(key => key !== "packagePath" && key !== "testFile")
    || !("packagePath" in raw) || typeof raw.packagePath !== "string" || raw.packagePath.trim() !== raw.packagePath
    || !packagePathPattern.test(raw.packagePath)
    || !("testFile" in raw) || typeof raw.testFile !== "string" || raw.testFile.trim() !== raw.testFile || !jestFilePattern.test(raw.testFile)) {
    throw Error("Jest 检查须指定仓内包目录及包内 JavaScript 测试文件。");
  }
  return { repo: repo.toLowerCase(), packagePath: raw.packagePath, testFile: raw.testFile };
}

export type FocusedCounts = { passed: number; failed: number; skipped: number; todo: number };

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// 新报告和保存后回读的统计都必须符合成功专项的约束。
export function readFocusedCounts(raw: unknown, recorded: number): FocusedCounts | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !isCount(recorded) || recorded > 48) return;
  const { passed, failed, skipped, todo } = raw as Partial<FocusedCounts>;
  if (!isCount(passed) || failed !== 0 || !isCount(skipped) || !isCount(todo)
    || recorded > passed || !Number.isSafeInteger(passed + skipped + todo)) return;
  return { passed, failed, skipped, todo };
}

export const fullCheckFields = ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo", "duration_ms"] as const;
export type FullCheckCounts = Record<typeof fullCheckFields[number], number>;

// 生成和回读都核对完整统计，避免损坏的回执与原有跳过总数相互矛盾。
export function readFullCheckCounts(raw: unknown, skippedTotal: unknown): FullCheckCounts | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== fullCheckFields.length
    || !fullCheckFields.every(field => Object.hasOwn(raw, field))) return;
  const { tests, suites, pass, fail, cancelled, skipped, todo, duration_ms } = raw as Partial<FullCheckCounts>;
  if (!isCount(tests) || !isCount(suites) || !isCount(pass) || fail !== 0 || cancelled !== 0
    || !isCount(skipped) || skipped !== skippedTotal || !isCount(todo)
    || typeof duration_ms !== "number" || !Number.isFinite(duration_ms) || duration_ms < 0) return;
  // Node 的父测试计入测试总数，套件单独统计。
  const total = pass + fail + cancelled + skipped + todo;
  if (!Number.isSafeInteger(total) || total !== tests) return;
  return { tests, suites, pass, fail, cancelled, skipped, todo, duration_ms };
}

type FocusedTestEvent = {
  path: string;
  line: number;
  column: number;
  name: string;
  kind: "leaf" | "parent" | "suite";
  status: "passed" | "skipped" | "todo";
};

export type FocusedRun = { counts: FocusedCounts & { suites: number }; events: FocusedTestEvent[] };

export function readFocusedRun(raw: unknown): FocusedRun | undefined {
  if (!raw || typeof raw !== "object" || !("counts" in raw) || !("events" in raw)
    || !raw.counts || typeof raw.counts !== "object" || !("suites" in raw.counts)
    || !isCount(raw.counts.suites) || !Array.isArray(raw.events) || !raw.events.length) return;
  const counts = readFocusedCounts(raw.counts, 0);
  if (!counts) return;
  const observed = { passed: 0, skipped: 0, todo: 0, suites: 0 };
  const events: FocusedTestEvent[] = [];
  for (const value of raw.events) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const { path, line, column, name, kind, status } = value as Partial<FocusedTestEvent>;
    if (typeof path !== "string" || !deliveryTestPath.test(path) || !isCount(line) || !isCount(column)
      || typeof name !== "string" || !name.trim() || (kind !== "leaf" && kind !== "parent" && kind !== "suite")
      || (status !== "passed" && status !== "skipped" && status !== "todo") || (kind === "leaf" && (!line || !column))) return;
    observed[kind === "suite" ? "suites" : status]++;
    events.push({ path, line, column, name, kind, status });
  }
  // Node 将父用例计入测试汇总，套件另计。两者都要核对，避免删掉终态后仍可归属。
  if (observed.passed !== counts.passed || observed.skipped !== counts.skipped || observed.todo !== counts.todo
    || observed.suites !== raw.counts.suites) return;
  return { counts: { ...counts, suites: observed.suites }, events };
}

export type DeliveryValidation = {
  focusedCounts?: FocusedCounts;
  fullCheckCounts?: FullCheckCounts;
  focusedRun?: FocusedRun;
  commands: { step: "install" | "focused" | "hardcoding" | "check" | "jest"; exitCode: 0 }[];
  testFiles: string[];
  nodeVersion?: string;
  stripTypes?: true;
  passed: { path: string; name: string }[];
  skipped: { name: string; reason: string; suite?: true }[];
  skippedTotal?: number;
  repositoryJest?: RepositoryJestCheck & { passed: number };
};
