import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../audit/checkpoint-validation.mts";
import { sha256Hex } from "../../integrity/sha256.mts";
import { readVerification } from "../tickets/quality/acceptance.mts";
import { maxAcceptanceCriteria } from "../tickets/quality/policy.mts";
import { containsQuotedMaterial, directAcceptanceCriteria, directSource } from "./phase-io.mts";
import { conflictsWithShortcut, excludesDelivery, planningInstruction, readPlanningDecision } from "./phase-output.mts";
import { maxArtifactTextLength, planningPath } from "./phases.mts";
import type { Artifact, Flow, PlanningRound } from "./state.mts";

type Goal = NonNullable<Flow["goal"]>;

// 原话按顺序完整分配。引用只能证明出处，操作和预期是否正确仍由整批复核判断。
function validationFor(prompt: string, checks: unknown) {
  if (!Array.isArray(checks) || !checks.length || checks.length > maxAcceptanceCriteria) return;
  const rows: Goal["validation"] = [];
  let remaining = prompt.trim();
  for (const check of checks) {
    if (!isRecord(check) || Object.keys(check).length !== 3) return;
    const { source, procedure, expected } = check;
    if (typeof source !== "string" || !source.trim() || !remaining.startsWith(source.trim())
      || typeof procedure !== "string" || typeof expected !== "string"
      || [procedure, expected].some(text => text.includes("\n") || text.includes("\r") || text.includes("AC-"))
      || rows.some(row => row.procedure === procedure && row.expected === expected)) return;
    remaining = remaining.slice(source.trim().length).trimStart();
    rows.push({ criterion: `AC-${rows.length + 1}`, source: source.trim(), procedure, expected });
  }
  if (remaining) return;
  const steps = rows.map(({ source, ...step }) => step);
  try {
    if (isDeepStrictEqual(readVerification(steps, rows.map(row => row.criterion)), steps)) return rows;
  } catch {
    // 不可用于工单的验证步骤继续走原规划。
  }
}

function bind(flow: Flow, planning: PlanningRound, planSha256: string, validation: Goal["validation"]) {
  const source = directSource(flow, planSha256);
  const instruction = planningInstruction(flow.prompt);
  if (!source || flow.direct || flow.replan || flow.planHistory || flow.clarifications?.length
    || containsQuotedMaterial(flow.prompt) || excludesDelivery(instruction) || conflictsWithShortcut(flow.prompt)
    || !instruction.replaceAll("…", "").trim()
    || flow.prompt.toUpperCase().includes("AC-") || flow.prompt.length > maxArtifactTextLength) return;
  return { planSha256, validation,
    sourceSha256: sha256Hex(JSON.stringify([source, planning, flow.outputs, validation])) };
}

export function prepareGoal(flow: Flow, decision: string | undefined, planText: string) {
  const round = flow.planning;
  if (!round?.formalDelivery || (round.route !== "simple" && round.route !== "standard")) return;
  const input = readPlanningDecision(decision);
  if (input?.issue !== null) return;
  const validation = validationFor(flow.prompt, input.checks);
  if (!validation) return;
  const planning: PlanningRound = { ...round, route: "goal", steps: planningPath("goal", true) };
  const goal = bind(flow, planning, sha256Hex(planText), validation);
  if (goal) return { goal, planning };
}

// 只在选单和复核边界投影为需求，检查点不存另一份可漂移的正文。
export function goalRequirements(flow: Flow, planText?: string): Artifact | undefined {
  const { goal, planning } = flow;
  const research = flow.outputs[0]?.artifacts[0];
  if (!goal || !planning?.formalDelivery || planning.route !== "goal" || research?.kind !== "research"
    || typeof goal.planSha256 !== "string" || !Array.isArray(goal.validation) || !goal.validation.every(isRecord)
    || (planText !== undefined && sha256Hex(planText) !== goal.planSha256)) return;
  const rows = validationFor(flow.prompt, goal.validation.map(({ criterion, ...row }) => row));
  if (!rows || !isDeepStrictEqual(goal, bind(flow, planning, goal.planSha256, rows))) return;
  const criteria = directAcceptanceCriteria(goal);
  return { kind: "requirements", id: `${flow.id}/requirements`, version: research.version,
    ...(research.repositorySource ? { repositorySource: research.repositorySource } : {}),
    upstream: [{ id: research.id, version: research.version }], acceptanceIds: criteria.map(row => row.id),
    sections: [{ title: "目标与范围", text: flow.prompt },
      { title: "验收条件", text: criteria.map(row => row.text).join("\n") }] };
}
