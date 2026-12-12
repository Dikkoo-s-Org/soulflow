import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startCodexReadOnlyTask } from "../src/execution/codex/attempt.mts";
import { createCodexQualityReviewer } from "../src/workbench/review-adapters/quality.mts";
import { readDispatchTickets } from "../src/local-dispatch/batch.mts";
import { sha256Hex } from "../src/integrity/sha256.mts";
import { prepareVerifiedDraft, qualityBlock, qualityCurrent, qualityReviewLimits, reviewQuality,
  ReviewFindingFormatError, type QualityPacket } from "../src/planning/tickets/quality.mts";
import { deviceTicketPlan } from "./fixtures/device-ticket-plan.mts";
import { qualityReviewOutput } from "./fixtures/planning-quality.mts";

test("GitHub 新工单要求可演示结果、优先顺序和每项真实前置的理由", async () => {
  const { tickets } = await deviceTicketPlan();
  const candidates = tickets.map(ticket => ({ ...ticket, editPaths: ticket.paths, sources: [] }));
  const allowed = new Set(tickets.flatMap(ticket => ticket.paths));
  const [first, second] = candidates;
  assert.ok(first && second);
  const read = (items: unknown[], github = true) =>
    readDispatchTickets(JSON.stringify({ tickets: items }), ["AC-1", "AC-2"], allowed, "code", undefined, true, 16_000, github);
  assert.deepEqual(read(candidates).map(item => item.delivery), tickets.map(ticket => ticket.delivery));
  assert.throws(() => read([{ ...first, delivery: undefined }, second]), /T1.*可演示结果/);
  assert.throws(() => read([first, { ...second, dependsOn: ["T1"] }]), /T2.*前置说明/);
  const dependent = { ...second, dependsOn: ["T1"],
    delivery: { ...second.delivery, prerequisites: [{ ticket: "T1", reason: "依赖已合并的设备信息接口" }] } };
  assert.doesNotThrow(() => read([first, dependent]));
  assert.throws(() => read([dependent, first]), /前置 T1 必须排在/);
  const cycle = { ...first, dependsOn: ["T2"],
    delivery: { ...first.delivery, prerequisites: [{ ticket: "T2", reason: "依赖上游的状态输出" }] } };
  assert.throws(() => read([cycle, dependent]), /blocked-by-cycle/);
  assert.throws(() => read([first]), /uncovered:AC-2/);
  assert.throws(() => read([first, { ...second, editPaths: first.editPaths }]), /重复分配/);
  assert.doesNotThrow(() => read(candidates.map(item => ({ ...item, delivery: undefined })), false));
});

test("逐单复核必须引用每张工单，并能阻止按技术层拆、虚假依赖和颠倒优先顺序", async () => {
  const fixture = await deviceTicketPlan();
  const [first, second] = fixture.tickets;
  assert.ok(first && second);
  const signal = new AbortController().signal;
  const accepted = fixture.packet(fixture.tickets);
  const passed = await reviewQuality(accepted, fixture.tickets, async () => JSON.stringify(qualityReviewOutput(accepted)), signal);
  assert.equal(qualityBlock(passed), "");
  assert.equal(qualityCurrent(passed, fixture.flow, fixture.tickets), true);
  const variants = [
    { tickets: [{ ...first, instructions: "仅写 CSS，不连接设备数据" }, second], id: first.id, reason: "仅改界面无法演示成员设备列表" },
    { tickets: [first, { ...second, dependsOn: [first.id],
      delivery: { ...second.delivery, prerequisites: [{ ticket: first.id, reason: "列表先显示更方便" }] } }],
      id: second.id, reason: "已有详情可完成撤销，列表不阻塞开工" },
    { tickets: [second, first], id: second.id, reason: "同级顺序颠倒，已确认先交付成员列表" },
  ];
  for (const { tickets, id, reason } of variants) {
    const packet = fixture.packet(tickets);
    const output = qualityReviewOutput(packet);
    assert.ok(output.breakdown);
    const breakdown = output.breakdown.map(finding => finding.ticket === id ? { ...finding, status: "block", summary: reason } : finding);
    const receipt = await reviewQuality(packet, tickets, async () => JSON.stringify({ ...output, breakdown }), signal);
    assert.match(qualityBlock(receipt), new RegExp(reason));
    assert.equal(qualityCurrent(receipt, fixture.flow, tickets), false);
  }
  const output = qualityReviewOutput(accepted);
  const { breakdown, ...withoutBreakdown } = output;
  assert.ok(breakdown);
  await assert.rejects(reviewQuality(accepted, fixture.tickets, async () => JSON.stringify(withoutBreakdown), signal), /未返回完整结果/);
  await assert.rejects(reviewQuality(accepted, fixture.tickets,
    async () => JSON.stringify({ ...output, breakdown: breakdown.slice(0, 1) }), signal), /缺少逐单拆分/);
  const secondCheck = breakdown[1];
  const firstCheck = breakdown[0];
  assert.ok(secondCheck && firstCheck);
  await assert.rejects(reviewQuality(accepted, fixture.tickets,
    async () => JSON.stringify({ ...output, breakdown: [firstCheck, { ...secondCheck, evidence: firstCheck.evidence }] }), signal), /未引用 T2/);
});

