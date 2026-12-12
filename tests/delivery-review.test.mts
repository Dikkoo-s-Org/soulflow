import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createCodexDeliveryReviewer } from "../src/workbench/review-adapters/delivery.mts";
import { deliveryReviewEligibility, deliveryReviewPacketId, type DeliveryReviewer, type DeliveryReviewPacket,
  type DeliveryReviewReceipt, reviewDelivery } from "../src/planning/delivery-review.mts";

const sha = "a".repeat(40);
const packet: DeliveryReviewPacket = {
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
    { criterion: "AC-3", status: "pass", summary: "设备详情有名称",
      evidence: [{ ref: "criterion:AC-3", quote: "显示设备名称" }, { ref: "device-name", quote: "显示 Mac-2" }] },
  ] });
}

function runReviews(implementation: string, product: string, snapshot = packet) {
  return reviewDelivery(snapshot, async axis => axis === "implementation" ? implementation : product,
    new AbortController().signal);
}

function expectedReceipt(status: DeliveryReviewReceipt["status"], implementation?: string, product?: string) {
  return { packetId: deliveryReviewPacketId(packet), key: packet.key, status,
    ...(implementation === undefined ? {} : { implementation: JSON.parse(implementation) }),
    ...(product === undefined ? {} : { requirements: JSON.parse(product) }) };
}

const eligibilityTarget = { repo: packet.key.repo, pull: packet.key.pull, head: packet.key.head };

test("AC-1 当前提交的双侧完整通过回执具备资格", async () => {
  const receipt = await runReviews(code(), requirements());
  assert.deepEqual(receipt, expectedReceipt("pass", code(), requirements()));
  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receipt), { eligible: true, reasons: [] });
});

