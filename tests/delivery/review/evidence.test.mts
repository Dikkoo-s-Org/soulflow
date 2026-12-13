import assert from "node:assert/strict";
import test from "node:test";
import { type DeliveryReviewPacket, reviewDelivery } from "../../../src/planning/delivery-review.mts";
import { packet, code, requirements, runReviews, expectedReceipt, editReply } from "./fixtures.mts";

test("额外属性使该侧结论缺席，另一侧的完整回执决定整体状态", async t => {
  const cases = [
    ["implementation", "实现顶层", []],
    ["implementation", "实现引文", ["evidence", 0]],
    ["requirements", "需求顶层", []],
    ["requirements", "需求验收项", ["criteria", 0]],
    ["requirements", "需求引文", ["criteria", 0, "evidence", 0]],
  ] as const;
  for (const [axis, label, path] of cases) {
    const invalid = editReply(axis === "implementation" ? code() : requirements(), path, item => { item.extra = true; });
    for (const status of ["pass", "block"] as const) {
      await t.test(`${label}多一个属性，对侧 ${status}`, async () => {
        const overall = status === "pass" ? "incomplete" : "block";
        if (axis === "implementation") {
          const valid = requirements(status);
          assert.deepEqual(await runReviews(invalid, valid), expectedReceipt(overall, undefined, valid));
        } else {
          const valid = code(status);
          assert.deepEqual(await runReviews(valid, invalid), expectedReceipt(overall, valid));
        }
      });
    }
  }
});

test("缺少必填说明或引文为数字时只保留合法侧", async t => {
  for (const axis of ["implementation", "requirements"] as const) {
    const isCode = axis === "implementation";
    const raw = isCode ? code() : requirements();
    const findingPath = isCode ? [] : ["criteria", 1];
    const quotePath = [...findingPath, "evidence", isCode ? 0 : 1];
    const review = (reply: string) => isCode ? runReviews(reply, requirements()) : runReviews(code(), reply);
    const incomplete = isCode ? expectedReceipt("incomplete", undefined, requirements()) : expectedReceipt("incomplete", code());
    await t.test(`${axis} 缺少 summary`, async () => {
      const missing = editReply(raw, findingPath, item => { delete item.summary; });
      assert.deepEqual(await review(missing), incomplete);
    });
    await t.test(`${axis} 同一引文的字符串有效、数字无效`, async () => {
      const valid = editReply(raw, quotePath, item => { item.quote = "403"; });
      assert.deepEqual(await review(valid), expectedReceipt("pass", isCode ? valid : code(), isCode ? requirements() : valid));
      const numeric = editReply(valid, quotePath, item => { item.quote = 403; });
      assert.deepEqual(await review(numeric), incomplete);
    });
  }
});

test("实现和需求分别复核，同一快照上任一维度拦截都不能通过", async () => {
  for (const [implementation, product] of [["pass", "pass"], ["block", "pass"], ["pass", "block"]] as const) {
    const seen: DeliveryReviewPacket[] = [];
    const receipt = await reviewDelivery(packet, async (axis, snapshot) => {
      seen.push(snapshot);
      return axis === "implementation" ? code(implementation) : requirements(product);
    }, new AbortController().signal);
    assert.deepEqual(seen, [packet, packet]);
    assert.notEqual(seen[0], seen[1]);
    const status = implementation === "pass" && product === "pass" ? "pass" : "block";
    assert.deepEqual(receipt, expectedReceipt(status, code(implementation), requirements(product)));
  }
});

test("引用其它验收项的测试或不存在的代码时保留可信的一侧，不能标记通过", async () => {
  const signal = new AbortController().signal;
  const wrongTest = await reviewDelivery(packet, async axis => axis === "implementation" ? code() : requirements("pass", true), signal);
  assert.deepEqual(wrongTest, expectedReceipt("incomplete", code()));
  const falseCode = await reviewDelivery(packet, async axis => axis === "implementation" ? code().replace("return deny()", "return allow()") : requirements(), signal);
  assert.deepEqual(falseCode, expectedReceipt("incomplete", undefined, requirements()));
});

test("同一个文件的两处有效引文可并存，重复同一引文仍会被拦截", async () => {
  const signal = new AbortController().signal;
  const excerpt = { ref: "src/devices.mts", quote: "return deny()" };
  const withQuotes = (quote: string) => JSON.stringify({ ...JSON.parse(code()), evidence: [excerpt, { ...excerpt, quote }] });
  const distinct = await reviewDelivery(packet, async axis => axis === "implementation" ? withQuotes("isRevoked") : requirements(), signal);
  assert.equal(distinct.status, "pass");
  const duplicate = await reviewDelivery(packet, async axis => axis === "implementation" ? withQuotes(excerpt.quote) : requirements(), signal);
  assert.equal(duplicate.status, "incomplete");
});

test("同一 PR 的新提交或验收版本变化产生不同的复核标识", async () => {
  const run = async () => undefined;
  const signal = new AbortController().signal;
  const first = await reviewDelivery(packet, run, signal);
  const head = await reviewDelivery({ ...packet, key: { ...packet.key, head: "e".repeat(40) } }, run, signal);
  const plan = await reviewDelivery({ ...packet, key: { ...packet.key, plan: { ...packet.key.plan, version: 3 } } }, run, signal);
  assert.equal(new Set([first.packetId, head.packetId, plan.packetId]).size, 3);
});
