import assert from "node:assert/strict";
import test from "node:test";
import { narrowClaim, type ClaimPhase } from "../../src/delivery/issue/phase-narrow.mts";
import { issuePhases, type StoredClaim } from "../../src/delivery/issue/state.mts";

const issue = {
  number: 1, title: "旧工单", url: "workbench://issue/1", state: "OPEN", assignees: [], pulls: [],
  syncedAt: 1, requestId: "original-request", claimedBy: "member", account: "member",
};
const delivery = { instructions: "原授权", files: [], dependsOn: [] };
const deviceWait = { version: 1, binding: "original" } as const;
const offered = { ...deviceWait, offered: "original-offer" };
const target = { branch: "feature", head: "original-head" };
const prepared = { ...target, base: "main", workspace: "workspace" };
const pull = { number: 2, state: "OPEN", url: "workbench://pull/2" };
const failure = { stage: "tests", reason: "check-failed" } as const;

const views = {
  claiming: { phase: "claiming" },
  waiting: { phase: "waiting", delivery },
  checkingSources: { phase: "checkingSources", delivery },
  waitingDevice: { phase: "waitingDevice", delivery, deviceWait },
  deviceOffered: { phase: "deviceOffered", delivery, deviceWait: offered },
  developing: { phase: "developing", delivery },
  readyToPublish: { phase: "readyToPublish", delivery, prepared },
  publishing: { phase: "publishing", target },
  submitted: { phase: "submitted", target, pull },
  deliveryFailed: { phase: "deliveryFailed", failure },
  running: { phase: "running" },
  done: { phase: "done", report: "" },
  conflict: { phase: "conflict" },
  uncertain: { phase: "uncertain" },
  failed: { phase: "failed" },
} as const satisfies Record<StoredClaim["phase"], ClaimPhase>;

test("阶段视图仅公开对应的字段且不改变扁平工单记录", () => {
  assert.deepEqual(Object.keys(views), Object.keys(issuePhases));
  for (const expected of Object.values(views)) {
    const stored: StoredClaim = Object.freeze({ ...issue, ...expected, sessionId: "old-session" });
    const encoded = JSON.stringify(stored);
    assert.deepEqual(narrowClaim(stored), expected, stored.phase);
    assert.equal(JSON.stringify(stored), encoded);
  }
});

test("旧阶段缺失操作证据时保留原阶段及字段", () => {
  const legacy: StoredClaim[] = [
    { ...issue, phase: "submitted", target },
    { ...issue, phase: "submitted", pull },
    { ...issue, phase: "waitingDevice", deviceWait },
    { ...issue, phase: "deviceOffered", delivery, deviceWait },
    { ...issue, phase: "readyToPublish", delivery },
    { ...issue, phase: "done" },
    { ...issue, phase: "deliveryFailed" },
  ];
  for (const stored of legacy) {
    const original = structuredClone(stored);
    assert.equal(narrowClaim(Object.freeze(stored)), undefined, stored.phase);
    assert.deepEqual(stored, original);
  }
});

// 编译器拒绝通过已发布视图读取待发布候选。
type Assert<T extends true> = T;
export type SubmittedHasNoPrepared = Assert<
  "prepared" extends keyof Extract<ClaimPhase, { phase: "submitted" }> ? false : true
>;
