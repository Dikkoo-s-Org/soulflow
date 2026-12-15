import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { startCodexReadOnlyTask } from "../../../src/execution/codex/attempt.mts";
import { createCodexQualityReviewer } from "../../../src/workbench/review-adapters/quality.mts";
import { readDispatchTickets } from "../../../src/local-dispatch/batch.mts";
import { validateCreateFiles } from "../../../src/delivery/plan.mts";
import { qualityTickets, readDispatchTickets as readDraft, ticketSchema, type CreateFilesPolicy, type DispatchKind } from "../../../src/planning/tickets/draft.mts";
import { prepareVerifiedDraft, qualityBlock, qualityCurrent, qualityReviewLimits, reviewQuality } from "../../../src/planning/tickets/quality.mts";
import { deviceTicketPlan } from "../../fixtures/device-ticket-plan.mts";
import { qualityReviewOutput } from "../../fixtures/planning-quality.mts";

test("整单引文纠正仅在 GitHub 启用，第二轮仍校验所有验收与逐单证据", async t => {
  const fixture = await deviceTicketPlan();
  const basis = "依照已登记的设备操作核对权限和回执。";
  const frozen = fixture.packet(fixture.tickets);
  const packet = { ...frozen, references: { ...frozen.references, "github:issue:70": basis }, batchAcceptance: [{
    criterion: "AC-1", procedure: "按历史工单核对设备登记回执", expected: "看到设备记录",
    owner: "related-issue" as const, issue: 70, basis,
  }] };
  const valid = qualityReviewOutput(packet);
  const badQuote = "这个引用没有逐字出现在对应的固定资料正文中。";
  const mismatch = { ...valid, scope: { ...valid.scope, evidence: [{ ref: "request", quote: badQuote }] } };
  function withBreakdownQuoteMismatch(index: number) {
    const breakdown = valid.breakdown;
    const finding = breakdown?.[index];
    const firstQuote = finding?.evidence[0];
    assert.ok(breakdown && finding && firstQuote);
    const reference = packet.references[firstQuote.ref];
    assert.ok(reference && !reference.includes(badQuote));
    const changedBreakdown = [...breakdown];
    changedBreakdown[index] = {
      ...finding,
      evidence: [{ ...firstQuote, quote: badQuote }, ...finding.evidence.slice(1)],
    };
    return { ...valid, breakdown: changedBreakdown };
  }
  const firstBreakdownMismatch = withBreakdownQuoteMismatch(0);
  const scopeCorrectionField = /scope\.evidence\[0\]\.quote/;
  const missingOwnTicket = valid.breakdown?.map((finding, index) => index === 0
    ? { ...finding, evidence: valid.scope.evidence } : finding);
  assert.ok(missingOwnTicket);
  const cases = [
    { name: "首轮通过", responses: [valid] },
    { name: "首轮业务阻塞", responses: [{ ...valid, scope: { ...valid.scope, status: "block", summary: "实际业务阻塞" } }], block: /实际业务阻塞/ },
    { name: "未知引用", responses: [{ ...valid, scope: { ...valid.scope, evidence: [{ ref: "unknown", quote: badQuote }] } }], error: /必须是 references/ },
    { name: "无效 JSON", responses: ["{"], error: SyntaxError },
    { name: "引文类型错误", responses: [{ ...valid, scope: { ...valid.scope, evidence: [{ ref: "request", quote: 1 }] } }], error: /长度须为/ },
    { name: "引文长度不足", responses: [{ ...valid, scope: { ...valid.scope, evidence: [{ ref: "request", quote: "短" }] } }], error: /长度须为/ },
    { name: "引文超长", responses: [{ ...valid, scope: { ...valid.scope,
      evidence: [{ ref: "request", quote: "字".repeat(qualityReviewLimits.quoteCharacters + 1) }] } }], error: /长度须为/ },
    { name: "本地单轮", local: true, responses: [mismatch], error: /scope\.evidence\[0\]\.quote/ },
    { name: "开工后取消", cancel: true, responses: [mismatch], error: /复核已取消/ },
    { name: "修正后全量通过", correctionField: scopeCorrectionField, responses: [mismatch, valid] },
    { name: "AC-2 纠正后仍须提供全部结论", correctionField: scopeCorrectionField,
      responses: [mismatch, { ...valid, verification: undefined }], error: /缺少 verification/ },
    {
      name: "AC-1 第一张工单引文纠正后整单通过",
      correctionField: /breakdown\[0\]\.evidence\[0\]\.quote/,
      responses: [firstBreakdownMismatch, valid],
    },
    {
      name: "AC-2 第二轮拒绝第二张工单的错误引文且不再重试",
      correctionField: /breakdown\[0\]\.evidence\[0\]\.quote/,
      responses: [firstBreakdownMismatch, withBreakdownQuoteMismatch(1)],
      error: /breakdown\[1\]\.evidence\[0\]\.quote/,
    },
    { name: "修正后仍有引文错误", correctionField: scopeCorrectionField, responses: [mismatch, { ...valid, evidence: { ...valid.evidence,
      evidence: [{ ref: "prd", quote: badQuote }] } }], error: /evidence\.evidence\[0\]\.quote/ },
    { name: "修正后缺少验收依据", correctionField: scopeCorrectionField, responses: [mismatch, { ...valid, verification: { ...valid.verification,
      evidence: valid.verification.evidence.slice(0, 1) } }], error: /每项验收/ },
    { name: "修正后缺少关联 Issue 引文", correctionField: scopeCorrectionField, responses: [mismatch, { ...valid, evidence: { ...valid.evidence,
      evidence: valid.evidence.evidence.filter(quote => quote.ref !== "github:issue:70") } }], error: /关联 Issue 正文/ },
    { name: "修正后缺少逐单结论", correctionField: scopeCorrectionField,
      responses: [mismatch, { ...valid, breakdown: valid.breakdown?.slice(0, 1) }], error: /缺少逐单拆分/ },
    { name: "修正后缺少逐单自身引文", correctionField: scopeCorrectionField,
      responses: [mismatch, { ...valid, breakdown: missingOwnTicket }], error: /未引用 T1/ },
  ] as const;
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const stop = new AbortController();
    const prompts: string[] = [];
    const contexts: (string | undefined)[] = [];
    const reviewer = createCodexQualityReviewer(process.cwd(), undefined, 5000, ({ prompt, untrustedContext }) => {
      const response = scenario.responses[prompts.length];
      assert.notEqual(response, undefined, "额外复核越过本轮次数");
      prompts.push(prompt);
      contexts.push(untrustedContext);
      return { finished: Promise.resolve("completed"), close() {}, output() {
        if ("cancel" in scenario) stop.abort(Error("复核已取消"));
        return typeof response === "string" ? response : JSON.stringify(response);
      } };
    }, "local" in scenario ? undefined : "github");
    const result = reviewQuality(packet, fixture.tickets, reviewer, stop.signal, fixture.flow.id);
    if ("error" in scenario) await assert.rejects(result, scenario.error);
    else if ("block" in scenario) assert.match(qualityBlock(await result), scenario.block);
    else assert.equal(qualityCurrent(await result, fixture.flow, fixture.tickets), true);
    assert.equal(prompts.length, scenario.responses.length);
    if ("correctionField" in scenario) {
      assert.match(prompts[1] ?? "", scenario.correctionField);
      assert.equal(contexts[0], contexts[1]);
    }
  });
});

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

