import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { deliveryReviewPacketId, type DeliveryReviewPacket } from "../../../src/planning/delivery-review.mts";
import {
  packet, code, requirements, expectedReceipt, freezeEligibilityInput, editReply, mismatch, selectRows, type ReviewReply, recordReviews, correctionReason, brokenImplementation, invalidImplementationReplies, assertReviewInputs,
} from "./fixtures.mts";

async function checkImplementationReplies(first: ReviewReply, retry: ReviewReply,
  count: number, implementationStatus: "pass" | "block" | undefined) {
  const snapshot = freezeEligibilityInput(structuredClone(packet));
  const originalId = deliveryReviewPacketId(snapshot);
  for (const [productStatus, needsCorrection] of [["pass", false], ["block", false], ["pass", true], ["block", true]] as const) {
    const product = requirements(productStatus);
    const initial = needsCorrection ? mismatch(product, 1) : product;
    const correction = needsCorrection ? JSON.stringify({ criteria: [JSON.parse(product).criteria[1]] }) : undefined;
    const { calls, receipt, signal } = recordReviews(first, initial, correction, snapshot, retry);
    const result = await receipt;
    assertReviewInputs(calls, snapshot, signal, count, needsCorrection ? 2 : 1);
    assert.equal(deliveryReviewPacketId(snapshot), originalId);
    assert.equal(result.packetId, originalId);
    const status = implementationStatus === "block" || productStatus === "block" ? "block"
      : implementationStatus === "pass" ? "pass" : "incomplete";
    assert.deepEqual(result, expectedReceipt(status, implementationStatus && code(implementationStatus), product));
    assert.deepEqual(getEventListeners(signal, "abort"), []);
  }
}

test("AC-1 · 实现侧 JSON 重试仅执行一次并完整校验第二次结果", async t => {
  const cases = [
    ["合法通过", code(), "pass"],
    ["合法阻塞", code("block"), "block"],
    ["再次损坏", brokenImplementation, undefined],
    ...invalidImplementationReplies,
  ] as const;
  for (const [name, reply, status] of cases) {
    await t.test(`AC-1 · 实现侧 JSON 重试结果校验 · ${name}`, () => checkImplementationReplies(brokenImplementation, reply, 2, status));
  }
});

test("AC-2 · 实现侧 JSON 重试仅由非空首答的语法错误触发，需求侧独立复核与纠正", async t => {
  const cases = [
    ["合法通过", code(), "pass"],
    ["合法阻塞", code("block"), "block"],
    ...invalidImplementationReplies,
  ] as const;
  for (const [name, reply, status] of cases) {
    await t.test(`AC-2 · 实现侧 JSON 重试触发条件 · ${name}`, () => checkImplementationReplies(reply, code(), 1, status));
  }
});

test("AC-1 单项错配只纠正目标，保留其余结论、顺序及固定版本", async () => {
  const first = mismatch(requirements(), 1);
  const { calls, receipt } = recordReviews(code(), first, selectRows("AC-2"));
  const result = await receipt;
  assert.deepEqual(calls.map(([axis, , , flowId, correction]) => [axis, flowId, correction]), [
    ["implementation", "delivery-flow", undefined],
    ["requirements", "delivery-flow", undefined],
    ["requirements", "delivery-flow", { criterionIds: ["AC-2"], reason: correctionReason }],
  ]);
  assert.deepEqual(calls[2]?.[1], packet);
  assert.deepEqual(result, expectedReceipt("pass", code(), requirements()));
  const original = JSON.parse(first).criteria;
  assert.deepEqual(result.requirements?.criteria.filter(row => row.criterion !== "AC-2"), [original[0], original[2]]);
});

test("AC-2 双项一次纠正并原位合并，已有阻塞保留，合法首答无需追加", async () => {
  const twoMismatches = (raw: string) => mismatch(mismatch(raw, 0), 2, 1);
  const corrected = selectRows("AC-3", "AC-1");
  for (const status of ["pass", "block"] as const) {
    const valid = requirements(status);
    const { calls, receipt } = recordReviews(code(), twoMismatches(valid), corrected);
    assert.deepEqual(await receipt, expectedReceipt(status, code(), valid));
    assert.deepEqual(calls.map(call => call[0]), ["implementation", "requirements", "requirements"]);
    assert.deepEqual(calls[2]?.[4]?.criterionIds, ["AC-1", "AC-3"]);
  }
  const valid = recordReviews(code(), requirements());
  assert.deepEqual(await valid.receipt, expectedReceipt("pass", code(), requirements()));
  assert.equal(valid.calls.length, 2);
});

