import { scrubAuditText } from "../../../audit/redaction.mts";
import { readPhaseOutput } from "../phase-io.mts";
import { phases } from "../phases.mts";
import type { Flow, Phase } from "../state.mts";
import { nextTargets, buildPhaseOutput } from "../phase-output.mts";
import type { ReplaySample, ReplayReadonly, ReplayRun, ReplayReview, ReplayCall, ReplayAttempt } from "./contracts.mts";
import { replayScopeComplete, replayDifference, type ReplayAdmission } from "./scope.mts";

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

export async function replayAttempt(sample: ReplaySample, admission: ReplayAdmission, strategy: ReplayAttempt["strategy"],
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