const markdownPath = "docs/acceptance/research/sample-manifest.md";
const jsonPath = "config/research/sources/skill.json";
const createPolicy: CreateFilesPolicy = {
  isAllowed: path => path === markdownPath || path === jsonPath,
  maxFiles: 2,
};

async function createDraftFixture() {
  const { tickets } = await deviceTicketPlan();
  const [one, two] = tickets;
  assert.ok(one && two);
  const editPath = "src/device.mts";
  const sourcePath = "docs/device.md";
  const files = Array.from({ length: 17 }, (_, index) => `src/device-${index}.mts`);
  const editable = new Set([editPath, ...files]);
  const evidence = new Set([...editable, sourcePath]);
  const first = { ...one, editPaths: [editPath], sources: [sourcePath] };
  const second = { ...two, editPaths: [files[0]], sources: [sourcePath] };
  function read(items: unknown[], github: boolean, policy?: Partial<CreateFilesPolicy>, kind: DispatchKind = "code") {
    return readDraft(JSON.stringify({ tickets: items }), ["AC-1", "AC-2"], evidence,
      kind, undefined, true, 16_000, github, editable, new Set<string>(), policy);
  }
  return { first, second, editPath, sourcePath, files, read };
}

test("AC-1 GitHub 代码草稿显式开放新建字段并保留校验后的精确路径顺序", async () => {
  const { first, second, read } = await createDraftFixture();
  const checked: string[] = [];
  const policy = new class implements CreateFilesPolicy {
    readonly maxFiles = 2;
    readonly paths = new Set([markdownPath, jsonPath]);
    isAllowed(path: string) {
      checked.push(path);
      return this.paths.has(path);
    }
  }();
  const schema = ticketSchema("code", false, true, true, policy).properties.tickets.items;
  assert.deepEqual(schema.properties.createFiles, { type: "array", items: { type: "string" }, maxItems: 2 });
  assert.ok(schema.required.includes("createFiles"));
  const createFiles = [markdownPath, jsonPath];
  const expected = validateCreateFiles({ ...createPolicy, createFiles, files: first.editPaths, sourcePaths: first.sources });
  const tickets = read([{ ...first, createFiles }, { ...second, createFiles: [] }], true, policy);
  const [ticket] = tickets;
  assert.ok(ticket);
  assert.deepEqual(checked, createFiles);
  assert.deepEqual(expected, [jsonPath, markdownPath]);
  assert.deepEqual(ticket.createFiles, expected);
  assert.deepEqual(ticket.editPaths, first.editPaths);
  assert.deepEqual(ticket.sources, first.sources);
  const [reviewed, unchanged] = qualityTickets(tickets);
  assert.deepEqual(reviewed?.createFiles, expected);
  assert.ok(unchanged && !("createFiles" in unchanged));
});

