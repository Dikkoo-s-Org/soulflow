import assert from "node:assert/strict";
import test from "node:test";
import { ticketDesignContext, type DesignPath, type DesignHint } from "../../src/planning/tickets/quality/design.mts";
import {
  qualityBlock, qualityCurrent, qualityPacket, qualityReviewSchema, qualityReviewOutputBytes,
  reviewQuality, reviewTicketSources, withTicketSourceEvidence,
  ticketSourceReviewReferenceLimit, ticketSourceReviewSchema,
  type QualityPacket, type QualityTicket, type TicketSourcePacket,
} from "../../src/planning/tickets/quality.mts";
import { createCodexQualityReviewer, createCodexTicketSourceReviewer } from "../../src/workbench/review-adapters/quality.mts";
import { readyQualityFlow } from "../fixtures/planning-quality.mts";

const revision = "a".repeat(40);
const path = "src/synthetic/design-confirmation.mts";
const source = "export const confirmationState = { owner: 'minutes' };\n";
const issueText = "在现有入口中复用状态和待办服务，人工确认后发送一次。";
const splitSummary = "需拆分至 src/minutes/state.mts：独立状态职责超出授权；可改为复用现有状态接口。";
const wrongQuote = "这条长度合规的引文并不存在于本轮固定源码中。";
const marker = "授权前设计复核";
type StartAttempt = NonNullable<Parameters<typeof createCodexTicketSourceReviewer>[3]>;
type AttemptOptions = Parameters<StartAttempt>[0];

function attempts(outputs: readonly string[]) {
  const calls: AttemptOptions[] = [];
  const startAttempt: StartAttempt = options => {
    const index = calls.length;
    calls.push(options);
    assert.ok(index < outputs.length, "不应增加模型调用");
    const output = outputs[index];
    return { finished: Promise.resolve("completed"), close() {}, output: () => output };
  };
  return { calls, startAttempt };
}

async function fixture(existing = false) {
  const flow = await readyQualityFlow();
  const ticket: QualityTicket = {
    id: "design-fix", title: "复用确认入口发送待办", instructions: "复用现有状态和发送服务。",
    paths: [path], dependsOn: [], criteria: ["AC-1"],
    validation: [{ criterion: "AC-1", procedure: "对同一纪要连续确认两次并查看发送记录", expected: "只发送一次待办" }],
    ...(existing ? { issue: { revision: "b".repeat(64), text: issueText } } : {}),
  };
  const sources = { [path]: source };
  const payload = { id: "design-batch", revision, tickets: [ticket] };
  const packet = qualityPacket(flow, revision, payload.id, payload.tickets, sources);
  const sourcePacket: TicketSourcePacket = {
    revision, ticket, references: { [`repo:${path}`]: source },
    criteria: packet.planning.criteria,
    plan: packet.planning.documents.find(document => document.kind === "development-plan"), upstream: [],
  };
  return { flow, ticket, sources, payload, packet, sourcePacket, signal: new AbortController().signal };
}

function sourceFinding(status: "pass" | "block" = "pass") {
  return { status, summary: status === "pass" ? "在现有入口内复用状态与发送服务即可。" : splitSummary,
    evidence: [{ ref: `repo:${path}`, quote: source }] };
}

function batchFinding(packet: QualityPacket, status: "pass" | "block" = "pass") {
  const scopeRef = packet.references["issue:design-fix"] ? "issue:design-fix" : "request";
  return {
    scope: { status: "pass", summary: "沿用原范围。", evidence: [{ ref: scopeRef, quote: packet.references[scopeRef] ?? "" }] },
    evidence: sourceFinding(status),
    verification: { status: "pass", summary: "重复确认验证去重行为。", evidence: packet.planning.criteria.map(({ id }) => {
      const ref = `test:design-fix:${id}`;
      return { ref, quote: packet.references[ref] ?? "" };
    }) },
  };
}

function assertDesignPrompt(options: AttemptOptions) {
  assert.match(options.prompt, /授权前设计复核/);
  assert.match(options.prompt, /夹具膨胀风险/);
  assert.doesNotMatch(options.prompt, /export const confirmationState/);
  assert.equal(options.localLoginOnly, true);
  assert.equal(options.disableWebSearch, true);
}