test("AC-2 提交更新后旧回执失效，当前回执补齐后恢复资格", async () => {
  const forTarget = (target: typeof eligibilityTarget) => runReviews(code(), requirements(), {
    ...packet, key: { ...packet.key, ...target },
  });
  const receiptA = await forTarget(eligibilityTarget);
  const history = [receiptA];
  const originalHistory = structuredClone(history);
  const targetB = { ...eligibilityTarget, head: "e".repeat(40) };
  const otherRepo = { ...eligibilityTarget, repo: "other/souflow" };
  const otherPull = { ...eligibilityTarget, pull: eligibilityTarget.pull + 1 };

  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receiptA), { eligible: true, reasons: [] });
  assert.deepEqual(deliveryReviewEligibility(targetB, receiptA), { eligible: false, reasons: [{ code: "head-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, await forTarget(otherRepo)),
    { eligible: false, reasons: [{ code: "repo-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, await forTarget(otherPull)),
    { eligible: false, reasons: [{ code: "pull-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility({ ...targetB, repo: otherRepo.repo, pull: otherPull.pull }, receiptA),
    { eligible: false, reasons: [{ code: "repo-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility({ ...targetB, pull: otherPull.pull }, receiptA),
    { eligible: false, reasons: [{ code: "pull-mismatch" }] });
  assert.deepEqual(deliveryReviewEligibility(targetB, await forTarget(targetB)), { eligible: true, reasons: [] });
  assert.deepEqual(history, originalHistory);
});

test("AC-3 无回执、分项缺席与空需求数组分别报告缺证", async () => {
  const implementation = code();
  const product = requirements();
  const emptyRequirements: DeliveryReviewReceipt = {
    ...expectedReceipt("incomplete", implementation), requirements: { criteria: [] },
  };
  const missingImplementation = { code: "missing-implementation" };
  const missingRequirements = { code: "missing-requirements" };
  const cases = [
    [undefined, [{ code: "missing-receipt" }]],
    [expectedReceipt("incomplete", undefined, product), [missingImplementation]],
    [expectedReceipt("incomplete", implementation), [missingRequirements]],
    [expectedReceipt("incomplete"), [missingImplementation, missingRequirements]],
    [emptyRequirements, [missingRequirements]],
    [await runReviews(implementation.replace("return deny()", "return allow()"), product), [missingImplementation]],
    [await runReviews(implementation, requirements("pass", true)), [missingRequirements]],
    [await runReviews(editReply(implementation, [], item => { item.extra = true; }), product), [missingImplementation]],
    [await runReviews(implementation, editReply(product, ["criteria", 0], item => { item.extra = true; })), [missingRequirements]],
  ] as const;
  for (const [receipt, reasons] of cases) {
    assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receipt), { eligible: false, reasons });
  }
});

test("AC-4 全部拦截按回执顺序保留，缺证和状态矛盾依次追加", () => {
  const implementation = code();
  const product = requirements();
  const blockedCode = code("block");
  const blockedProduct = requirements("block");
  const { criteria }: NonNullable<DeliveryReviewReceipt["requirements"]> = JSON.parse(blockedProduct);
  const allBlocked = JSON.stringify({ criteria: criteria.reverse().map(row => ({ ...row, status: "block" })) });
  const implementationBlocked = { code: "implementation-blocked" };
  const requirementBlocked = { code: "requirement-blocked", criterion: "AC-2" };
  const missingImplementation = { code: "missing-implementation" };
  const missingRequirements = { code: "missing-requirements" };
  const inconsistent = { code: "inconsistent-status" };
  const cases = [
    [expectedReceipt("block", blockedCode, product), [implementationBlocked]],
    [expectedReceipt("block", implementation, blockedProduct), [requirementBlocked]],
    [expectedReceipt("block", blockedCode, blockedProduct), [implementationBlocked, requirementBlocked]],
    [expectedReceipt("block", blockedCode, allBlocked), [implementationBlocked,
      { ...requirementBlocked, criterion: "AC-3" }, requirementBlocked, { ...requirementBlocked, criterion: "AC-1" }]],
    [expectedReceipt("block", blockedCode), [implementationBlocked, missingRequirements]],
    [expectedReceipt("block", undefined, blockedProduct), [requirementBlocked, missingImplementation]],
    [expectedReceipt("pass", blockedCode, blockedProduct), [implementationBlocked, requirementBlocked, inconsistent]],
    [expectedReceipt("pass", undefined, product), [missingImplementation, inconsistent]],
    [expectedReceipt("incomplete", blockedCode), [implementationBlocked, missingRequirements, inconsistent]],
    [expectedReceipt("block", implementation), [missingRequirements, inconsistent]],
    [expectedReceipt("incomplete", implementation, product), [inconsistent]],
    [expectedReceipt("block", implementation, product), [inconsistent]],
  ] as const;
  for (const [receipt, reasons] of cases) {
    assert.deepEqual(deliveryReviewEligibility(eligibilityTarget, receipt), { eligible: false, reasons });
  }
});

function freezeEligibilityInput<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeEligibilityInput(child);
    Object.freeze(value);
  }
  return value;
}

test("AC-5 重复查询冻结输入得到相同结果，且不修改历史或启动复核", async () => {
  const targetB = { ...eligibilityTarget, head: "e".repeat(40) };
  const a = recordReviews(code(), requirements());
  const b = recordReviews(code(), requirements(), undefined, { ...packet, key: { ...packet.key, head: targetB.head } });
  const inputs = freezeEligibilityInput(structuredClone({
    targetA: eligibilityTarget, targetB,
    history: [await a.receipt, await b.receipt, expectedReceipt("block", code("block"), requirements("block")),
      expectedReceipt("incomplete", code())] as const,
  }));
  const original = structuredClone(inputs);
  const callsBefore = [a.calls.length, b.calls.length];
  assert.deepEqual(callsBefore, [2, 2]);
  const query = () => [deliveryReviewEligibility(inputs.targetA),
    deliveryReviewEligibility(inputs.targetA, inputs.history[0]), deliveryReviewEligibility(inputs.targetB, inputs.history[0]),
    deliveryReviewEligibility(inputs.targetB, inputs.history[1]), deliveryReviewEligibility(inputs.targetA, inputs.history[2]),
    deliveryReviewEligibility(inputs.targetA, inputs.history[3])];
  const first = query();
  const second = query();
  assert.deepEqual(second, first);
  for (const [index, result] of second.entries()) assert.notEqual(result.reasons, first[index]?.reasons);
  assert.deepEqual(inputs, original);
  assert.deepEqual([a.calls.length, b.calls.length], callsBefore);
});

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

function mismatch(raw: string, row: number, quote = 0) {
  return editReply(raw, ["criteria", row, "evidence", quote], item => { item.quote = `错配引文 ${row}`; });
}

function selectRows(...ids: string[]) {
  const { criteria }: NonNullable<DeliveryReviewReceipt["requirements"]> = JSON.parse(requirements());
  return JSON.stringify({ criteria: ids.map(id => {
    const row = criteria.find(item => item.criterion === id);
    assert.ok(row);
    return row;
  }) });
}

type ReviewReply = string | undefined | (() => Promise<string | undefined>);

function recordReviews(implementation: ReviewReply, first: string, corrected?: ReviewReply,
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

const correctionReason = "引用编号及引文长度有效，但引文未逐字出现在对应的固定证据中。";
const brokenImplementation = '{"summary":"损坏的实现复核输出",';
const invalidImplementationReplies = [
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

function assertReviewInputs(calls: Parameters<DeliveryReviewer>[], snapshot: DeliveryReviewPacket,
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

type StartReviewAttempt = NonNullable<Parameters<typeof createCodexDeliveryReviewer>[3]>;
type AttemptResult = Awaited<ReturnType<StartReviewAttempt>["finished"]>;

function controlledReviewer() {
  const attempts: { options: Parameters<StartReviewAttempt>[0]; complete: (reply: string) => void; closes: number }[] = [];
  const startAttempt: StartReviewAttempt = options => {
    let output: string | undefined;
    let finish!: (result: AttemptResult) => void;
    const finished = new Promise<AttemptResult>(resolve => { finish = resolve; });
    const task = { options, closes: 0, complete(reply: string) { output = reply; finish("completed"); } };
    attempts.push(task);
    return { finished, output: () => output, close() { task.closes++; finish("failed" as AttemptResult); } } as ReturnType<StartReviewAttempt>;
  };
  return { attempts, reviewer: createCodexDeliveryReviewer("fixed-workspace", 60_000, "review-model", startAttempt) };
}

test("AC-1 · 实现侧 JSON 重试通过 Codex 适配器复用原始材料和参数，二次失败后结束", async t => {
  for (const [name, reply, status, implementation] of [
    ["二次通过", code(), "pass", code()],
    ["二次语法错误", brokenImplementation, "incomplete", undefined],
  ] as const) {
    await t.test(`AC-1 · Codex 适配器的实现侧 JSON 重试 · ${name}`, async () => {
      const controller = new AbortController();
      const { attempts, reviewer } = controlledReviewer();
      const snapshot = freezeEligibilityInput(structuredClone(packet));
      const originalId = deliveryReviewPacketId(snapshot);
      const result = reviewDelivery(snapshot, (...args) => {
        const [axis, copy] = args;
        assert.deepEqual(copy, snapshot);
        const response = reviewer(...args);
        if (axis === "implementation" && attempts.length === 1) {
          copy.key.head = "f".repeat(40);
          const evidence = copy.evidence[0];
          assert.ok(evidence);
          evidence.text = "仅修改首轮调用的副本";
        }
        return response;
      }, controller.signal, "delivery-flow");
      try {
        await nextTurn();
        assert.equal(attempts.length, 2);
        const [first, product] = attempts;
        assert.ok(first && product);
        product.complete(requirements());
        first.complete(brokenImplementation);
        await nextTurn();
        assert.equal(attempts.length, 3);
        const retry = attempts[2];
        assert.ok(retry);
        assert.equal(retry.options.untrustedContext, JSON.stringify({ key: snapshot.key, evidence: snapshot.evidence }));
        assert.deepEqual(retry.options, { ...first.options, onEvent: retry.options.onEvent });
        retry.complete(reply);
        assert.deepEqual(await result, expectedReceipt(status, implementation, requirements()));
        assert.equal(attempts.length, 3);
        assert.equal(deliveryReviewPacketId(snapshot), originalId);
        assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
      } finally {
        controller.abort();
        await result.catch(() => {});
      }
    });
  }
});

test("AC-2 · 实现侧 JSON 重试在首次调用前、重试前和重试中均可取消", async t => {
  for (const stage of ["首次调用前", "重试前", "重试中"] as const) {
    await t.test(`AC-2 · 实现侧 JSON 重试取消 · ${stage}`, async () => {
      const controller = new AbortController();
      const reason = Error(stage);
      const snapshot = freezeEligibilityInput(structuredClone(packet));
      const originalId = deliveryReviewPacketId(snapshot);
      const { attempts, reviewer } = controlledReviewer();
      const calls: Parameters<DeliveryReviewer>[] = [];
      if (stage === "首次调用前") controller.abort(reason);
      const checked = assert.rejects(reviewDelivery(snapshot, async (...args) => {
        calls.push(args);
        const reply = await reviewer(...args);
        if (stage === "重试前" && args[0] === "implementation") controller.abort(reason);
        return reply;
      }, controller.signal, "delivery-flow"), error => error === reason);
      try {
        await nextTurn();
        assert.equal(attempts.length, stage === "首次调用前" ? 0 : 2);
        attempts[0]?.complete(brokenImplementation);
        if (stage === "重试中") {
          await nextTurn();
          assert.equal(attempts.length, 3);
          controller.abort(reason);
        }
        await checked;
        assertReviewInputs(calls, snapshot, controller.signal,
          stage === "首次调用前" ? 0 : stage === "重试前" ? 1 : 2, stage === "首次调用前" ? 0 : 1);
        assert.deepEqual(attempts.map(task => task.closes), stage === "首次调用前" ? [] : stage === "重试前" ? [0, 1] : [0, 1, 1]);
        assert.equal(deliveryReviewPacketId(snapshot), originalId);
        assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
      } finally {
        controller.abort(reason);
      }
    });
  }
});

test("AC-2 · 实现侧 JSON 重试与需求侧纠正独立并行，双方沿用各自的只读上下文", async () => {
  const controller = new AbortController();
  const { attempts, reviewer } = controlledReviewer();
  const calls: Parameters<DeliveryReviewer>[] = [];
  const snapshot = freezeEligibilityInput(structuredClone(packet));
  const originalId = deliveryReviewPacketId(snapshot);
  const result = reviewDelivery(snapshot, (...args) => {
    calls.push(args);
    return reviewer(...args);
  }, controller.signal, "delivery-flow");
  try {
    await nextTurn();
    assert.equal(attempts.length, 2);
    attempts[0]?.complete(brokenImplementation);
    await nextTurn();
    assert.deepEqual(calls.map(call => call[0]), ["implementation", "requirements", "implementation"]);
    const first = attempts[0]?.options;
    const retry = attempts[2]?.options;
    assert.ok(first && retry);
    assert.equal(retry.untrustedContext, JSON.stringify({ key: snapshot.key, evidence: snapshot.evidence }));
    assert.equal(retry.prompt, first.prompt);
    assert.deepEqual(retry.outputSchema, first.outputSchema);
    assert.equal(retry.outputMaxBytes, first.outputMaxBytes);
    assert.equal(retry.workspace, first.workspace);
    assert.equal(retry.model, first.model);
    assert.equal(retry.admissionGroup, "delivery-flow");
    assert.equal(retry.localLoginOnly, true);
    assert.equal(retry.disableWebSearch, true);
    attempts[1]?.complete(mismatch(requirements(), 1));
    await nextTurn();
    assert.equal(attempts.length, 4);
    assertReviewInputs(calls, snapshot, controller.signal, 2, 2);
    attempts[3]?.complete(selectRows("AC-2"));
    attempts[2]?.complete(code("block"));
    assert.deepEqual(await result, expectedReceipt("block", code("block"), requirements()));
    assertReviewInputs(calls, snapshot, controller.signal, 2, 2);
    assert.equal(deliveryReviewPacketId(snapshot), originalId);
    assert.deepEqual(attempts.map(task => task.closes), [0, 0, 0, 0]);
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  } finally {
    controller.abort();
    await result.catch(() => {});
  }
});

test("AC-3 首次调用前、纠正前和纠正中取消，关闭活动任务并清理监听", async t => {
  for (const stage of ["首次调用前", "纠正前", "纠正中"] as const) {
    await t.test(stage, async () => {
      const controller = new AbortController();
      const reason = Error(stage);
      const { attempts, reviewer } = controlledReviewer();
      if (stage === "首次调用前") controller.abort(reason);
      const checked = assert.rejects(reviewDelivery(packet, async (...args) => {
        const reply = await reviewer(...args);
        if (stage === "纠正前" && args[0] === "requirements" && !args[4]) controller.abort(reason);
        return reply;
      }, controller.signal), error => error === reason);
      try {
        await nextTurn();
        assert.equal(attempts.length, stage === "首次调用前" ? 0 : 2);
        attempts[0]?.complete(code());
        attempts[1]?.complete(mismatch(requirements(), 1));
        if (stage === "纠正中") {
          await nextTurn();
          assert.equal(attempts.length, 3);
          controller.abort(reason);
        }
        await checked;
        assert.deepEqual(attempts.map(task => task.closes), stage === "首次调用前" ? [] : stage === "纠正前" ? [0, 0] : [0, 0, 1]);
        assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
      } finally {
        controller.abort(reason);
      }
    });
  }
});

test("AC-4 实际 Codex 适配器并行启动独立首轮，纠正沿用固定上下文和只读配置", async () => {
  const controller = new AbortController();
  const { attempts, reviewer } = controlledReviewer();
  const inputs: Parameters<DeliveryReviewer>[] = [];
  const originalId = deliveryReviewPacketId(packet);
  const result = reviewDelivery(packet, (...args) => {
    inputs.push(args);
    return reviewer(...args);
  }, controller.signal, "delivery-flow");
  try {
    await nextTurn();
    assert.deepEqual(inputs.map(input => input[0]), ["implementation", "requirements"]);
    assert.equal(attempts.length, 2);
    assert.deepEqual(inputs.map(input => input[1]), [packet, packet]);
    assert.notEqual(inputs[0]?.[1], inputs[1]?.[1]);
    assert.equal(attempts[0]?.options.untrustedContext, JSON.stringify({ key: packet.key, evidence: packet.evidence }));
    attempts[0]?.complete(code());
    await nextTurn();
    assert.equal(attempts.length, 2);
    attempts[1]?.complete(mismatch(requirements(), 1));
    await nextTurn();
    assert.deepEqual(inputs.map(input => input[0]), ["implementation", "requirements", "requirements"]);
    assert.equal(attempts.length, 3);
    const first = attempts[1]?.options;
    const repair = attempts[2]?.options;
    assert.ok(first && repair);
    assert.equal(first.untrustedContext, JSON.stringify(packet));
    assert.match(first.prompt, /quote 从 criteria 中同一编号的 text 字段逐字复制/);
    assert.match(first.prompt, /procedure 和 expected 用于判断，不能作为 criterion 引文/);
    assert.equal(repair.untrustedContext, first.untrustedContext);
    assert.deepEqual(inputs[2]?.[1], packet);
    assert.notEqual(inputs[2]?.[1], inputs[1]?.[1]);
    assert.equal(repair.prompt, [first.prompt, `纠正原因：${correctionReason}`,
      '只返回下列验收编号的完整结论，每个编号恰好一次：["AC-2"]。'].join("\n"));
    for (const { options } of attempts) {
      assert.equal(options.workspace, "fixed-workspace");
      assert.equal(options.model, "review-model");
      assert.equal(options.admissionGroup, "delivery-flow");
      assert.equal(options.localLoginOnly, true);
      assert.equal(options.disableWebSearch, true);
    }
    assert.deepEqual(repair.outputSchema, first.outputSchema);
    assert.equal(repair.outputMaxBytes, first.outputMaxBytes);
    attempts[2]?.complete(selectRows("AC-2"));
    const receipt = await result;
    assert.equal(deliveryReviewPacketId(packet), originalId);
    assert.equal(receipt.packetId, originalId);
    assert.deepEqual(receipt, expectedReceipt("pass", code(), requirements()));
    assert.deepEqual(attempts.map(attempt => attempt.closes), [0, 0, 0]);
    assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
  } finally {
    controller.abort();
    await result.catch(() => {});
  }
});
