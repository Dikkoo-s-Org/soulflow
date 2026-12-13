import assert from "node:assert/strict";
import {
  deliveryReviewPacketId, type DeliveryReviewer, type DeliveryReviewPacket, type DeliveryReviewReceipt, reviewDelivery,
} from "../../../src/planning/delivery-review.mts";

const sha = "a".repeat(40);
export const packet: DeliveryReviewPacket = {
  key: { repo: "test/souflow", issue: 33, issueRevision: "b".repeat(64), pull: 34, head: sha, mergeBase: "c".repeat(40),
    plan: { id: "approved-plan", version: 2, quality: { policy: 1, flowDigest: "flow", batchDigest: "batch" } },
    verification: { digest: "d".repeat(64), integration: "device-acceptance-v1", observedAt: "2026-12-01T00:00:00Z",
      expiresAt: "2026-12-08T00:00:00Z" } },
  request: "让成员在自己的设备上连接工作台",
  criteria: [
    { criterion: "AC-1", text: "自己的设备重新上线", procedure: "关闭进程并重连", expected: "显示在线" },
    { criterion: "AC-2", text: "撤销的设备无法重连", procedure: "撤销凭据后重连", expected: "拒绝登录" },
    { criterion: "AC-3", text: "连接详情显示设备名称", procedure: "打开已连接设备的详情", expected: "显示 Mac-2" },
  ],
  evidence: [
    { id: "src/devices.mts", kind: "change", text: "+if (isRevoked) return deny() // 403" },
    { id: "reconnect", kind: "verification", criteria: ["AC-1"], outcome: "pass", text: "重连后显示在线" },
    { id: "revocation", kind: "verification", criteria: ["AC-2"], text: "重连返回拒绝登录（403）" },
    { id: "device-name", kind: "verification", criteria: ["AC-3"], outcome: "pass", text: "连接详情显示 Mac-2" },
  ],
};

export function code(status: "pass" | "block" = "pass") {
  return JSON.stringify({ status, summary: status === "block" ? "数据库失败路径缺少测试" : "实现覆盖关键路径",
    evidence: [{ ref: "src/devices.mts", quote: "if (isRevoked) return deny()" }] });
}
export function requirements(status: "pass" | "block" = "pass", useWrongTest = false) {
  return JSON.stringify({ criteria: [
    { criterion: "AC-1", status: "pass", summary: "重新连接后上线",
      evidence: [{ ref: "criterion:AC-1", quote: "重新上线" }, { ref: "reconnect", quote: "显示在线" }] },
    { criterion: "AC-2", status, summary: status === "block" ? "遗漏撤销后的再次登录检查" : "撤销后拒绝连接",
      evidence: [{ ref: "criterion:AC-2", quote: "无法重连" }, ...(status === "block" ? [] : [
        useWrongTest ? { ref: "reconnect", quote: "显示在线" } : { ref: "revocation", quote: "拒绝登录" },
      ])] },
    { criterion: "AC-3", status: "pass", summary: "设备详情有名称",
      evidence: [{ ref: "criterion:AC-3", quote: "显示设备名称" }, { ref: "device-name", quote: "显示 Mac-2" }] },
  ] });
}

export function runReviews(implementation: string, product: string, snapshot = packet) {
  return reviewDelivery(snapshot, async axis => axis === "implementation" ? implementation : product,
    new AbortController().signal);
}

export function expectedReceipt(status: DeliveryReviewReceipt["status"], implementation?: string, product?: string) {
  return { packetId: deliveryReviewPacketId(packet), key: packet.key, status,
    ...(implementation === undefined ? {} : { implementation: JSON.parse(implementation) }),
    ...(product === undefined ? {} : { requirements: JSON.parse(product) }) };
}

export const eligibilityTarget = { repo: packet.key.repo, pull: packet.key.pull, head: packet.key.head };

export function freezeEligibilityInput<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeEligibilityInput(child);
    Object.freeze(value);
  }
  return value;
}