function assertContext(options: AttemptOptions | undefined, packet: unknown) {
  assert.ok(options?.untrustedContext);
  // 比较实际传输的结构，忽略对象键序和 JSON 不传输的 undefined 字段。
  assert.deepEqual(JSON.parse(options.untrustedContext), JSON.parse(JSON.stringify(packet)));
}

function assertIsolated(options: AttemptOptions, packet: unknown) {
  assertContext(options, packet);
  assert.ok(!options.prompt.includes(marker));
}

test("[AC-1] [Issue #426] 精确路径按工单去重，证据、用途和全部规模边界只由固定引用推导", () => {
  const code = "src/never-created/design-code.mts";
  const tests = "tests/never-created/design-code.test.mts";
  const readonly = "src/never-created/read-only.mts";
  const created = "src/never-created/new-with-reference.mts";
  const newMissing = "src/never-created/new-without-reference.mts";
  const empty = "src/never-created/empty.mts";
  const missing = "src/never-created/missing.mts";
  const tickets = [
    { id: "first", paths: [code, code, tests, created, empty, missing],
      sources: [code, readonly, readonly, missing], createFiles: [created, created, newMissing] },
    { id: "second", paths: [code, code], sources: [tests, tests], createFiles: [newMissing, newMissing] },
  ];
  const ticketSnapshot = structuredClone(tickets);
  for (const count of [500, 501, 800, 801]) {
    for (const eol of ["\n", "\r\n"]) {
      for (const trailing of [false, true]) {
        const text = Array(count).fill("源码哨兵").join(eol) + (trailing ? eol : "");
        const references = {
          [`repo:${code}`]: text, [`repo:${tests}`]: text,
          [`repo:${readonly}`]: Array(801).fill("只读哨兵").join(eol),
          [`repo:${created}`]: Array(801).fill("新建哨兵").join(eol), [`repo:${empty}`]: "",
          "repo:unrelated.mts": "不相关源码哨兵", [code]: "非 repo 引用哨兵",
        };
        const referenceSnapshot = structuredClone(references);
        const allowed = new Set([code, tests, readonly, created, empty, missing, newMissing].map(value => `repo:${value}`));
        const queried: string[] = [];
        const tracked = new Proxy(references, {
          get(target, key, receiver) {
            assert.equal(typeof key, "string");
            assert.ok(allowed.has(String(key)), `不应读取 ${String(key)}`);
            queried.push(String(key));
            return Reflect.get(target, key, receiver);
          },
          ownKeys() { throw Error("不应枚举无关引用"); },
        });
        const hint: DesignHint | null = count === 801 ? "先划拆分边界" : count === 500 ? null : "复核职责";
        const file = (filePath: string, purposes: DesignPath["purposes"], evidence: DesignPath["evidence"],
          lines: number | null, sizeHint: DesignHint | null = null): DesignPath =>
          ({ path: filePath, purposes, evidence, lines, hint: sizeHint });
        const actual = ticketDesignContext(tickets, tracked);
        assert.deepEqual(actual, [
          { ticket: "first", files: [
            file(code, ["edit", "source"], "available", count, hint),
            file(tests, ["edit"], "available", count, hint),
            file(created, ["edit", "create"], "available", 801),
            file(empty, ["edit"], "empty", 0), file(missing, ["edit", "source"], "missing", null),
            file(readonly, ["source"], "available", 801), file(newMissing, ["create"], "missing", null),
          ] },
          { ticket: "second", files: [file(code, ["edit"], "available", count, hint),
            file(tests, ["source"], "available", count), file(newMissing, ["create"], "missing", null)] },
        ]);
        assert.ok(queried.length > 0);
        assert.doesNotMatch(JSON.stringify(actual), /哨兵|"status"|"block"|"sourceDigest"/);
        assert.deepEqual(tickets, ticketSnapshot);
        assert.deepEqual(references, referenceSnapshot);
      }
    }
  }
});

