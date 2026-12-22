import type { CheckedIssue } from "../../delivery/execution-contracts.mts";
import { deliveryTestPath, readFocusedCounts, readFocusedRun, readFullCheckCounts, type DeliveryValidation } from "../../delivery/validation.mts";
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
  const expected = [...changedFiles].filter(path => deliveryTestPath.test(path) && scope.files.includes(path));
  const nodeTests = validation && !validation.repositoryJest && !validation.commands.some(command => command.step === "jest")
    && validation.commands.some(command => command.step === "focused" && command.exitCode === 0);
  const run = nodeTests ? readFocusedRun(validation.focusedRun) : undefined;
  const problems = new Map<string, string>();
  const requiredSkipped = new Set<string>();
  const passed = new Map<string, string>();
  let unrelatedSkipped = 0;
  let diagnostic: string | undefined;
  let legacyUnattributed = false;
  // 旧摘要保留可追溯的引用，只有逐项核实的当版运行才能作为换头后的通过依据。
  if (!run && !validation?.focusedRun) {
    const seen = new Set<string>();
    const rows = validation?.passed ?? current?.passingTests.map(name => ({ name, path: "" })) ?? [];
    for (const { path, name } of rows) {
      if (validation && (!changedFiles.has(path) || !scope.files.includes(path) || !validation.testFiles.includes(path))) {
        legacyUnattributed = true;
        continue;
      }
      const key = JSON.stringify([path, name]);
      if (seen.has(key)) continue;
      seen.add(key);
      legacyUnattributed = true;
      if (/\bAC-\d+\b/.test(name)) evidence.push({ id: `verification:${evidence.length + 1}`, kind: "verification", criteria: [],
        text: path ? `${path} · ${name}` : name });
    }
  }

  if (!expected.length) diagnostic = "当前改动没有获准运行的 Node 专项文件";
  else if (!validation) diagnostic = "缺当前提交的结构化运行记录";
  else if (!run) diagnostic = "缺完整且成功的 Node 专项叶子记录，请在当前提交补跑专项";
  else if (validation.testFiles.length !== expected.length || expected.some(path => !validation.testFiles.includes(path))
    || run.events.some(event => !expected.includes(event.path))) {
    diagnostic = "专项文件清单与当前获准改动不一致，请核对运行范围";
  } else {
    const leafFiles = new Set(run.events.filter(event => event.kind === "leaf").map(event => event.path));
    const absent = expected.filter(path => !leafFiles.has(path));
    if (absent.length) diagnostic = `缺少叶子明细的专项文件 ${absent.join("、")}`;
    for (const { path, line, column, name, kind, status } of run.events) {
      const [, criterion, taggedIssue] = /^\[(AC-\d+)\] \[Issue #([1-9]\d*)\] \S/u.exec(name) ?? [];
      const mentioned = new Set(name.match(/\bAC-\d+\b/gu) ?? []);
      const bound = criterion && identifiableIds.has(criterion) && taggedIssue === String(issue) && !/[\r\n]/u.test(name);
      if (status !== "passed") {
        if (bound) requiredSkipped.add(criterion);
        else if (kind === "leaf" && criterion && !ids.includes(criterion) && mentioned.size === 1 && !/[\r\n]/u.test(name)) unrelatedSkipped++;
        else diagnostic ??= "有跳过或待办用例的验收归属不明，请核对标注后重跑";
      } else if (kind === "leaf" && bound) {
        passed.set(`${path}:${line}:${column} · ${name}`, criterion);
      } else if (kind === "leaf") {
        for (const id of mentioned) {
          if (identifiableIds.has(id)) problems.set(id, "叶子用例的工单或验收编号标注不匹配，请核对后重跑");
        }
      }
    }
  }
  for (const criterion of requiredSkipped) {
    const text = `${criterion} 有本工单的必测用例跳过或待办，请补跑后重新复核`;
    problems.set(criterion, text);
    evidence.push({ id: `verification:${evidence.length + 1}`, kind: "verification", criteria: [criterion], outcome: "partial", text });
  }
  if (!diagnostic) {
    for (const [text, criterion] of passed) {
      if (requiredSkipped.has(criterion)) continue;
      // 其他工单同编号的通过用例不计数，也不应抵消本单的有效通过。
      problems.delete(criterion);
      counts.set(criterion, (counts.get(criterion) ?? 0) + 1);
      evidence.push({ id: `verification:${evidence.length + 1}`, kind: "verification", criteria: [criterion], text });
    }
  }
  if (validation) evidence.push(commandEvidence(validation, changedFiles, scope));
  return { evidence, validation, counts, identifiableIds, diagnostic, problems, requiredSkipped, unrelatedSkipped,
    unattributed: legacyUnattributed || (!!run && (!!diagnostic || problems.size > 0)) };
}

