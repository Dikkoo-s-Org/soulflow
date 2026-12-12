import type { CheckedIssue } from "../../delivery/execution-contracts.mts";
import { deliveryTestPath, readFocusedCounts, type DeliveryValidation } from "../../delivery/validation.mts";
import type { DeliveryEvidence, DeliveryReviewScope } from "../../planning/delivery-review.mts";

const commandText: Record<DeliveryValidation["commands"][number]["step"], string> = {
  install: "npm ci --ignore-scripts",
  focused: "node --test",
  hardcoding: "npm run check:hardcoding",
  check: "npm run check",
  jest: "Jest --runInBand --runTestsByPath",
};

export function deliveryValidationEvidence(checked: CheckedIssue | undefined, head: string,
  scope: DeliveryReviewScope, changedFiles: ReadonlySet<string>): DeliveryEvidence[] {
  if (checked?.head !== head) return [];
  const validation = checked.validation;
  const tests = validation
    ? validation.passed.filter(test => changedFiles.has(test.path) && scope.files.includes(test.path) && validation.testFiles.includes(test.path))
      .map(({ path, name }) => ({ name, text: `${path} · ${name}` }))
    : checked.passingTests.map(name => ({ name, text: name }));
  // 全局统计无法按文件拆分，清单中有任何文件无法归属时应隐藏整组统计。
  const focused = validation && !validation.repositoryJest
    && validation.commands.some(command => command.step === "focused" && command.exitCode === 0)
    && !validation.commands.some(command => command.step === "jest")
    && validation.testFiles.length > 0
    && validation.testFiles.every(path => deliveryTestPath.test(path) && changedFiles.has(path) && scope.files.includes(path))
    && validation.passed.every(test => validation.testFiles.includes(test.path))
    ? readFocusedCounts(validation.focusedCounts, validation.passed.length) : undefined;
  const evidence: DeliveryEvidence[] = [];
  for (const [index, { name, text }] of tests.entries()) {
    const matches = new Set(name.match(/\bAC-\d+\b/g));
    const criteria = scope.criteria.map(item => item.criterion).filter(id => matches.has(id));
    if (criteria.length) evidence.push({ id: `verification:${index + 1}`, kind: "verification", criteria, text });
  }
  if (validation) evidence.push({ id: "verification:commands", kind: "verification", criteria: [],
    text: [
      ...(validation.nodeVersion ? [`专项使用 Node ${validation.nodeVersion}。`] : []),
      ...(focused ? [`Node 专项通过 ${focused.passed} 个，失败 ${focused.failed} 个，跳过 ${focused.skipped} 个，待办 ${focused.todo} 个。`] : []),
      ...(validation.repositoryJest ? [`在 ${validation.repositoryJest.packagePath} 执行 ${validation.repositoryJest.testFile}，${validation.repositoryJest.passed} 个用例通过。`] : []),
      ...validation.commands.map(command => {
        const flags = command.step === "focused" && validation.stripTypes ? " --experimental-strip-types" : "";
        return `${commandText[command.step]}${flags}，退出码 ${command.exitCode}。`;
      }),
      ...validation.testFiles.filter(file => changedFiles.has(file) && scope.files.includes(file)).map(file => `专项文件 ${file}`),
      ...(validation.skippedTotal === undefined ? []
        : [`${validation.repositoryJest ? "专项" : "全量"}跳过 ${validation.skippedTotal} 个测试用例，套件另列。`]),
      ...validation.skipped.map(test => `跳过${test.suite ? "套件" : "用例"} ${test.name}。原因：${test.reason}。`),
    ].join("\n"),
  });
  return evidence;
}