test("[AC-2] [Issue #426] 新建逐单仅附加已提议的路径信息，保留原证据、输出结构和调用预算", async () => {
  const fresh = await fixture();
  const createFiles = ["src/minutes/state.mts"];
  const packet = { ...fresh.sourcePacket, ticket: { ...fresh.ticket, createFiles } };
  const original = structuredClone(packet);
  const finding = JSON.stringify(sourceFinding());
  const capture = attempts([finding]);
  const reviewer = createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, capture.startAttempt, "github");
  await reviewer(packet, fresh.signal, undefined, "design-flow");
  assert.equal(capture.calls.length, 1);
  const options = capture.calls[0];
  assert.ok(options);
  assertDesignPrompt(options);
  assertContext(options, {
    ...original, designContext: [{ ticket: fresh.ticket.id, files: [
      { path, purposes: ["edit"], evidence: "available", lines: 1, hint: null },
      { path: createFiles[0], purposes: ["create"], evidence: "missing", lines: null, hint: null },
    ] }],
  });
  assert.deepEqual(options.outputSchema, ticketSourceReviewSchema(Object.keys(original.references), ticketSourceReviewReferenceLimit(original)));
  assert.deepEqual(packet, original);
  const baseline = attempts([finding]);
  await createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, baseline.startAttempt)(packet, fresh.signal);
  assert.equal(options.outputMaxBytes, baseline.calls[0]?.outputMaxBytes);
});

test("[AC-1] [Issue #577] 复用现有复核判断基线，已满足或只照抄缺陷自述不能开工", async () => {
  const { packet, payload, flow, signal } = await fixture(true);
  const original = batchFinding(packet);
  const review = async (status: string, evidence = original.evidence.evidence) => {
    const row = { ...original.evidence, status, evidence, summary: "逐项核对当前入口和验收步骤。" };
    const capture = attempts([JSON.stringify({ ...original, evidence: row })]);
    const reviewer = createCodexQualityReviewer(process.cwd(), undefined, 1000, capture.startAttempt, "github");
    const receipt = await reviewQuality(packet, payload, reviewer, signal);
    assert.equal(capture.calls.length, 1);
    return receipt;
  };
  const satisfied = await review("satisfied");
  assert.match(qualityBlock(satisfied), /已满足/);
  assert.equal(qualityCurrent(satisfied, flow, payload), false);
  assert.equal(qualityCurrent(await review("gap"), flow, payload), true);
  assert.match(qualityBlock(await review("block", original.scope.evidence)), /逐项核对/);
  await assert.rejects(review("pass"), /基线/);
  await assert.rejects(review("gap", original.scope.evidence), /源码/);
  await assert.rejects(review("satisfied", original.scope.evidence), /源码/);
});

test("[AC-1] [Issue #577] 每张已有工单都要有对应源码，空正文不降低其它工单要求", async () => {
  const { signal, flow, ticket, payload, sources } = await fixture(true);
  const tickets = [ticket];
  const quotes = sourceFinding().evidence;
  const files: Record<string, string> = { ...sources };
  for (let i = 2; i <= 8; i++) {
    const file = `src/fixture${i}.mts`;
    files[file] = `export const pending = ${i};`;
    tickets.push({ ...ticket, id: String(i), paths: [file], sources: [path],
      issue: { revision: "b".repeat(64), text: i === 2 ? "" : issueText } });
    quotes.push({ ref: `repo:${file}`, quote: files[file] });
  }
  const packet = qualityPacket(flow, revision, payload.id, tickets, files);
  const review = async (status: string, count: number) => {
    const row = { ...sourceFinding(), status, evidence: quotes.slice(0, count) };
    const capture = attempts([JSON.stringify({ ...batchFinding(packet), evidence: row })]);
    const reviewer = createCodexQualityReviewer(process.cwd(), undefined, 1000, capture.startAttempt, "github");
    const receipt = await reviewQuality(packet, { ...payload, tickets }, reviewer, signal);
    assert.equal(capture.calls.length, 1);
    assert.match(capture.calls[0]?.prompt ?? "", /evidence 8 条/);
    assert.ok((capture.calls[0]?.outputMaxBytes ?? 0) > qualityReviewOutputBytes(packet));
    return receipt;
  };
  await assert.rejects(review("gap", 1), /源码/);
  await assert.rejects(review("pass", 1), /基线/);
  assert.equal(qualityBlock(await review("gap", 8)), "");
});

