import assert from "node:assert/strict";
import test from "node:test";
import { deliveryReviewPacketId, type DeliveryReviewPacket, type DeliveryReviewReceipt, reviewDelivery } from "../src/planning/delivery-review.mts";

const sha = "a".repeat(40);
const packet: DeliveryReviewPacket = {
  key: { repo: "test/souflow", issue: 33, issueRevision: "b".repeat(64), pull: 34, head: sha, mergeBase: "c".repeat(40),
    plan: { id: "approved-plan", version: 2, quality: { policy: 1, flowDigest: "flow", batchDigest: "batch" } } },
  request: "让成员在自己的设备上连接工作台",
  criteria: [
    { criterion: "AC-1", text: "自己的设备重新上线", procedure: "关闭进程并重连", expected: "显示在线" },
    { criterion: "AC-2", text: "撤销的设备无法重连", procedure: "撤销凭据后重连", expected: "拒绝登录" },
  ],
  evidence: [
    { id: "src/devices.mts", kind: "change", text: "+if (isRevoked) return deny() // 403" },
    { id: "reconnect", kind: "verification", criteria: ["AC-1"], text: "重连后显示在线" },
    { id: "revocation", kind: "verification", criteria: ["AC-2"], text: "重连返回拒绝登录（403）" },
  ],
};

function code(status: "pass" | "block" = "pass") {
  return JSON.stringify({ status, summary: status === "block" ? "数据库失败路径缺少测试" : "实现覆盖关键路径",
    evidence: [{ ref: "src/devices.mts", quote: "if (isRevoked) return deny()" }] });
}
function requirements(status: "pass" | "block" = "pass", useWrongTest = false) {
  return JSON.stringify({ criteria: [
    { criterion: "AC-1", status: "pass", summary: "重新连接后上线",
      evidence: [{ ref: "criterion:AC-1", quote: "重新上线" }, { ref: "reconnect", quote: "显示在线" }] },
    { criterion: "AC-2", status, summary: status === "block" ? "遗漏撤销后的再次登录检查" : "撤销后拒绝连接",
      evidence: [{ ref: "criterion:AC-2", quote: "无法重连" }, ...(status === "block" ? [] : [
        useWrongTest ? { ref: "reconnect", quote: "显示在线" } : { ref: "revocation", quote: "拒绝登录" },
      ])] },
  ] });
}

function runReviews(implementation: string, product: string) {
  return reviewDelivery(packet, async axis => axis === "implementation" ? implementation : product,
    new AbortController().signal);
}

function expectedReceipt(status: DeliveryReviewReceipt["status"], implementation?: string, product?: string) {
  return { packetId: deliveryReviewPacketId(packet), key: packet.key, status,
    ...(implementation === undefined ? {} : { implementation: JSON.parse(implementation) }),
    ...(product === undefined ? {} : { requirements: JSON.parse(product) }) };
}

function editReply(raw: string, path: readonly (string | number)[], edit: (item: Record<string, unknown>) => void) {
  const root: Record<string, unknown> = JSON.parse(raw);
  let item = root;
  for (const key of path) item = item[key] as Record<string, unknown>;
  edit(item);
  return JSON.stringify(root);
}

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
