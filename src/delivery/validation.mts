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

export type DeliveryValidation = {
  focusedCounts?: FocusedCounts;
  commands: { step: "install" | "focused" | "hardcoding" | "check" | "jest"; exitCode: 0 }[];
  testFiles: string[];
  nodeVersion?: string;
  stripTypes?: true;
  passed: { path: string; name: string }[];
  skipped: { name: string; reason: string; suite?: true }[];
  skippedTotal?: number;
  repositoryJest?: RepositoryJestCheck & { passed: number };
};