test("[AC-2] [Issue #426] 多张已有 Issue 共用固定引用，独立区分每张工单的可编辑与只读路径", async () => {
  const existing = await fixture(true);
  const other = "tests/confirmation.test.mts";
  const packet = { ...existing.packet, tickets: [existing.ticket,
    { ...existing.ticket, id: "second", paths: [other], sources: [path] }],
    references: { ...existing.packet.references, [`repo:${other}`]: "case\n".repeat(501) } };
  const original = structuredClone(packet);
  const capture = attempts([JSON.stringify(batchFinding(packet))]);
  const reviewer = createCodexQualityReviewer(process.cwd(), undefined, 1000, capture.startAttempt, "github");
  assert.equal(reviewer.correctQuoteMismatch, true);
  await reviewer(packet, existing.signal, "design-flow");
  assert.equal(capture.calls.length, 1);
  const options = capture.calls[0];
  assert.ok(options);
  assertDesignPrompt(options);
  assertContext(options, { ...original, designContext: [
    { ticket: existing.ticket.id, files: [{ path, purposes: ["edit"], evidence: "available", lines: 1, hint: null }] },
    { ticket: "second", files: [
      { path: other, purposes: ["edit"], evidence: "available", lines: 501, hint: "复核职责" },
      { path, purposes: ["source"], evidence: "available", lines: 1, hint: null },
    ] },
  ] });
  assert.deepEqual(options.outputSchema, qualityReviewSchema(false, true));
  assert.equal(options.outputMaxBytes, qualityReviewOutputBytes(packet));
  assert.deepEqual(packet, original);
});

test("[AC-2] [Issue #426] 本地、交接、源码汇总及缺少原工单资料的入口均不附加设计资料或指令", async () => {
  const fresh = await fixture();
  const existing = await fixture(true);
  const checkSource = async (packet: TicketSourcePacket, scope?: "github") => {
    const snapshot = structuredClone(packet);
    const capture = attempts([JSON.stringify(sourceFinding())]);
    await createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, capture.startAttempt, scope)(packet, fresh.signal);
    assert.equal(capture.calls.length, 1);
    const options = capture.calls[0];
    assert.ok(options);
    assertIsolated(options, snapshot);
    assert.deepEqual(packet, snapshot);
  };
  const checkBatch = async (packet: QualityPacket, scope?: "github") => {
    const snapshot = structuredClone(packet);
    const capture = attempts([JSON.stringify(batchFinding(packet))]);
    await createCodexQualityReviewer(process.cwd(), undefined, 1000, capture.startAttempt, scope)(packet, fresh.signal);
    assert.equal(capture.calls.length, 1);
    const options = capture.calls[0];
    assert.ok(options);
    assertIsolated(options, snapshot);
    assert.deepEqual(options.outputSchema, qualityReviewSchema(false));
    assert.equal(options.outputMaxBytes, qualityReviewOutputBytes(packet));
    assert.deepEqual(packet, snapshot);
  };
  await checkSource(fresh.sourcePacket);
  await checkSource({ ...fresh.sourcePacket, handoff: { original: "固定交接", changedPaths: [path] } }, "github");
  await checkSource(existing.sourcePacket, "github");
  await checkBatch(existing.packet);
  await checkBatch(fresh.packet, "github");
  await checkBatch({ ...existing.packet, sourceChecks: [] }, "github");
  await checkBatch({ ...existing.packet, sourceChecks: [{ ...sourceFinding(), ticket: fresh.ticket.id,
    revision, paths: [path], sourceDigest: "c".repeat(64) }] }, "github");
});