test("AC-2 未开放的入口和不完整策略拒绝新建，旧草稿缺省或空清单仍可解析", async () => {
  const { first, second, read } = await createDraftFixture();
  const variants: { kind: DispatchKind; github: boolean; policy?: Partial<CreateFilesPolicy> }[] = [
    { kind: "code", github: true },
    { kind: "code", github: false },
    { kind: "code", github: false, policy: createPolicy },
    { kind: "report", github: false },
    { kind: "report", github: false, policy: createPolicy },
    { kind: "report", github: true, policy: createPolicy },
    { kind: "code", github: true, policy: {} },
    { kind: "code", github: true, policy: { isAllowed: createPolicy.isAllowed } },
    { kind: "code", github: true, policy: { maxFiles: 2 } },
    { kind: "code", github: true, policy: { ...createPolicy, maxFiles: -1 } },
    { kind: "code", github: true, policy: { ...createPolicy, maxFiles: 1.5 } },
  ];
  for (const { kind, github, policy } of variants) {
    const schema = ticketSchema(kind, false, true, github, policy).properties.tickets.items;
    assert.equal("createFiles" in schema.properties, false);
    assert.equal(schema.required.includes("createFiles"), false);
    const items = [first, second].map(item => ({ ...item,
      ...(kind === "report" ? { editPaths: undefined } : {}),
      ...(!github ? { delivery: undefined } : {}),
    }));
    const parse = (createFiles: unknown) => read(items.map((item, index) => index === 0 ? { ...item, createFiles } : item),
      github, policy, kind);
    assert.throws(() => parse([markdownPath]), /新建文件清单/);
    assert.throws(() => parse(null), /新建文件清单/);
    assert.throws(() => parse(""), /新建文件清单/);
    for (const value of [undefined, []]) {
      const result = parse(value);
      assert.equal(result.length, 2);
      assert.ok(result.every(ticket => !("createFiles" in ticket)));
    }
  }
  for (const createFiles of [undefined, []]) {
    const result = read([{ ...first, createFiles }, second], true, createPolicy);
    assert.equal(result.length, 2);
    assert.ok(result.every(ticket => !("createFiles" in ticket)));
  }
  const zero = { ...createPolicy, maxFiles: 0 };
  assert.throws(() => read([{ ...first, createFiles: [markdownPath] }, second], true, zero), /新建文件清单/);
  assert.doesNotThrow(() => read([{ ...first, createFiles: [] }, second], true, zero));
});