test("新建工单的两个验收字段均采用旧编号时也能修正一次", async () => {
  const { tickets } = await deviceTicketPlan();
  const allowed = new Set(tickets.flatMap(ticket => ticket.paths));
  let calls = 0;
  const result = await prepareVerifiedDraft(async feedback => {
    calls++;
    if (calls === 2) assert.match(feedback ?? "", /工单 T1 验收编号必须从本轮资料原样选择：AC-1、AC-2/);
    return JSON.stringify({ tickets: tickets.map(ticket => ({ ...ticket, editPaths: ticket.paths, sources: [],
      ...(calls === 1 && ticket.id === "T1"
        ? { criteria: ["AC-01"], validation: ticket.validation.map(item => ({ ...item, criterion: "AC-01" })) } : {}),
    })) });
  }, output => readDispatchTickets(output, ["AC-1", "AC-2"], allowed, "code", undefined, true, 16_000, true));
  assert.equal(calls, 2);
  assert.deepEqual(result.map(ticket => ticket.criteria), [["AC-1"], ["AC-2"]]);
});

test("逐单复核通过真实适配器协议完整接收超过旧上限的有效结果", async () => {
  const fixture = await deviceTicketPlan();
  const tickets = Array.from({ length: 12 }, (_, i) => {
    const sample = fixture.tickets[i % 2];
    assert.ok(sample);
    return { ...sample, id: `T${i + 1}`, instructions: "设备验收说明".repeat(48) };
  });
  const packet = fixture.packet(tickets);
  const original = qualityReviewOutput(packet);
  const breakdown = tickets.map(({ id }) => {
    const ref = `ticket:${id}`;
    const body = packet.references[ref];
    assert.ok(body);
    return { ticket: id, status: "pass", summary: "逐单核对验收依据".repeat(62),
      evidence: [0, 1, 2].map(start => ({ ref, quote: body.slice(start, start + 240) })) };
  });
  const output = JSON.stringify({ ...original, breakdown }, undefined, 2);
  assert.ok(output.length > 16_384);
  const appServer = fileURLToPath(new URL("./fixtures/codex/app-server.mjs", import.meta.url));
  const reviewer = createCodexQualityReviewer(process.cwd(), undefined, 5000, options =>
    startCodexReadOnlyTask({ ...options, command: [process.execPath, appServer, "quality-result", output] }));
  const receipt = await reviewQuality(packet, tickets, reviewer, new AbortController().signal);
  assert.equal(receipt.breakdown?.length, tickets.length);
  assert.equal(qualityBlock(receipt), "");
});