test("[AC-3] [Issue #426] 真实复核入口传递就地修复通过与拆分越界阻塞，原证据及版本绑定保持有效", async () => {
  for (const status of ["pass", "block"] as const) {
    const fresh = await fixture();
    const snapshot = structuredClone(fresh.packet);
    const finding = sourceFinding(status);
    const capture = attempts([JSON.stringify(finding)]);
    const receipt = await reviewTicketSources(fresh.packet, fresh.ticket, fresh.sources,
      createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, capture.startAttempt, "github"), fresh.signal);
    assert.equal(receipt.status, status);
    assert.equal(receipt.summary, finding.summary);
    assert.deepEqual(receipt.evidence, finding.evidence);
    assert.equal(receipt.revision, revision);
    assert.deepEqual(receipt.paths, [path]);
    assert.match(receipt.sourceDigest, /^[a-f0-9]{64}$/);
    assert.equal(capture.calls.length, 1);
    assertContext(capture.calls[0], {
      ...fresh.sourcePacket, designContext: ticketDesignContext([fresh.ticket], fresh.sourcePacket.references),
    });
    assert.deepEqual(fresh.packet, snapshot);

    const existing = await fixture(true);
    const existingSnapshot = structuredClone(existing.packet);
    const output = batchFinding(existing.packet, status);
    const batchCapture = attempts([JSON.stringify({ ...output, evidence: { ...output.evidence, status: status === "pass" ? "gap" : status } })]);
    const batchReceipt = await reviewQuality(existing.packet, existing.payload,
      createCodexQualityReviewer(process.cwd(), undefined, 1000, batchCapture.startAttempt, "github"), existing.signal);
    assert.deepEqual(batchReceipt.checks, output);
    assert.equal(qualityCurrent(batchReceipt, existing.flow, existing.payload), status === "pass");
    assert.equal(qualityCurrent(batchReceipt, existing.flow, { ...existing.payload, revision: "d".repeat(40) }), false);
    assert.equal(qualityBlock(batchReceipt), status === "pass" ? "" : `依据：${splitSummary}`);
    assert.equal(Object.hasOwn(batchReceipt, "designContext"), false);
    assert.equal(batchCapture.calls.length, 1);
    assertContext(batchCapture.calls[0], {
      ...existingSnapshot, designContext: ticketDesignContext(existing.packet.tickets, existing.packet.references),
    });
    assert.deepEqual(existing.packet, existingSnapshot);
  }
});

test("[AC-3] [Issue #426] GitHub 整单及逐单错误引文只纠正一次，第二次仍错误则拒绝", async () => {
  const fresh = await fixture();
  const existing = await fixture(true);
  const badSource = { ...sourceFinding(), evidence: [{ ref: `repo:${path}`, quote: wrongQuote }] };
  const batch = batchFinding(existing.packet);
  const goodBatch = { ...batch, evidence: { ...batch.evidence, status: "gap" } };
  const badBatch = { ...goodBatch, evidence: { ...goodBatch.evidence, evidence: [{ ref: `repo:${path}`, quote: wrongQuote }] } };
  const sourceSnapshot = structuredClone(fresh.sourcePacket);
  const batchSnapshot = structuredClone(existing.packet);
  for (const recover of [true, false]) {
    const sourceCapture = attempts([JSON.stringify(badSource), JSON.stringify(recover ? sourceFinding() : badSource)]);
    const sourceTask = reviewTicketSources(fresh.packet, fresh.ticket, fresh.sources,
      createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, sourceCapture.startAttempt, "github"), fresh.signal);
    if (recover) assert.equal((await sourceTask).status, "pass");
    else await assert.rejects(sourceTask, /源码复核输出无效.*引用无法在本轮资料找到/);
    assert.equal(sourceCapture.calls.length, 2);
    assert.equal(sourceCapture.calls[0]?.untrustedContext, sourceCapture.calls[1]?.untrustedContext);
    assert.match(sourceCapture.calls[1]?.prompt ?? "", /上一份结论未通过格式或引文校验/);
    assert.match(sourceCapture.calls[1]?.prompt ?? "", /原标准判断是否阻塞/);

    const batchCapture = attempts([JSON.stringify(badBatch), JSON.stringify(recover ? goodBatch : badBatch)]);
    const batchTask = reviewQuality(existing.packet, existing.payload,
      createCodexQualityReviewer(process.cwd(), undefined, 1000, batchCapture.startAttempt, "github"), existing.signal);
    if (recover) assert.equal(qualityCurrent(await batchTask, existing.flow, existing.payload), true);
    else await assert.rejects(batchTask, /引用无法在本轮资料找到/);
    assert.equal(batchCapture.calls.length, 2);
    assert.equal(batchCapture.calls[0]?.untrustedContext, batchCapture.calls[1]?.untrustedContext);
    assert.match(batchCapture.calls[1]?.prompt ?? "", /上一份结论的引文未通过校验/);
    assert.match(batchCapture.calls[1]?.prompt ?? "", /原标准判断是否阻塞/);
  }
  const malformed = attempts(["{", JSON.stringify(sourceFinding())]);
  const corrected = await reviewTicketSources(fresh.packet, fresh.ticket, fresh.sources,
    createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, malformed.startAttempt, "github"), fresh.signal);
  assert.equal(corrected.status, "pass");
  assert.equal(malformed.calls.length, 2);
  assert.match(malformed.calls[1]?.prompt ?? "", /未返回可解析的 JSON/);
  assert.deepEqual(fresh.sourcePacket, sourceSnapshot);
  assert.deepEqual(existing.packet, batchSnapshot);
});

