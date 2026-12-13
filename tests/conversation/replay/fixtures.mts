import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { readyQualityFlow } from "../../fixtures/planning-quality.mts";
import type {
  ReplayReceipt, ReplayReview, ReplayRun, ReplaySample, ReplayScope,
} from "../../../src/planning/conversation/artifacts.mts";

export async function replaySample(): Promise<ReplaySample> {
  const flow = await readyQualityFlow("为现有格式化函数补充边界测试");
  flow.project = { repository: { revision: "a".repeat(40), commits: [] },
    plan: { status: "read" }, github: { status: "read", repo: "example/format" } };
  flow.clarifications = [{ cardId: "card", questionId: "question", question: "测试范围", answer: "仅补充空字符串用例" }];
  return { flow, editableFiles: [{ path: "tests/format.test.mts", text: "export {};" }],
    readOnlySources: { "src/format.mts": "export {};" }, inputComplete: true,
    scope: { criteria: ["AC-1 空字符串返回空结果"], dependencies: [], risks: [], risk: "low" },
    acceptanceConfirmed: true,
    preflight: { planning: "fixed-planner", review: "fixed-reviewer" } };
}

export function replayEvidence(sample: Pick<ReplaySample, "editableFiles" | "scope">): ReplayScope {
  return { paths: sample.editableFiles.map(file => file.path), criteria: sample.scope.criteria ?? [],
    dependencies: sample.scope.dependencies ?? [], risks: sample.scope.risks ?? [], risk: sample.scope.risk ?? "high" };
}

export function replayCallbacks() {
  let planning = 0, reviews = 0;
  const receipt = (role: "planning" | "review"): ReplayReceipt => ({ id: randomUUID(), source: "fixture",
    configuration: role === "planning" ? "fixed-planner" : "fixed-reviewer", usage: { inputTokens: 7, outputTokens: 3 } });
  const run: ReplayRun = async ({ stages }) => {
    planning++;
    await setImmediate();
    const fields = stages.flatMap(({ phase }) => phase.fields.map(field => [field, `已核对${field}`]));
    return { text: JSON.stringify(Object.fromEntries(fields)), receipt: receipt("planning") };
  };
  const review: ReplayReview = async ({ sample, flow }) => {
    reviews++;
    assert.equal(flow.outputs.length, 5);
    assert.equal(Object.isFrozen(flow.outputs), true);
    assert.equal(Object.isFrozen(flow.outputs[0]?.artifacts), true);
    assert.equal(Object.isFrozen(sample.readOnlySources), true);
    return { verdict: "pass", reason: "逐项复核通过", receipt: receipt("review"), scope: replayEvidence(sample) };
  };
  return { run, review, counts: () => ({ planning, reviews }) };
}