export function editReply(raw: string, path: readonly (string | number)[], edit: (item: Record<string, unknown>) => void) {
  const root: Record<string, unknown> = JSON.parse(raw);
  let item = root;
  for (const key of path) item = item[key] as Record<string, unknown>;
  edit(item);
  return JSON.stringify(root);
}

export function mismatch(raw: string, row: number, quote = 0) {
  return editReply(raw, ["criteria", row, "evidence", quote], item => { item.quote = `错配引文 ${row}`; });
}

export function selectRows(...ids: string[]) {
  const { criteria }: NonNullable<DeliveryReviewReceipt["requirements"]> = JSON.parse(requirements());
  return JSON.stringify({ criteria: ids.map(id => {
    const row = criteria.find(item => item.criterion === id);
    assert.ok(row);
    return row;
  }) });
}

export type ReviewReply = string | undefined | (() => Promise<string | undefined>);

export function recordReviews(implementation: ReviewReply, first: string, corrected?: ReviewReply,
  snapshot = packet, retry?: ReviewReply) {
  const calls: Parameters<DeliveryReviewer>[] = [];
  const signal = new AbortController().signal;
  let implementationCalls = 0;
  const receipt = reviewDelivery(snapshot, async (...args) => {
    calls.push(args);
    const reply = args[0] === "implementation"
      ? (++implementationCalls === 1 ? implementation : retry)
      : args[4] ? corrected : first;
    return typeof reply === "function" ? reply() : reply;
  }, signal, "delivery-flow");
  return { calls, receipt, signal };
}

export const correctionReason = "引用编号及引文长度有效，但引文未逐字出现在对应的固定证据中。";
export const brokenImplementation = '{"summary":"损坏的实现复核输出",';
export const invalidImplementationReplies = [
  ["结构错误", editReply(code(), [], item => { item.extra = true; }), undefined],
  ["可解析的空值", "null", undefined],
  ["说明为空", editReply(code(), [], item => { item.summary = "  "; }), undefined],
  ["错误引文", code().replace("return deny()", "return allow()"), undefined],
  ["缺少当前变更证据", editReply(code(), [], item => {
    item.evidence = [{ ref: "reconnect", quote: "显示在线" }];
  }), undefined],
  ["无输出", undefined, undefined],
  ["空字符串", "", undefined],
  ["纯空白", " \t\r\n", undefined],
  ["执行异常", () => Promise.reject(Error("实现复核执行失败")), undefined],
  ["执行器直接抛出 SyntaxError", () => { throw new SyntaxError("执行器内部解析失败"); }, undefined],
] as const;

export function assertReviewInputs(calls: Parameters<DeliveryReviewer>[], snapshot: DeliveryReviewPacket,
  signal: AbortSignal, implementationCount: number, requirementsCount: number) {
  const copies = [snapshot];
  assert.equal(calls.length, implementationCount + requirementsCount);
  if (calls.length) assert.deepEqual(calls.slice(0, 2).map(call => call[0]), ["implementation", "requirements"]);
  for (const axis of ["implementation", "requirements"] as const) {
    const attempts = calls.filter(call => call[0] === axis);
    assert.equal(attempts.length, axis === "implementation" ? implementationCount : requirementsCount);
    for (const [index, args] of attempts.entries()) {
      const copy = args[1];
      assert.ok(copy);
      assert.deepEqual(copy, snapshot);
      for (const previous of copies) {
        assert.notEqual(copy, previous);
        assert.notEqual(copy.key, previous.key);
        assert.notEqual(copy.criteria, previous.criteria);
        assert.notEqual(copy.evidence, previous.evidence);
        assert.notEqual(copy.evidence[0], previous.evidence[0]);
      }
      copies.push(copy);
      assert.equal(args[2], signal);
      assert.equal(args[3], "delivery-flow");
      assert.deepEqual(args.slice(4), axis === "requirements" && index === 1
        ? [{ criterionIds: ["AC-2"], reason: correctionReason }] : []);
    }
  }
  assert.deepEqual(snapshot, packet);
}