async function batchQuoteFixture() {
  const fixture = await deviceTicketPlan();
  const base = fixture.packet(fixture.tickets);
  const original = qualityReviewOutput(base);
  const [first, ...remaining] = original.breakdown ?? [];
  const scopeQuote = original.scope.evidence[0];
  assert.ok(first && scopeQuote);
  const ownQuote = first.evidence.find(item => item.ref === `ticket:${first.ticket}`);
  assert.ok(ownQuote);

  const issue = 63;
  const issueRef = `github:issue:${issue}`;
  const basis = "成员打开设备列表时仅能看到自己有权查看的设备。";
  const procedure = "以没有绑定设备的成员打开列表";
  const expected = "显示空列表提示，且看不到其他成员的设备";
  const batchTest = { ref: "batch-test:AC-2", quote: `${procedure}，${expected}。` };
  const references = { ...base.references, [issueRef]: basis, [batchTest.ref]: batchTest.quote };
  const sourceRefs = fixture.tickets.map(ticket => {
    const ref = `source-check:${ticket.id}`;
    references[ref] = `pass：固定源码复核已核对 ${ticket.id} 的编辑范围与验证步骤。`;
    return ref;
  });
  const packet: QualityPacket = { ...base, references,
    batchAcceptance: [{ criterion: "AC-2", owner: "related-issue", issue, basis, procedure, expected }] };
  const sourceRef = sourceRefs[0];
  assert.ok(sourceRef);
  const sourceText = references[sourceRef];
  assert.ok(sourceText);
  const sourceQuote = { ref: sourceRef, quote: sourceText };
  const firstCheck = { ...first, evidence: [ownQuote, scopeQuote, sourceQuote] };
  const output = { ...original,
    evidence: { ...original.evidence, evidence: [{ ref: issueRef, quote: basis }] },
    verification: { ...original.verification,
      evidence: [...original.verification.evidence.filter(item => !item.ref.endsWith(":AC-2")), batchTest] },
    breakdown: [firstCheck, ...remaining] };
  const wrongQuote = "这段专用于测试的引文在对应的固定原文中并不存在。";
  assert.ok(wrongQuote.length >= qualityReviewLimits.quoteMinCharacters && wrongQuote.length <= qualityReviewLimits.quoteCharacters);
  assert.ok(!sourceText.includes(wrongQuote) && !references[scopeQuote.ref]?.includes(wrongQuote));
  const wrongBreakdown = { ...output, breakdown: [
    { ...firstCheck, evidence: [ownQuote, scopeQuote, { ...sourceQuote, quote: wrongQuote }] }, ...remaining] };
  const wrongScope = { ...output, scope: { ...output.scope, evidence: [{ ...scopeQuote, quote: wrongQuote }] } };
  return { ...fixture, packet, output, wrongBreakdown, wrongScope, sourceRefs };
}

function mismatchDiagnostic(index: number) {
  return `质量复核引用无法在本轮资料找到。evidence[${index}].quote 必须逐字出现在 ref 对应的正文。`;
}

test("AC-1 GitHub 整单适配器用同一冻结包和取消信号纠正引文一次", async () => {
  const { packet, flow, tickets, output, wrongBreakdown } = await batchQuoteFixture();
  const frozen = JSON.stringify(packet);
  const signal = new AbortController().signal;
  const flowId = "batch-quote-correction";
  const appServer = fileURLToPath(new URL("./fixtures/codex/app-server.mjs", import.meta.url));
  const prompts: string[] = [];
  const usage: unknown[] = [];
  const adapter = createCodexQualityReviewer(process.cwd(), undefined, 5000, options => {
    assert.equal(options.untrustedContext, frozen);
    assert.equal(options.admissionGroup, flowId);
    const result = prompts.length ? output : wrongBreakdown;
    prompts.push(options.prompt);
    usage.push(options.issueUsage);
    return startCodexReadOnlyTask({ ...options, command: [process.execPath, appServer, "quality-result", JSON.stringify(result)] });
  }, "github");
  const receipt = await reviewQuality(packet, tickets, (received, cancellation, id, correction) => {
    assert.equal(received, packet);
    assert.equal(cancellation, signal);
    assert.equal(id, flowId);
    return adapter(received, cancellation, id, correction);
  }, signal, flowId);
  assert.equal(qualityCurrent(receipt, flow, tickets), true);
  assert.equal(JSON.stringify(packet), frozen);
  assert.equal(prompts.length, 2);
  const [first, second] = prompts;
  assert.ok(first && second);
  assert.doesNotMatch(first, /上一份结论的引文未通过校验/);
  assert.ok(second.includes(mismatchDiagnostic(2)));
  assert.match(second, /重新返回完整结论/);
  assert.deepEqual(usage, [{ stage: "batch-review", flowId }, { stage: "batch-review", flowId }]);
});

