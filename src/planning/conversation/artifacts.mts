import { posix } from "node:path";
import { scrubAuditText } from "../../audit/redaction.mts";
import { isRepositorySource } from "./checkpoint.mts";
import { readPhaseOutput } from "./phase-io.mts";
import { definitions, phases } from "./phases.mts";
import type { ArtifactKind, ArtifactVersion, ClarificationOrigin, Flow, Phase, PhaseTarget } from "./state.mts";

export function clarificationOrigin(flow: Flow, phase: Phase, targets: readonly PhaseTarget[]): ClarificationOrigin {
  const requirement = targets.find(target => target.kind === "requirements")
    ?? flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements");
  const revision = flow.project?.repository?.revision;
  return { phase: phase.title, request: { id: flow.source.id, version: flow.source.version },
    ...(requirement ? { requirements: { id: requirement.id, version: requirement.version } } : {}),
    ...(revision ? { revision } : {}) };
}

export function nextTargets(flow: Flow, phase: Phase): PhaseTarget[] {
  const versions = new Map<ArtifactKind, ArtifactVersion>([[flow.source.kind, flow.source]]);
  for (const { artifacts } of flow.outputs) {
    for (const artifact of artifacts) versions.set(artifact.kind, artifact);
  }
  return phase.artifacts.map(kind => {
    // 同阶段的开发计划引用本阶段待生成的 PRD。阶段成功后一次性记录两份产物。
    const upstream = definitions[kind].upstream.map(source => {
      const artifact = versions.get(source);
      if (!artifact) throw new Error(`Missing upstream artifact: ${source}`);
      return { id: artifact.id, version: artifact.version };
    });
    const previous = [...(flow.planHistory ?? [])].reverse().find(item => item.kind === kind);
    const replaces = previous && { id: previous.id, version: previous.version };
    const target = { kind, id: previous?.id ?? `${flow.id}/${kind}`, version: (previous?.version ?? 0) + 1, upstream,
      ...(replaces ? { replaces } : {}) };
    versions.set(kind, target);
    return target;
  });
}

export function buildPhaseOutput(flow: Flow, phase: Phase, targets: readonly PhaseTarget[], result: readonly string[],
  confirmed: NonNullable<Flow["clarifications"]>, redact: boolean) {
  const clarificationInputs = confirmed.map(({ cardId, questionId }) => ({ cardId, questionId }));
  // 项目快照会在重规划时替换，产物需要保留生成时核对过的原仓库与提交。
  const repositorySource = flow.project?.github.status === "read"
    ? { repo: flow.project.github.repo, revision: flow.project.repository?.revision }
    : undefined;
  const content = new Map(phase.fields.map((title, index) => [title, redact ? scrubAuditText(result[index] ?? "") : result[index] ?? ""]));
  const output = { title: phase.title, artifacts: targets.map(target => ({
    ...target, ...(clarificationInputs.length ? { clarificationInputs } : {}),
    ...(isRepositorySource(repositorySource) ? { repositorySource } : {}),
    sections: definitions[target.kind].fields.map(title => ({ title, text: content.get(title) ?? "" })),
  })) };
  return { output, clarificationInputs };
}

export type ReplayScope = {
  paths: readonly string[];
  criteria: readonly string[];
  dependencies: readonly string[];
  risks: readonly string[];
  risk: "low" | "medium" | "high";
};

export type ReplaySample = {
  flow: Flow;
  editableFiles: readonly { path: string; text?: string }[];
  readOnlySources: Readonly<Record<string, string>>;
  inputComplete: boolean;
  scope: Partial<Omit<ReplayScope, "paths">>;
  // 调用方核清冻结样本的每项验收条件后才标记为 true。
  acceptanceConfirmed?: boolean;
  // 调用方沿用现有 CLI 预检，记录除规划策略外固定的运行配置标识。
  preflight?: { planning: string; review: string };
};

