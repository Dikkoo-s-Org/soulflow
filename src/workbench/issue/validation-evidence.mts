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
  scope: DeliveryReviewScope, changedFiles: ReadonlySet<string>, issue: number) {
  const ids = scope.criteria.map(item => item.criterion);
  const identifiableIds = new Set(ids.filter(id => /^AC-\d+$/.test(id) && ids.indexOf(id) === ids.lastIndexOf(id)));
  const evidence: DeliveryEvidence[] = [];
  const counts = new Map<string, number>();
  const current = checked?.head === head ? checked : undefined;
  const validation = current?.validation;
  const seen = new Set<string>();
  let unattributed = false;
  // Jest 的 fullName 可能继承套件编号，历史 passingTests 也缺少可核对的叶子文件。
  const nodeTests = validation && !validation.repositoryJest && !validation.commands.some(c => c.step === "jest")
    && validation.commands.some(c => c.step === "focused" && c.exitCode === 0);
  const rows = validation?.passed ?? current?.passingTests.map(name => ({ name, path: "" })) ?? [];
  for (const { path, name } of rows) {
    if (validation && (!changedFiles.has(path) || !scope.files.includes(path) || !validation.testFiles.includes(path))) {
      unattributed = true;
      continue;
    }
    const key = JSON.stringify([path, name]);
    if (seen.has(key)) continue;
    seen.add(key);
    const [, criterion, taggedIssue] = /^\[(AC-\d+)\]\s+\[Issue #([1-9]\d*)\](?=\s|$)/u.exec(name) ?? [];
    const criteria: string[] = [];
    if (nodeTests && deliveryTestPath.test(path) && criterion && identifiableIds.has(criterion) && taggedIssue === String(issue)) {
      criteria.push(criterion);
      counts.set(criterion, (counts.get(criterion) ?? 0) + 1);
    } else unattributed = true;
    if (/\bAC-\d+\b/.test(name)) evidence.push({ id: `verification:${evidence.length + 1}`, kind: "verification", criteria,
      text: path ? `${path} · ${name}` : name });
  }
  if (validation) evidence.push(commandEvidence(validation, changedFiles, scope));
  return { evidence, validation, counts, identifiableIds, unattributed };
}

function commandEvidence(validation: DeliveryValidation, changedFiles: ReadonlySet<string>, scope: DeliveryReviewScope): DeliveryEvidence {
  // 全局统计无法按文件拆分，清单中有任何文件无法归属时应隐藏整组统计。
  const focused = !validation.repositoryJest
    && validation.commands.some(command => command.step === "focused" && command.exitCode === 0)
    && !validation.commands.some(command => command.step === "jest")
    && validation.testFiles.length > 0
    && validation.testFiles.every(path => deliveryTestPath.test(path) && changedFiles.has(path) && scope.files.includes(path))
    && validation.passed.every(test => validation.testFiles.includes(test.path))
    ? readFocusedCounts(validation.focusedCounts, validation.passed.length) : undefined;
  return { id: "verification:commands", kind: "verification", criteria: [],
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
  };
}

// 这些提示只帮助维护者定位材料，不能替代复核或自行增加验收条件。
export function missingReviewEvidence(scope: DeliveryReviewScope,
  criteria: readonly { criterion: string; passedTests: number; outcome?: string }[],
  tests: Pick<ReturnType<typeof deliveryValidationEvidence>, "validation" | "unattributed">, hasDeviceRun: boolean) {
  return scope.criteria.flatMap(({ text, procedure, expected }, index) => {
    const summary = criteria[index];
    if (!summary || summary.outcome === "pass") return [];
    const requirement = `${text} ${procedure} ${expected}`;
    const items = [
      ...(!tests.validation && !hasDeviceRun && !summary.outcome ? ["缺当前提交运行证据"] : []),
      ...(tests.validation && !summary.passedTests
        ? [tests.unattributed ? "缺匹配的通过断言，请核对工单和验收编号，必要时补测" : "缺匹配的通过断言，需补测"] : []),
      ...(/设备|真机|远端执行|device|hardware/iu.test(requirement) ? ["如需设备实测，请补充运行结果"] : []),
      ...(/浏览器|截图|页面|browser|screenshot/iu.test(requirement) ? ["如需浏览器验收，请补充运行记录或截图"] : []),
      ...(/人工|业务验收|人工签收|manual/iu.test(requirement) ? ["如需人工验收，请补充确认记录"] : []),
    ];
    return items.length ? [{ criterion: summary.criterion, items }] : [];
  });
}
