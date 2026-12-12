import type { CheckedIssue } from "../../delivery/execution-contracts.mts";
import type { DeliveryValidation } from "../../delivery/validation.mts";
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
  const evidence: DeliveryEvidence[] = [];
  for (const [index, { name, text }] of tests.entries()) {
    const matches = new Set(name.match(/\bAC-\d+\b/g));
    const criteria = scope.criteria.map(item => item.criterion).filter(id => matches.has(id));
    if (criteria.length) evidence.push({ id: `verification:${index + 1}`, kind: "verification", criteria, text });
  }
  if (validation) evidence.push({ id: "verification:commands", kind: "verification", criteria: [],
    text: [
      ...(validation.nodeVersion ? [`专项使用 Node ${validation.nodeVersion}。`] : []),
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
