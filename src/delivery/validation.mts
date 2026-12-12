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

export type DeliveryValidation = {
  commands: { step: "install" | "focused" | "hardcoding" | "check" | "jest"; exitCode: 0 }[];
  testFiles: string[];
  nodeVersion?: string;
  stripTypes?: true;
  passed: { path: string; name: string }[];
  skipped: { name: string; reason: string; suite?: true }[];
  skippedTotal?: number;
  repositoryJest?: RepositoryJestCheck & { passed: number };
};