test("AC-2 纠正输出须重新通过完整批次校验并绑定原摘要", async () => {
  const { packet, flow, tickets, output, wrongBreakdown } = await batchQuoteFixture();
  const { verification: _verification, ...incomplete } = output;
  const cases = [
    { result: output },
    { result: incomplete, error: /缺少 verification/ },
    { result: { ...output, verification: { ...output.verification, evidence: output.evidence.evidence } }, error: /每项验收的验证依据/ },
    { result: { ...output, evidence: output.scope }, error: /关联 Issue 正文/ },
    { result: { ...output, breakdown: output.breakdown.slice(1) }, error: /缺少逐单拆分结论/ },
  ];
  for (const { result, error } of cases) {
    const corrections: (string | undefined)[] = [];
    const pending = reviewQuality(packet, tickets, async (_packet, _signal, _id, correction) => {
      corrections.push(correction);
      return JSON.stringify(corrections.length === 1 ? wrongBreakdown : result);
    }, new AbortController().signal);
    if (error) {
      await assert.rejects(pending, error);
    } else {
      const receipt = await pending;
      assert.equal(qualityBlock(receipt), "");
      assert.equal(receipt.flowDigest, sha256Hex(JSON.stringify(packet.planning)));
      assert.equal(receipt.batchDigest, sha256Hex(JSON.stringify(tickets)));
      assert.deepEqual(receipt.breakdown?.map(item => item.ticket), tickets.map(item => item.id));
      assert.equal(qualityCurrent(receipt, flow, tickets), true);
      assert.equal(qualityCurrent(receipt, flow, []), false);
    }
    assert.deepEqual(corrections, [undefined, mismatchDiagnostic(2)]);
  }
});

test("AC-3 整单复核两次引错时返回第二处诊断，输入包中的逐单结论文本保持原样", async () => {
  const { packet, tickets, wrongBreakdown, wrongScope, sourceRefs } = await batchQuoteFixture();
  const saved = sourceRefs.map(ref => packet.references[ref]);
  const corrections: (string | undefined)[] = [];
  const pending = reviewQuality(packet, tickets, async (_packet, _signal, _id, correction) => {
    corrections.push(correction);
    return JSON.stringify(corrections.length === 1 ? wrongBreakdown : wrongScope);
  }, new AbortController().signal);
  await assert.rejects(pending, error => error instanceof ReviewFindingFormatError && error.message === mismatchDiagnostic(0));
  assert.deepEqual(corrections, [undefined, mismatchDiagnostic(2)]);
  assert.deepEqual(sourceRefs.map(ref => packet.references[ref]), saved);
});

test("AC-4 首次通过、拦截和其他回执错误各只调用一次", async () => {
  const { packet, tickets, flow, output } = await batchQuoteFixture();
  const quote = output.scope.evidence[0];
  assert.ok(quote);
  const reason = "缺少读取成员设备的授权";
  const cases = [
    { body: JSON.stringify(output), block: "" },
    { body: JSON.stringify({ ...output, scope: { ...output.scope, status: "block", summary: reason } }), block: `范围：${reason}` },
    { body: JSON.stringify({ ...output, scope: { ...output.scope, evidence: [{ ...quote, ref: "unknown:ref" }] } }), error: /evidence\[0\]\.ref/ },
    { body: JSON.stringify({ ...output, scope: { ...output.scope, evidence: [{ ...quote, quote: "" }] } }), error: /evidence\[0\]\.quote 长度/ },
    { body: JSON.stringify({ ...output, scope: { ...output.scope, summary: null } }), error: /summary 必须为非空字符串/ },
    { body: "{", error: SyntaxError },
  ];
  for (const { body, block, error } of cases) {
    let calls = 0;
    const pending = reviewQuality(packet, tickets, async () => { calls++; return body; }, new AbortController().signal);
    if (error) {
      await assert.rejects(pending, error);
    } else {
      const receipt = await pending;
      assert.equal(qualityBlock(receipt), block);
      assert.equal(qualityCurrent(receipt, flow, tickets), block === "");
    }
    assert.equal(calls, 1);
  }
});