export function validationCounts(validation: DeliveryValidation, includes: (path: string) => boolean) {
  // 全检覆盖整个仓库，独立核对执行命令，不能借专项文件或 Jest 结果获得展示资格。
  const checks = validation.commands.filter(command => command.step === "check");
  const full = checks.length === 1 && checks[0]?.exitCode === 0 && !Object.hasOwn(validation, "repositoryJest")
    && !validation.commands.some(command => command.step === "jest")
    ? readFullCheckCounts(validation.fullCheckCounts, validation.skippedTotal) : undefined;
  // 专项统计无法按文件拆分，清单中有任何文件无法归属时应隐藏整组统计。
  const focused = !validation.repositoryJest
    && validation.commands.some(command => command.step === "focused" && command.exitCode === 0)
    && !validation.commands.some(command => command.step === "jest")
    && validation.testFiles.length > 0
    && validation.testFiles.every(path => deliveryTestPath.test(path) && includes(path))
    && validation.passed.every(test => validation.testFiles.includes(test.path))
    ? readFocusedCounts(validation.focusedCounts, validation.passed.length) : undefined;
  return { full, focused };
}

function commandEvidence(validation: DeliveryValidation, changedFiles: ReadonlySet<string>, scope: DeliveryReviewScope): DeliveryEvidence {
  const { full, focused } = validationCounts(validation, path => changedFiles.has(path) && scope.files.includes(path));
  return { id: "verification:commands", kind: "verification", criteria: [],
    text: [
      ...(validation.nodeVersion ? [`专项使用 Node ${validation.nodeVersion}。`] : []),
      ...(focused ? [`Node 专项通过 ${focused.passed} 个，失败 ${focused.failed} 个，跳过 ${focused.skipped} 个，待办 ${focused.todo} 个。`] : []),
      ...(full ? [`Node 全量通过 ${full.pass} 个，失败 ${full.fail} 个，取消 ${full.cancelled} 个，跳过 ${full.skipped} 个，待办 ${full.todo} 个，`
        + `共 ${full.tests} 个测试用例，套件 ${full.suites} 个，耗时 ${full.duration_ms} ms。`] : []),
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
  input: readonly ReturnType<typeof deliveryValidationEvidence>[] | Pick<ReturnType<typeof deliveryValidationEvidence>, "validation" | "unattributed">,
  issue: number | boolean) {
  const legacy = "validation" in input ? input : undefined;
  const runs = "validation" in input ? [] : input;
  return scope.criteria.flatMap(({ criterion, text, procedure, expected }, index) => {
    const summary = criteria[index];
    if (!summary) return [];
    const skipped = runs.some(run => run.requiredSkipped.has(criterion));
    const negative = summary.outcome === "partial" || summary.outcome === "fail";
    if (!skipped && !negative && (summary.outcome === "pass" || summary.passedTests > 0)) return [];
    const requirement = `${text} ${procedure} ${expected}`;
    const items = [
      ...(negative ? ["受控集成结果需补齐或修复后重新核验"] : []),
      ...runs.flatMap(run => [run.problems.get(criterion), run.diagnostic].filter((item): item is string => item !== undefined)),
      ...(legacy && !legacy.validation && !issue && !summary.outcome ? ["缺当前提交运行证据"] : []),
      ...(legacy?.validation && !summary.passedTests
        ? [legacy.unattributed ? "缺匹配的通过断言，请核对工单和验收编号，必要时补测" : "缺匹配的通过断言，需补测"] : []),
      ...(typeof issue !== "number" ? [] : summary.criterion === criterion
        ? [`核对 [${criterion}] [Issue #${issue}] 的叶子用例，在当前提交运行获准专项或提交受控运行证明`]
        : ["请核对已批准的验收编号及其归属"]),
      ...(/设备|真机|远端执行|device|hardware/iu.test(requirement) ? ["如需设备实测，请补充运行结果"] : []),
      ...(/浏览器|截图|页面|browser|screenshot/iu.test(requirement) ? ["如需浏览器验收，请补充运行记录或截图"] : []),
      ...(/人工|业务验收|人工签收|manual/iu.test(requirement) ? ["如需人工验收，请补充确认记录"] : []),
    ];
    return items.length ? [{ criterion: summary.criterion, items: [...new Set(items)] }] : [];
  });
}