export type ReplayReceipt = {
  id: string;
  configuration: string;
  source: "real" | "fixture";
  usage?: { inputTokens: number; outputTokens: number };
};

type ReplayStage = { phase: Phase; targets: readonly PhaseTarget[] };
type ReplayInput = { sample: ReplaySample; flow: Flow };
type ReplayReadonly<T> = T extends object ? { readonly [K in keyof T]: ReplayReadonly<T[K]> } : T;
type ReplayVerdict = "pass" | "revise" | "block";

// 合并调用在一个 JSON 对象中返回前三阶段全部字段，只交回一份调用凭据。
export type ReplayRun = (input: ReplayInput & { stages: readonly ReplayStage[] }, signal: AbortSignal) => Promise<{
  text: string; receipt?: ReplayReceipt; scope?: ReplayScope;
}>;

// 复核方从产物独立核对范围，不接收组别、调用凭据或其他尝试的结论。
export type ReplayReview = (input: ReplayReadonly<ReplayInput>, signal: AbortSignal) => Promise<{
  verdict: ReplayVerdict; reason: string; scope?: ReplayScope; receipt?: ReplayReceipt;
}>;

type ReplayCall = {
  role: "planning" | "review";
  stages: string[];
  receipt?: ReplayReceipt;
  scope?: ReplayScope;
};

type ReplayAttempt = {
  strategy: "full" | "compact";
  outputs: Flow["outputs"];
  calls: ReplayCall[];
  review?: { verdict: ReplayVerdict; reason: string; elapsedMs: number };
  failure?: string;
  drift?: string[];
  elapsedMs: number;
};

function replayList(value: unknown, required = false): value is readonly string[] {
  return Array.isArray(value) && (!required || value.length > 0)
    && Array.from(value).every(item => typeof item === "string" && item.trim() === item && item.length > 0)
    && new Set(value).size === value.length;
}

function replayScopeComplete(scope: Partial<ReplayScope> | undefined): scope is ReplayScope {
  return !!scope && replayList(scope.paths, true) && replayList(scope.criteria, true)
    && replayList(scope.dependencies) && replayList(scope.risks)
    && (scope.risk === "low" || scope.risk === "medium" || scope.risk === "high");
}

function replayDifference(expected: ReplayScope, actual: ReplayScope | undefined) {
  if (!replayScopeComplete(actual)) return ["缺少生成后的范围、依赖、风险或验收覆盖证据"];
  const differences: string[] = [];
  for (const [key, label] of [["paths", "编辑范围"], ["dependencies", "依赖"], ["risks", "风险"], ["criteria", "验收覆盖"]] as const) {
    const values = new Set(actual[key]);
    if (values.size !== expected[key].length || expected[key].some(value => !values.has(value))) differences.push(label);
  }
  if (expected.risk !== actual.risk) differences.push("风险等级");
  return differences;
}