test("AC-4 会话失败、截止关闭和取消均结束本轮复核", { timeout: 3000 }, async () => {
  const { packet, tickets, output } = await batchQuoteFixture();
  const controller = new AbortController();
  const failure = Error("整单会话失败");
  let calls = 0;
  const failed = createCodexQualityReviewer(process.cwd(), undefined, 5000, () => {
    calls++;
    return { finished: Promise.reject(failure), close() {}, output: () => undefined };
  });
  await assert.rejects(reviewQuality(packet, tickets, failed, controller.signal), error => error === failure);
  assert.equal(calls, 1);

  const expired = Error("截止关闭未完成的复核会话");
  calls = 0;
  const timed = createCodexQualityReviewer(process.cwd(), undefined, 10, () => {
    calls++;
    let close = () => {};
    const finished = new Promise<never>((_resolve, reject) => { close = () => reject(expired); });
    return { finished, close, output: () => undefined };
  });
  const keepAlive = setTimeout(() => {}, 3000);
  try {
    await assert.rejects(reviewQuality(packet, tickets, timed, controller.signal), error => error === expired);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(calls, 1);

  calls = 0;
  const cancellable = createCodexQualityReviewer(process.cwd(), undefined, 5000, () => {
    calls++;
    let close = () => {};
    const finished = new Promise<"completed">(resolve => { close = () => resolve("completed"); });
    return { finished, close, output: () => JSON.stringify(output) };
  });
  const pending = reviewQuality(packet, tickets, cancellable, controller.signal);
  controller.abort();
  await assert.rejects(pending, error => error === controller.signal.reason);
  assert.equal(calls, 1);
});

test("AC-5 原调用签名可以取得当前批次的有效回执", async () => {
  const { packet, flow, tickets, output } = await batchQuoteFixture();
  const signal = new AbortController().signal;
  const reviewer = async (received: QualityPacket, cancellation: AbortSignal, flowId?: string) => {
    assert.equal(received, packet);
    assert.equal(cancellation, signal);
    assert.equal(flowId, undefined);
    return JSON.stringify(output);
  };
  const receipt = await reviewQuality(packet, tickets, reviewer, signal);
  assert.equal(qualityCurrent(receipt, flow, tickets), true);
});

test("本地和 GitHub 工单复核都核对开工条件与未执行的验收", async () => {
  const fixture = await deviceTicketPlan();
  const variants = [fixture.tickets.map(({ delivery: _delivery, ...ticket }) => ticket), fixture.tickets];
  for (const [index, tickets] of variants.entries()) {
    const packet = fixture.packet(tickets);
    const reviewer = createCodexQualityReviewer(process.cwd(), undefined, 5000, ({ prompt, outputSchema }) => {
      assert.match(prompt, /验收回执待实际运行后取得/);
      assert.match(prompt, /确实必需的权限、外部资源或上游契约缺失时，应引用阻塞依据/);
      assert.equal(JSON.stringify(outputSchema).includes('"breakdown"'), index === 1);
      return { finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify(qualityReviewOutput(packet)) };
    });
    const receipt = await reviewQuality(packet, tickets, reviewer, new AbortController().signal);
    assert.equal(qualityBlock(receipt), "");
    const denied = createCodexQualityReviewer(process.cwd(), undefined, 5000, () => {
      const review = qualityReviewOutput(packet);
      return { finished: Promise.resolve("completed"), close() {}, output: () => JSON.stringify({
        ...review, evidence: { ...review.evidence, status: "block", summary: "缺少可信成员身份和读取授权" },
      }) };
    });
    const blocked = await reviewQuality(packet, tickets, denied, new AbortController().signal);
    assert.match(qualityBlock(blocked), /缺少可信成员身份和读取授权/);
    assert.equal(qualityCurrent(blocked, fixture.flow, tickets), false);
  }
});
