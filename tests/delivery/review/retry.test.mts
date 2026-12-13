import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createCodexDeliveryReviewer } from "../../../src/workbench/review-adapters/delivery.mts";
import { deliveryReviewPacketId, type DeliveryReviewer, reviewDelivery } from "../../../src/planning/delivery-review.mts";
import {
  packet, code, requirements, expectedReceipt, freezeEligibilityInput, mismatch, selectRows, correctionReason, brokenImplementation, assertReviewInputs,
} from "./fixtures.mts";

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

test("[AC-1] [Issue #445] 合并前复核与引文纠正区分产品验证和附带交付记录", async () => {
  const { attempts, reviewer } = controlledReviewer();
  const snapshot = structuredClone(packet);
  const criterion = snapshot.criteria[1];
  assert.ok(criterion);
  criterion.procedure += "。交付时取得本次双项复核、CI 终态、授权合并和成员签收记录。";
  const controller = new AbortController();
  try {
    const result = reviewDelivery(snapshot, reviewer, controller.signal);
    await nextTurn();
    assert.equal(attempts.length, 2);
    attempts[0]?.complete(code());
    attempts[1]?.complete(mismatch(requirements(), 1));
    await nextTurn();
    assert.equal(attempts.length, 3);
    attempts[2]?.complete(selectRows("AC-2"));
    assert.equal((await result).status, "pass");
    assert.doesNotMatch(attempts[0]?.options.prompt ?? "", /后续交付记录/);
    for (const { options } of attempts.slice(1)) {
      assert.equal(options.untrustedContext, JSON.stringify(snapshot));
      assert.match(options.prompt, /合并前.*后续交付记录/);
      assert.match(options.prompt, /本次复核.*CI.*授权合并.*成员签收.*不得.*提前/);
      assert.match(options.prompt, /不推断 PR 当前状态/);
      assert.match(options.prompt, /明确要求.*验证.*本次复核前取得.*不得.*豁免/);
      assert.match(options.prompt, /无法区分.*阻塞/);
    }
  } finally { controller.abort(); }
});

test("[AC-2] [Issue #445] 审批是产品行为时，缺失、错项、部分和失败证明都不能放行", async () => {
  for (const outcome of ["missing", "other", "partial", "fail"] as const) {
    const snapshot = structuredClone(packet);
    snapshot.request = "要求真实集成验收，撤销后设备不能重新登录并批准合并。";
    const item = snapshot.criteria[1];
    assert.ok(item);
    item.procedure = "撤销后重新登录并审批合并，回读主干与审批记录。";
    const evidence = snapshot.evidence.find(row => row.id === "revocation");
    assert.ok(evidence?.kind === "verification");
    if (outcome === "missing") snapshot.evidence = snapshot.evidence.filter(row => row !== evidence);
    else if (outcome === "other") evidence.criteria = ["AC-1"];
    else evidence.outcome = outcome;
    const result = await reviewDelivery(snapshot, async axis => axis === "implementation" ? code() : requirements(),
      new AbortController().signal);
    assert.equal(result.status, "incomplete", outcome);
    assert.equal(result.requirements, undefined);
  }
});