test("AC-3 新建清单的未获准、格式、重复、编辑冲突、资料冲突和超额均整单拒绝", async () => {
  const { first, second, editPath, sourcePath, read } = await createDraftFixture();
  const malformed = "docs/../device-example.md";
  // 特意允许格式错误和重叠路径，确保这些用例只能由对应的结构或冲突检查拦截。
  const allowed = new Set([markdownPath, jsonPath, malformed, editPath, sourcePath]);
  const policy = { isAllowed: (path: string) => allowed.has(path), maxFiles: 2 };
  const cases = [
    { reason: "未获准路径", createFiles: [markdownPath, "docs/unapproved.md"] },
    { reason: "非法格式", createFiles: [markdownPath, malformed] },
    { reason: "重复路径", createFiles: [markdownPath, markdownPath] },
    { reason: "与编辑文件重叠", createFiles: [markdownPath, editPath] },
    { reason: "与只读资料重叠", createFiles: [markdownPath, sourcePath] },
    { reason: "超过额度", createFiles: [markdownPath, jsonPath], maxFiles: 1 },
  ];
  assert.doesNotThrow(() => read([{ ...first, createFiles: [markdownPath, jsonPath] }, second], true, policy));
  for (const { reason, createFiles, maxFiles } of cases) {
    assert.throws(() => read([{ ...first, createFiles }, second], true,
      { ...policy, maxFiles: maxFiles ?? policy.maxFiles }), /新建文件清单/, reason);
  }
});

test("AC-3 同批新建路径避开其他工单的编辑、资料及新建路径", async () => {
  const { first, second, editPath, sourcePath, read } = await createDraftFixture();
  const policy = { isAllowed: () => true, maxFiles: 1 };
  const [secondEdit] = second.editPaths;
  assert.ok(secondEdit);
  const draft = { ...first, createFiles: [markdownPath] };
  const dependent = { ...second, dependsOn: [first.id], delivery: { ...second.delivery,
    prerequisites: [{ ticket: first.id, reason: "依赖已合并的设备信息接口" }] } };
  for (const later of [second, dependent]) {
    const result = read([draft, { ...later, createFiles: [jsonPath] }], true, policy);
    assert.deepEqual(result.map(ticket => ticket.createFiles), [[markdownPath], [jsonPath]]);
    for (const path of [markdownPath, markdownPath.toUpperCase()]) {
      assert.throws(() => read([draft, { ...later, createFiles: [path] }], true, policy), /新建文件清单/);
    }
    assert.throws(() => read([{ ...first, createFiles: [secondEdit] }, later], true, policy), /新建文件清单/);
    assert.throws(() => read([first, { ...later, createFiles: [editPath] }], true, policy), /新建文件清单/);
    assert.throws(() => read([{ ...first, sources: [], createFiles: [sourcePath] }, later], true, policy), /新建文件清单/);
  }
});