function replayCriterionContradictsConfirmation(criterion: string) {
  // 确认来自调用方，这里只拦截空壳条件、显式待定项和未回答的问题。
  const text = criterion
    .replace(/(\*{1,3}|_{1,3})(?=\S)([^\r\n]*?\S)\1/gu, "$2")
    .replace(/\bAC-\d+\b/gi, "").trim();
  if (/[?？]$/u.test(text)) return true;
  const description = text
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
    .replace(/^(?:(?:验收条件|验收标准|预期结果|结果)\s*[：:]?\s*|(?:acceptance criteria|expected result)\s*:\s*)/iu, "");
  return !/\p{L}/u.test(description) || /^\p{L}$/u.test(description)
    || /(?:^|(?:验收(?:条件|标准)|预期(?:结果|行为)?|结果|返回值|输出值)\s*[：:]?\s*|[（(]\s*)(?:(?:仍|尚|有)\s*)?(?:(?:是|为)\s*)?(?:待定|待明确|待补充|待(?:产品)?确认|未(?:定|确定|明确)|未知|暂无|tbd|tbc|todo|pending|unknown|unspecified|to be (?:determined|confirmed|defined))(?:$|[\s，。；、：:（）(),.;!?！？])/iu.test(description)
    || /^(?:正常|通过|完成|tbd|tbc|todo|pending|unknown|unspecified|to be (?:determined|confirmed|defined)|n\/a)(?:$|\s*[:（(])/iu.test(description)
    || /\b(?:acceptance criteria|expected (?:result|behaviou?r|output)|return value)\s*:?\s*(?:(?:is|are|still)\s+)*(?:tbd|tbc|todo|pending|unknown|unspecified|to be (?:determined|confirmed|defined))\b/iu.test(description);
}

function replayAdmission(sample: ReplaySample) {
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
  else if (expected.criteria.some(replayCriterionContradictsConfirmation)) {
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
  if (expected.risk !== "low" || expected.risks?.length !== 0
    || /权限|鉴权|授权|认证|并发|竞态|迁移|安全边界|沙箱|持久化|permission|auth(?:orization|entication)?\b|concurren|migration|race condition|sandbox/iu.test(task)) {
    reasons.push("风险未知、存在冲突或涉及高风险事项");
  }
  return { expected, reasons, eligible: reasons.length === 0, complete: complete && !conflict };
}

function replayStages(flow: Flow, batch: readonly Phase[]) {
  // 仅在预览副本中占位，让合并调用也能取得准确的上游版本。
  const preview = structuredClone(flow);
  return batch.map(phase => {
    const targets = nextTargets(preview, phase);
    preview.outputs.push({ title: phase.title, artifacts: targets.map(target => ({ ...target, sections: [] })) });
    return { phase, targets };
  });
}

function replayFreeze<T>(value: T): ReplayReadonly<T> {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) replayFreeze(child);
  }
  return value as ReplayReadonly<T>;
}

function replayNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function replayReceiptHasId(receipt: ReplayReceipt | undefined): receipt is ReplayReceipt {
  return !!receipt && typeof receipt === "object" && !Array.isArray(receipt) && replayNonBlankString(receipt.id);
}

function replayUsage(calls: readonly ReplayCall[]) {
  const receipts = new Map<string, ReplayReceipt>();
  let incomplete = calls.length === 0;
  for (const { receipt } of calls) {
    if (!replayReceiptHasId(receipt)) { incomplete = true; continue; }
    const previous = receipts.get(receipt.id);
    if (previous && (previous.usage?.inputTokens !== receipt.usage?.inputTokens
      || previous.usage?.outputTokens !== receipt.usage?.outputTokens
      || previous.configuration !== receipt.configuration || previous.source !== receipt.source)) incomplete = true;
    receipts.set(receipt.id, receipt);
  }
  let inputTokens = 0, outputTokens = 0;
  for (const { usage } of receipts.values()) {
    if (!usage || typeof usage !== "object" || Array.isArray(usage)
      || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0
      || !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 0) { incomplete = true; continue; }
    inputTokens += usage.inputTokens;
    outputTokens += usage.outputTokens;
  }
  if (!Number.isSafeInteger(inputTokens + outputTokens)) incomplete = true;
  return { calls: calls.length, uniqueCalls: receipts.size, inputTokens: incomplete ? null : inputTokens,
    outputTokens: incomplete ? null : outputTokens, totalTokens: incomplete ? null : inputTokens + outputTokens };
}

function replayFlow(sample: ReplaySample) {
  const flow = structuredClone(sample.flow);
  const history = [...(flow.planHistory ?? [])];
  for (const artifact of flow.outputs.flatMap(output => output.artifacts)) {
    if (!history.some(item => item.kind === artifact.kind && item.version >= artifact.version)) history.push(artifact);
  }
  flow.planHistory = history;
  flow.outputs = [];
  flow.status = "running";
  return flow;
}

async function replayAttempt(sample: ReplaySample, admission: ReturnType<typeof replayAdmission>, strategy: ReplayAttempt["strategy"],
  run: ReplayRun, review: ReplayReview, signal: AbortSignal, groupStart: number) {
  const started = performance.now();
  const flow = replayFlow(sample);
  const attempt: ReplayAttempt = { strategy, outputs: flow.outputs, calls: [], elapsedMs: 0 };
  const batches = strategy === "compact" ? [phases.slice(0, 3), ...phases.slice(3).map(phase => [phase])]
    : phases.map(phase => [phase]);
  const { expected } = admission;
  try {
    for (const batch of batches) {
      signal.throwIfAborted();
      const stages = replayStages(flow, batch);
      const call: ReplayCall = { role: "planning", stages: batch.map(phase => phase.title) };
      attempt.calls.push(call);
      const result = await run(structuredClone({ sample, flow, stages }), signal);
      if (result.receipt) call.receipt = structuredClone(result.receipt);
      if (result.scope) call.scope = structuredClone(result.scope);
      if (call.scope && replayScopeComplete(expected)) {
        const drift = replayDifference(expected, call.scope);
        if (drift.length) attempt.drift = drift;
      }
      signal.throwIfAborted();
      for (const { phase, targets } of stages) {
        const values = readPhaseOutput(phase, result.text);
        if (!values) throw new Error(`${phase.title}字段缺失、为空或超长`);
        const { output } = buildPhaseOutput(flow, phase, targets, values, flow.clarifications ?? [], true);
        if (output.artifacts.some(artifact => artifact.sections.some(section => !section.text.trim()))) {
          throw new Error(`${phase.title}脱敏后缺少有效内容`);
        }
        flow.outputs.push(output);
      }
      if (attempt.drift?.length) throw new Error(`生成后变化：${attempt.drift.join("、")}`);
    }
    if (!admission.complete || !replayScopeComplete(expected)
      || flow.outputs.some(output => output.artifacts.some(artifact => !artifact.repositorySource))) {
      throw new Error("冻结输入、仓库来源或验收依据不完整，阻塞复核");
    }
    signal.throwIfAborted();
    flow.status = "ready";
    const call: ReplayCall = { role: "review", stages: [] };
    attempt.calls.push(call);
    const result = await review(replayFreeze(structuredClone({ sample, flow })), signal);
    const elapsedMs = performance.now() - groupStart;
    if (result.receipt) call.receipt = structuredClone(result.receipt);
    if (result.scope) call.scope = structuredClone(result.scope);
    const drift = replayDifference(expected, call.scope);
    if (drift.length) attempt.drift = drift;
    if (!["pass", "revise", "block"].includes(result.verdict) || !result.reason?.trim()) throw new Error("缺少明确的首次复核结论");
    attempt.review = { verdict: result.verdict, reason: scrubAuditText(result.reason), elapsedMs };
    signal.throwIfAborted();
    if (drift.length) throw new Error(`独立复核发现：${drift.join("、")}`);
  } catch (error) {
    attempt.failure = signal.aborted ? "已取消" : scrubAuditText(error instanceof Error ? error.message : String(error)) || "回放失败";
  } finally { attempt.elapsedMs = performance.now() - started; }
  return attempt;
}

async function replayGroup(sample: ReplaySample, admission: ReturnType<typeof replayAdmission>, compact: boolean,
  run: ReplayRun, review: ReplayReview, signal: AbortSignal) {
  const start = performance.now();
  const first = await replayAttempt(structuredClone(sample), admission, compact ? "compact" : "full", run, review, signal, start);
  const attempts = [first];
  if (compact && first.drift?.length && !signal.aborted) {
    attempts.push(await replayAttempt(structuredClone(sample), admission, "full", run, review, signal, start));
  }
  // 首次复核按实际发起的调用确定，结论无效时仍保留这次调用的位置。
  const firstReviewAttempt = attempts.find(attempt => attempt.calls.some(call => call.role === "review"));
  const firstReview = firstReviewAttempt?.review;
  const calls = attempts.flatMap(attempt => attempt.calls);
  const fallback = attempts[1];
  const missing: string[] = [];
  if (!replayNonBlankString(sample.preflight?.planning) || !replayNonBlankString(sample.preflight?.review)) {
    missing.push("缺少调用方预检配置");
  }
  for (const [index, call] of calls.entries()) {
    const prefix = `${call.role} 第 ${index + 1} 次调用`;
    if (!replayReceiptHasId(call.receipt)) missing.push(`${prefix}缺少有效凭据 ID`);
    if (call.receipt?.source !== "real") missing.push(`${prefix}没有真实调用证据`);
    const configuration = call.receipt?.configuration;
    if (!replayNonBlankString(configuration) || configuration !== sample.preflight?.[call.role]) {
      missing.push(`${prefix}配置未核对或发生变化`);
    }
    if (replayUsage([call]).totalTokens === null) missing.push(`${prefix}缺少有效用量`);
    if (call.role === "review" && !replayScopeComplete(call.scope)) missing.push(`${prefix}缺少独立范围复核证据`);
  }
  if (!firstReview) missing.push(firstReviewAttempt ? "首次独立复核缺少有效结论" : "缺少首次独立复核结论");
  const last = fallback ?? first;
  return { attempts, firstReview, elapsedMs: firstReview?.elapsedMs ?? null, missing,
    completed: !last.failure && !!last.review, usage: replayUsage(calls),
    fallback: fallback ? { elapsedMs: fallback.elapsedMs, usage: replayUsage(fallback.calls) } : null };
}

type ReplayGroup = Awaited<ReturnType<typeof replayGroup>>;

function replayQuality(groups: readonly ReplayGroup[]) {
  const verdicts = groups.flatMap(group => group.firstReview ? [group.firstReview.verdict] : []);
  const passed = verdicts.filter(verdict => verdict === "pass").length;
  const revised = verdicts.filter(verdict => verdict === "revise").length;
  return { conclusions: verdicts.length, passed, revised, blocked: verdicts.length - passed - revised,
    passRate: verdicts.length ? passed / verdicts.length : null,
    reworkRate: verdicts.length ? revised / verdicts.length : null };
}

function replayMedian(groups: readonly ReplayGroup[]) {
  const values = groups.flatMap(group => group.elapsedMs === null ? [] : [group.elapsedMs]).sort((a, b) => a - b);
  if (!values.length || values.length !== groups.length) return null;
  const lower = values[Math.floor((values.length - 1) / 2)];
  const upper = values[Math.floor(values.length / 2)];
  return lower === undefined || upper === undefined ? null : (lower + upper) / 2;
}

function replayArmUsage(groups: readonly ReplayGroup[]) {
  const calls = groups.flatMap(group => group.attempts.flatMap(attempt => attempt.calls));
  return { total: replayUsage(calls), planning: replayUsage(calls.filter(call => call.role === "planning")),
    review: replayUsage(calls.filter(call => call.role === "review")) };
}

function replayComparison(pairs: readonly { baseline: ReplayGroup; experiment: ReplayGroup }[]) {
  const baseline = pairs.map(pair => pair.baseline), experiment = pairs.map(pair => pair.experiment);
  const baselineMs = replayMedian(baseline), experimentMs = replayMedian(experiment);
  return { count: pairs.length, baselineMs, experimentMs,
    reduction: baselineMs !== null && baselineMs > 0 && experimentMs !== null ? (baselineMs - experimentMs) / baselineMs : null,
    baselineQuality: replayQuality(baseline), experimentQuality: replayQuality(experiment),
    usage: { baseline: replayArmUsage(baseline), experiment: replayArmUsage(experiment) } };
}

/** 在调用方完成预检后回放冻结样本，不读取工作区、不发布或修改原会话。 */
export async function replayPlanning(samples: readonly ReplaySample[], run: ReplayRun, review: ReplayReview,
  signal: AbortSignal = new AbortController().signal) {
  const frozen = structuredClone(samples);
  const pairs: { id: string; eligible: boolean; reasons: string[]; baseline: ReplayGroup; experiment: ReplayGroup }[] = [];
  for (const sample of frozen) {
    const admission = replayAdmission(sample);
    const baseline = await replayGroup(sample, admission, false, run, review, signal);
    const experiment = await replayGroup(sample, admission, admission.eligible, run, review, signal);
    pairs.push({ id: sample.flow.id, eligible: admission.eligible, reasons: admission.reasons, baseline, experiment });
  }
  const groups = pairs.flatMap(pair => [pair.baseline, pair.experiment]);
  const owners = new Map<string, ReplayGroup>();
  for (const group of groups) {
    for (const call of group.attempts.flatMap(attempt => attempt.calls)) {
      if (!replayReceiptHasId(call.receipt)) continue;
      const { id } = call.receipt;
      const previous = owners.get(id);
      if (previous) {
        if (!previous.missing.includes("调用凭据重复")) previous.missing.push("调用凭据重复");
        if (!group.missing.includes("调用凭据重复")) group.missing.push("调用凭据重复");
      } else owners.set(id, group);
    }
  }
  const valid = pairs.filter(pair => pair.eligible && [pair.baseline, pair.experiment].every(group =>
    group.completed && group.missing.length === 0 && group.elapsedMs !== null && group.usage.totalTokens !== null));
  const comparison = replayComparison(valid);
  const withoutFallback = replayComparison(valid.filter(pair => !pair.experiment.fallback));
  const eligible = pairs.filter(pair => pair.eligible).length;
  const failures = pairs.flatMap(pair => (["baseline", "experiment"] as const).flatMap(arm =>
    pair[arm].attempts.flatMap((attempt, index) => attempt.failure
      ? [{ id: pair.id, arm, attempt: index + 1, reason: attempt.failure }] : [])));
  const missing = pairs.flatMap(pair => (["baseline", "experiment"] as const).flatMap(arm =>
    pair[arm].missing.map(reason => ({ id: pair.id, arm, reason }))));
  const fallbackAttempts = pairs.flatMap(pair => pair.experiment.attempts.slice(1));
  const qualityMaintained = comparison.experimentQuality.passed > 0
    && comparison.experimentQuality.passed >= comparison.baselineQuality.passed
    && comparison.experimentQuality.revised <= comparison.baselineQuality.revised
    && comparison.experimentQuality.blocked <= comparison.baselineQuality.blocked;
  return { pairs, statistics: { total: pairs.length, eligible, validPairs: valid.length,
    compactCompleted: pairs.filter(pair => pair.eligible && pair.experiment.completed && !pair.experiment.fallback).length,
    fallbackCount: fallbackAttempts.length, failed: groups.filter(group => !group.completed).length, failures, missing,
    comparison, withoutFallback, usage: {
      baseline: replayArmUsage(pairs.map(pair => pair.baseline)), experiment: replayArmUsage(pairs.map(pair => pair.experiment)),
      total: replayUsage(groups.flatMap(group => group.attempts.flatMap(attempt => attempt.calls))),
      fallback: replayUsage(fallbackAttempts.flatMap(attempt => attempt.calls)) },
    fallbackElapsedMs: fallbackAttempts.reduce((sum, attempt) => sum + attempt.elapsedMs, 0),
    targetReduction: 0.5, recommendExpansion: !signal.aborted && missing.length === 0 && eligible === valid.length
      && groups.every(group => group.completed && group.attempts.every(attempt => !attempt.drift?.length))
      && fallbackAttempts.every(attempt => attempt.review?.verdict !== "block")
      && qualityMaintained && comparison.reduction !== null && comparison.reduction >= 0.5 } };
}