test("AC-2 纠正失败后只保留实现回执，有效阻塞优先", async t => {
  const reversed = selectRows("AC-3", "AC-1");
  const cases = [
    ["再次错配", mismatch(reversed, 0)],
    ["缺项", selectRows("AC-1")],
    ["重复", selectRows("AC-3", "AC-3")],
    ["未知编号", editReply(reversed, ["criteria", 0], item => { item.criterion = "AC-9"; })],
    ["夹带非目标项", selectRows("AC-3", "AC-2", "AC-1")],
    ["超时", () => Promise.reject(Error("复核任务超时"))],
    ["无输出", undefined],
  ] as const;
  for (const [name, corrected] of cases) {
    await t.test(name, async () => {
      for (const status of ["pass", "block"] as const) {
        const { calls, receipt } = recordReviews(code(status), mismatch(mismatch(requirements(), 0), 2), corrected);
        assert.deepEqual(await receipt, expectedReceipt(status === "block" ? "block" : "incomplete", code(status)));
        assert.deepEqual(calls.map(call => call[0]), ["implementation", "requirements", "requirements"]);
      }
    });
  }
});

test("AC-3 其他错误及混合错误禁止纠正，兼容同源不同引文和既有回执", async t => {
  const raw = requirements();
  const row = ["criteria", 1] as const;
  const quote = [...row, "evidence", 1] as const;
  const replace = (key: string, value: unknown) => editReply(raw, row, item => { item[key] = value; });
  const withOutcome = (outcome: "partial" | "fail"): DeliveryReviewPacket => ({ ...packet,
    evidence: packet.evidence.map(item => item.kind === "verification" && item.id === "revocation" ? { ...item, outcome } : item) });
  const cases = [
    ["缺少运行证据", replace("evidence", [{ ref: "criterion:AC-2", quote: "无法重连" }])],
    ["证据错绑", requirements("pass", true)],
    ["partial", raw, withOutcome("partial")],
    ["fail", raw, withOutcome("fail")],
    ["未知引用", editReply(raw, quote, item => { item.ref = "unknown"; })],
    ["重复引文", editReply(raw, row, item => { const evidence = item.evidence as unknown[]; evidence.push(evidence[1]); })],
    ["引文过短", editReply(raw, quote, item => { item.quote = "短"; })],
    ["引文过长", editReply(raw, quote, item => { item.quote = "长".repeat(241); })],
    ["错误字段", replace("summary", 42)],
    ["非法结构", replace("evidence", {})],
    ["重复编号", replace("criterion", "AC-1")],
    ["未知编号", replace("criterion", "AC-9")],
    ["缺少编号", selectRows("AC-1", "AC-3")],
  ] as const;
  for (const [name, invalid, snapshot = packet] of cases) {
    await t.test(name, async () => {
      const last = name === "缺少编号" ? 1 : 2;
      for (const input of [invalid, mismatch(invalid, 0), mismatch(invalid, last)]) {
        const { calls, receipt } = recordReviews(code(), input, undefined, snapshot);
        assert.deepEqual(await receipt, { ...expectedReceipt("incomplete", code()), packetId: deliveryReviewPacketId(snapshot) });
        assert.deepEqual(calls.map(call => call[0]), ["implementation", "requirements"]);
      }
    });
  }
  const wrongBinding = recordReviews(code(), mismatch(requirements("pass", true), 1));
  assert.deepEqual(await wrongBinding.receipt, expectedReceipt("incomplete", code()));
  assert.equal(wrongBinding.calls.length, 2);
  const distinct = editReply(raw, row, item => {
    const evidence = item.evidence as unknown[];
    evidence.push({ ref: "revocation", quote: "403" });
  });
  const valid = recordReviews(code(), distinct);
  assert.deepEqual(await valid.receipt, expectedReceipt("pass", code(), distinct));
  assert.equal(valid.calls.length, 2);
});
