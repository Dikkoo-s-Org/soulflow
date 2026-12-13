import { contradictsConfirmation, hasRiskConflict } from "./confirmation.mts";
import { posix } from "node:path";
import { isRepositorySource } from "../checkpoint.mts";
import type { ReplayScope, ReplaySample } from "./contracts.mts";

function replayList(value: unknown, required = false): value is readonly string[] {
  return Array.isArray(value) && (!required || value.length > 0)
    && Array.from(value).every(item => typeof item === "string" && item.trim() === item && item.length > 0)
    && new Set(value).size === value.length;
}

export function replayScopeComplete(scope: Partial<ReplayScope> | undefined): scope is ReplayScope {
  return !!scope && replayList(scope.paths, true) && replayList(scope.criteria, true)
    && replayList(scope.dependencies) && replayList(scope.risks)
    && (scope.risk === "low" || scope.risk === "medium" || scope.risk === "high");
}

export function replayDifference(expected: ReplayScope, actual: ReplayScope | undefined) {
  if (!replayScopeComplete(actual)) return ["缺少生成后的范围、依赖、风险或验收覆盖证据"];
  const differences: string[] = [];
  for (const [key, label] of [["paths", "编辑范围"], ["dependencies", "依赖"], ["risks", "风险"], ["criteria", "验收覆盖"]] as const) {
    const values = new Set(actual[key]);
    if (values.size !== expected[key].length || expected[key].some(value => !values.has(value))) differences.push(label);
  }
  if (expected.risk !== actual.risk) differences.push("风险等级");
  return differences;
}

export function replayAdmission(sample: ReplaySample) {
  const paths = sample.editableFiles.map(file => file.path);
  const expected = { ...sample.scope, paths };
  const reasons: string[] = [];
  const file = sample.editableFiles[0];
  const project = sample.flow.project;
  const repository = project?.github.status === "read"
    ? { repo: project.github.repo, revision: project.repository?.revision } : undefined;
  const readOnlyPaths = new Set(Object.keys(sample.readOnlySources).map(path => posix.normalize(path)));
  const conflict = paths.some(path => readOnlyPaths.has(posix.normalize(path)));
  const complete = sample.inputComplete === true && !!sample.flow.prompt.trim() && isRepositorySource(repository)
    && Object.values(sample.readOnlySources).every(text => typeof text === "string");
  if (!complete) reasons.push("冻结输入或仓库来源不完整");
  if (!replayScopeComplete(expected)) reasons.push("范围、风险、依赖或验收条件未明确");
  else if (sample.acceptanceConfirmed !== true) reasons.push("调用方尚未确认冻结的验收条件");
  else if (expected.criteria.some(contradictsConfirmation)) {
    reasons.push("验收条件缺少具体说明或仍待确认");
  }
  if (paths.length !== 1 || !file || typeof file.text !== "string"
    || !/^(?:[^/]+\/)*[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file.path)
    || file.path.split("/").some(part => part === "." || part === ".." || part.includes("\\"))) {
    reasons.push("需要恰好修改一份已存在的测试文件");
  }
  if (conflict) reasons.push("编辑与只读范围冲突");
  if (expected.dependencies?.length !== 0) reasons.push("存在依赖或依赖未知");
  const task = [sample.flow.prompt, ...paths, ...(expected.criteria ?? []),
    ...(sample.flow.clarifications ?? []).map(item => item.answer)].join("\n");
  if (expected.risk !== "low" || expected.risks?.length !== 0 || hasRiskConflict(task)) {
    reasons.push("风险未知、存在冲突或涉及高风险事项");
  }
  return { expected, reasons, eligible: reasons.length === 0, complete: complete && !conflict };
}

export type ReplayAdmission = ReturnType<typeof replayAdmission>;