test("[AC-3] [Issue #426] 本地及交接逐单保留纠正规则，源码汇总保留整单纠正，本地整单错误引文直接拒绝", async () => {
  const fresh = await fixture();
  const existing = await fixture(true);
  const badSource = { ...sourceFinding(), evidence: [{ ref: `repo:${path}`, quote: wrongQuote }] };
  const handoff = { original: "固定交接", changedPaths: [path] };
  for (const mode of ["local", "handoff"] as const) {
    const capture = attempts([JSON.stringify(badSource), JSON.stringify(sourceFinding())]);
    const receipt = await reviewTicketSources(fresh.packet, fresh.ticket, fresh.sources,
      createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, capture.startAttempt, mode === "handoff" ? "github" : undefined),
      fresh.signal, mode === "handoff" ? handoff : undefined);
    assert.equal(receipt.status, "pass");
    assert.equal(capture.calls.length, 2);
    const expected = { ...fresh.sourcePacket, ...(mode === "handoff" ? { handoff } : {}) };
    for (const options of capture.calls) assertIsolated(options, expected);
  }
  const sourceCapture = attempts([JSON.stringify(sourceFinding())]);
  const sourceReceipt = await reviewTicketSources(fresh.packet, fresh.ticket, fresh.sources,
    createCodexTicketSourceReviewer(process.cwd(), undefined, 1000, sourceCapture.startAttempt, "github"), fresh.signal);
  const aggregate = withTicketSourceEvidence(existing.packet, [sourceReceipt]);
  const output = batchFinding(aggregate);
  const badBatch = { ...output, evidence: { ...output.evidence, evidence: [{ ref: `repo:${path}`, quote: wrongQuote }] } };
  const aggregateCapture = attempts([JSON.stringify(badBatch), JSON.stringify(output)]);
  const receipt = await reviewQuality(aggregate, existing.payload,
    createCodexQualityReviewer(process.cwd(), undefined, 1000, aggregateCapture.startAttempt, "github"), existing.signal);
  assert.equal(qualityCurrent(receipt, existing.flow, existing.payload), true);
  assert.equal(aggregateCapture.calls.length, 2);
  for (const options of aggregateCapture.calls) assertIsolated(options, aggregate);
  const localCapture = attempts([JSON.stringify(badBatch)]);
  await assert.rejects(reviewQuality(existing.packet, existing.payload,
    createCodexQualityReviewer(process.cwd(), undefined, 1000, localCapture.startAttempt), existing.signal), /引用无法在本轮资料找到/);
  assert.equal(localCapture.calls.length, 1);
  const localOptions = localCapture.calls[0];
  assert.ok(localOptions);
  assertIsolated(localOptions, existing.packet);
});