test("AC-4 旧草稿允许编辑文件同时作为资料，新建清单不能替代已有编辑文件或改变编辑限额", async () => {
  const { first, second, editPath, files, read } = await createDraftFixture();
  const shared = { ...first, sources: [editPath] };
  const [legacy] = read([shared, second], true);
  assert.ok(legacy);
  assert.deepEqual(legacy.editPaths, [editPath]);
  assert.deepEqual(legacy.sources, [editPath]);
  assert.doesNotThrow(() => read([{ ...shared, createFiles: [markdownPath] }, second], true, createPolicy));
  const other = { ...second, editPaths: [editPath] };
  for (const [github, limit] of [[true, 16], [false, 4]] as const) {
    const schema = ticketSchema("code", false, true, github, createPolicy).properties.tickets.items.properties;
    assert.equal(schema.editPaths?.minItems, 1);
    assert.equal(schema.editPaths?.maxItems, limit);
    const parse = (editPaths: string[]) => read([{ ...first, editPaths }, other], github, createPolicy);
    assert.doesNotThrow(() => parse(files.slice(0, 1)));
    assert.doesNotThrow(() => parse(files.slice(0, limit)));
    assert.throws(() => parse([]), /代码工单必须列出/);
    assert.throws(() => parse(files.slice(0, limit + 1)), /代码工单必须列出/);
    assert.throws(() => parse(["src/missing.mts"]), /编辑文件必须来自冻结的仓库/);
    assert.throws(() => parse([editPath, editPath]), /编辑文件必须来自冻结的仓库/);
  }
  for (const editPaths of [undefined, []]) {
    assert.throws(() => read([{ ...first, editPaths, createFiles: [markdownPath] }, second], true, createPolicy),
      /代码工单必须列出/);
  }
});

test("AC-4 GitHub 串行和并行工单保持编辑互斥，本地仅禁止并行重复编辑", async () => {
  const { first, second, read } = await createDraftFixture();
  const conflict = { ...second, editPaths: first.editPaths };
  const dependent = { ...conflict, dependsOn: [first.id], delivery: { ...second.delivery,
    prerequisites: [{ ticket: first.id, reason: "依赖已合并的设备信息接口" }] } };
  const withCreate = { ...first, createFiles: [markdownPath] };
  assert.throws(() => read([withCreate, conflict], true, createPolicy), /编辑文件重复分配/);
  assert.throws(() => read([withCreate, dependent], true, createPolicy), /编辑文件重复分配/);
  assert.throws(() => read([first, conflict], false, createPolicy), /可并行执行的工单不能重复分配编辑文件/);
  assert.doesNotThrow(() => read([first, dependent], false, createPolicy));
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
  const appServer = fileURLToPath(new URL("../../fixtures/codex/app-server.mjs", import.meta.url));
  const reviewer = createCodexQualityReviewer(process.cwd(), undefined, 5000, options =>
    startCodexReadOnlyTask({ ...options, command: [process.execPath, appServer, "quality-result", output] }));
  const receipt = await reviewQuality(packet, tickets, reviewer, new AbortController().signal);
  assert.equal(receipt.breakdown?.length, tickets.length);
  assert.equal(qualityBlock(receipt), "");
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

test("AC-4 会话失败、截止关闭和取消均结束本轮复核", { timeout: 3000 }, async () => {
  const { tickets, packet: frozen } = await deviceTicketPlan();
  const packet = frozen(tickets);
  const output = qualityReviewOutput(packet);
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
  const { flow, tickets, packet: frozen } = await deviceTicketPlan();
  const packet = frozen(tickets);
  const output = qualityReviewOutput(packet);
  const signal = new AbortController().signal;
  const reviewer = async (received: typeof packet, cancellation: AbortSignal, flowId?: string) => {
    assert.equal(received, packet);
    assert.equal(cancellation, signal);
    assert.equal(flowId, undefined);
    return JSON.stringify(output);
  };
  const receipt = await reviewQuality(packet, tickets, reviewer, signal);
  assert.equal(qualityCurrent(receipt, flow, tickets), true);
});
