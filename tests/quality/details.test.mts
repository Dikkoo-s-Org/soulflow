import assert from "node:assert/strict";
import test from "node:test";
import type { BatchAcceptance, QualityReceipt } from "../../src/planning/tickets/quality.mts";
import type { DeliveryEvidence, DeliveryReviewReceipt } from "../../src/planning/delivery-review.mts";

class Element {
  dataset: Record<string, string> = {};
  children: Element[] = [];
  hidden = true;
  open = false;
  readonly text: string;
  readonly tag: string;
  disabled = false;
  type = "";
  href = "";
  target = "";
  rel = "";
  private listener?: () => Promise<void>;
  constructor(text = "", tag = "details") { this.text = text; this.tag = tag; }
  addEventListener(event: string, listener: () => Promise<void>) {
    assert.equal(event, "click");
    this.listener = listener;
  }
  async click() {
    assert.ok(this.listener);
    await this.listener();
  }
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  get textContent(): string { return [this.text, ...this.children.map(child => child.textContent)].join(" "); }
}

const node = (tag: string, _className?: string, text?: string) => new Element(text, tag);

test("质量依据使用纯文本，轮询保留展开状态，切换批次或缺回执时清理旧详情", async () => {
  const { renderQualityDetails }: {
    renderQualityDetails(details: Element, createNode: typeof node, quality?: QualityReceipt, batchAcceptance?: BatchAcceptance[]): void;
  } = await import(new URL("../../src/workbench/public/quality-details.mjs", import.meta.url).href);
  const pass = { status: "pass" as const, summary: "符合验收要求", evidence: [{ ref: "request", quote: "<b>引用原文</b>" }] };
  const quality: QualityReceipt = {
    policy: 1, flowDigest: "flow", batchDigest: "first",
    documents: [{ kind: "development-plan", id: "plan", version: 2 }],
    checks: { scope: pass, evidence: pass, verification: pass },
  };
  const details = new Element();
  renderQualityDetails(details, node, quality);
  assert.equal(details.hidden, false);
  assert.equal(details.open, false);
  assert.match(details.children[0]?.text ?? "", /已通过/);
  assert.match(details.textContent, /development-plan · v2 · plan/);
  assert.match(details.textContent, /request · <b>引用原文<\/b>/);
  const summary = details.children[0];
  details.open = true;
  renderQualityDetails(details, node, structuredClone(quality));
  assert.equal(details.open, true);
  assert.equal(details.children[0], summary);
  renderQualityDetails(details, node, { ...quality, batchDigest: "second", checks: {
    ...quality.checks, scope: { ...pass, status: "block", summary: "超出范围" },
  } });
  assert.equal(details.open, false);
  assert.match(details.children[0]?.text ?? "", /已拦截/);
  assert.match(details.textContent, /范围 · 拦截 · 超出范围/);
  renderQualityDetails(details, node, quality, [
    { criterion: "AC-2", owner: "related-issue", issue: 3, basis: "已有能力证据", procedure: "查看已有能力", expected: "回放一次验证" },
  ]);
  assert.match(details.textContent, /另行待验收（不建 Issue）.*AC-2 · 关联 Issue #3/);
  renderQualityDetails(details, node);
  assert.equal(details.hidden, true);
  assert.deepEqual(details.children, []);
});

const { renderDeliveryReviews }: {
  renderDeliveryReviews(details: Element, createNode: typeof node, flowId: string | undefined,
    entries: readonly unknown[], acceptRepairs?: (issue: number, target: unknown) => Promise<void>): void;
} = await import(new URL("../../src/workbench/public/quality-details.mjs", import.meta.url).href);

type Criterion = NonNullable<DeliveryReviewReceipt["requirements"]>["criteria"][number];
const head = "12345678" + "a".repeat(32);
const previousHead = "12345678" + "b".repeat(32);
const implementation = { status: "pass" as const, summary: "实现与测试符合代码规范",
  evidence: [{ ref: "change:1", quote: "<b>代码引文</b>" }] };

function blockedCriterion(criterion: string, summary: string, extra: Criterion["evidence"] = []): Criterion {
  return { criterion, status: "block", summary,
    evidence: [{ ref: `criterion:${criterion}`, quote: `验收原文 ${criterion}` }, ...extra] };
}

function ticket(number: number, conclusions: Pick<DeliveryReviewReceipt, "status" | "implementation" | "requirements">) {
  const pull = number + 100;
  const key = { issue: number, pull, head, plan: { version: 3 } };
  return { number, pull, head, reviews: [{ current: true, key, ...conclusions }] };
}

function outerText(details: Element) {
  return details.children.filter(child => child.tag !== "details").map(child => child.textContent).join("\n");
}

function reviewRows(details: Element) {
  return details.children.filter(child => child.tag === "details");
}

test("AC-1 代码通过与需求阻塞分别展示，保留原始原因和折叠引文", () => {
  const details = new Element();
  const criteria = [blockedCriterion("AC-1", "<em>缺少提交对应的验证</em>"),
    blockedCriterion("AC-2", "手机端尚未验证", [{ ref: "rule:1", quote: "npm run check" }]),
    { ...blockedCriterion("AC-3", "已核对的项目"), status: "pass" as const }];
  renderDeliveryReviews(details, node, "flow", [ticket(21, { status: "block", implementation, requirements: { criteria } })]);
  assert.equal(details.hidden, false);
  const summary = outerText(details);
  assert.match(summary, /Issue #21 · PR #121 · 12345678 · 有阻塞/);
  assert.match(summary, /代码与测试质量 · 通过 · 实现与测试符合代码规范/);
  assert.match(summary, /需求与验收 · 2 项有阻塞/);
  assert.match(summary, /AC-1 · 有阻塞 · <em>缺少提交对应的验证<\/em> · 仅有验收原文，请补充/);
  assert.match(summary, /AC-2 · 有阻塞 · 手机端尚未验证 · 请核对/);
  assert.doesNotMatch(summary, /已核对的项目|测试失败|已确认交付验收|允许合并|查看证据/);
  const [row] = reviewRows(details);
  assert.ok(row);
  assert.equal(row.open, false);
  row.open = true;
  const axes = reviewRows(row);
  assert.equal(axes.length, 2);
  for (const axis of axes) axis.open = true;
  assert.match(row.textContent, /当前 · 12345678 · 计划 v3 · 有阻塞/);
  assert.match(row.textContent, /change:1 · <b>代码引文<\/b>/);
  assert.match(row.textContent, /criterion:AC-1 · 验收原文 AC-1/);
  assert.match(row.textContent, /rule:1 · npm run check/);
  assert.match(row.textContent, /AC-3 · 通过 · 已核对的项目/);
});

test("AC-1 数字序号、通用命令和其他编号的引用不能证明该项已验证", () => {
  for (const citation of [{ ref: "1", quote: "验证成功" }, { ref: "verification:1", quote: "npm run check" },
    { ref: "verification:AC-10", quote: "AC-10 验证通过" }, { ref: "rule:2", quote: "要求运行测试" }]) {
    const details = new Element();
    const criteria = [blockedCriterion("AC-1", "尚缺可靠依据", [citation])];
    renderDeliveryReviews(details, node, "flow", [ticket(21, { status: "block", implementation, requirements: { criteria } })]);
    assert.match(outerText(details), /AC-1 · 有阻塞 · 尚缺可靠依据 · 请核对/);
    assert.doesNotMatch(outerText(details), /查看证据|测试失败|AC-1 · 通过/);
    assert.ok(reviewRows(details)[0]?.textContent.includes(citation.quote));
  }
});

test("AC-1 实际验证与普通引用投影为相同引文时，保留事实并提示核对归属", () => {
  const verification: DeliveryEvidence = { id: "verification:AC-1", kind: "verification", criteria: ["AC-1"],
    outcome: "fail", text: `提交 ${head} 的 AC-1 手机端验证未通过` };
  const rule: DeliveryEvidence = { id: verification.id, kind: "rule", text: verification.text };
  const citation = (source: DeliveryEvidence) => ({ ref: source.id, quote: source.text });
  assert.deepEqual(citation(verification), citation(rule));
  const details = new Element();
  const criteria = [blockedCriterion("AC-1", "手机端验证未通过", [citation(verification)])];
  renderDeliveryReviews(details, node, "flow", [ticket(21, { status: "block", implementation, requirements: { criteria } })]);
  assert.match(outerText(details), /AC-1 · 有阻塞 · 手机端验证未通过 · 请核对/);
  const [row] = reviewRows(details);
  assert.ok(row);
  row.open = true;
  for (const axis of reviewRows(row)) axis.open = true;
  assert.ok(row.textContent.includes(verification.text));
});

test("AC-1 部分验证保留已知事实并提示补齐剩余验证", () => {
  const details = new Element();
  const criteria = [blockedCriterion("AC-2", "桌面端已通过，手机端尚未验证", [
    { ref: "verification:2", quote: "桌面端已通过" },
  ])];
  renderDeliveryReviews(details, node, "flow", [ticket(21, { status: "block", implementation, requirements: { criteria } })]);
  assert.match(outerText(details), /AC-2 · 有阻塞 · 桌面端已通过，手机端尚未验证.*补齐剩余验证及证据/);
  assert.doesNotMatch(outerText(details), /测试失败|AC-2 · 通过/);
});

test("AC-2 当前标记、工单、PR 和完整提交必须同时匹配，历史通过不能覆盖当前阻塞", () => {
  const details = new Element();
  const entry = ticket(21, { status: "block", implementation,
    requirements: { criteria: [blockedCriterion("AC-2", "当前缺少验证")] } });
  const [current] = entry.reviews;
  assert.ok(current);
  const old = { ...current, status: "pass" as const, implementation: { ...implementation, summary: "旧实现结论" },
    requirements: { criteria: [{ ...blockedCriterion("AC-2", "旧验收通过"), status: "pass" as const }] } };
  const invalid = [{ ...old, current: false }, { ...old, key: { ...old.key, issue: 22 } },
    { ...old, key: { ...old.key, pull: 122 } }, { ...old, key: { ...old.key, head: previousHead } }];
  renderDeliveryReviews(details, node, "flow", [{ ...entry, reviews: [...invalid, current] }]);
  assert.match(outerText(details), /当前缺少验证/);
  assert.doesNotMatch(outerText(details), /旧实现结论|旧验收通过/);
  assert.equal(reviewRows(details).filter(row => row.children[0]?.text.startsWith("当前 ·")).length, 1);
  assert.ok(reviewRows(details).some(row => row.textContent.includes("旧验收通过")));
  renderDeliveryReviews(details, node, "flow", [{ ...entry, reviews: invalid }]);
  assert.match(outerText(details), /等待复核/);
  assert.match(outerText(details), /暂无与当前工单、PR 和提交匹配的复核结论/);
  assert.doesNotMatch(outerText(details), /旧实现结论|旧验收通过|当前缺少验证/);
  const history = reviewRows(details);
  assert.equal(history.length, invalid.length);
  assert.ok(history.every(row => row.children[0]?.text.startsWith("历史 ·")));
});

test("AC-2 多工单分别展示缺失结论、整体证据不完整和复核进度", () => {
  const details = new Element();
  const codeOnly = ticket(21, { status: "incomplete", implementation });
  const productOnly = ticket(22, { status: "block", requirements: { criteria: [blockedCriterion("AC-2", "缺少手机验证")] } });
  const passedProduct = ticket(23, { status: "incomplete", requirements: {
    criteria: [{ ...blockedCriterion("AC-1", "验收项已验证"), status: "pass" }],
  } });
  renderDeliveryReviews(details, node, "flow", [codeOnly, productOnly, passedProduct,
    { ...ticket(24, { status: "incomplete" }), reviews: [], running: true },
    { ...ticket(25, { status: "incomplete" }), reviews: [], unavailable: true },
    ticket(26, { status: "incomplete" }),
    ticket(27, { status: "block", implementation: { ...implementation, status: "block", summary: "实现缺少回归测试" } })]);
  // 补证文字也带有工单号，只用包含提交短号的工单标题分段。
  const sections = outerText(details).split(/Issue #(?=\d+ · PR #\d+ · [a-f0-9]{8} ·)/);
  assert.match(sections[1] ?? "", /21 · PR #121 · 12345678 · 证据不完整[\s\S]*代码与测试质量 · 通过[\s\S]*缺少需求复核结论/);
  assert.match(sections[2] ?? "", /22 · PR #122 · 12345678 · 有阻塞[\s\S]*缺少实现复核结论[\s\S]*AC-2 · 有阻塞 · 缺少手机验证/);
  assert.match(sections[3] ?? "", /23 · PR #123 · 12345678 · 证据不完整[\s\S]*缺少实现复核结论[\s\S]*需求与验收 · 1 项通过/);
  assert.match(sections[4] ?? "", /24 · PR #124 · 12345678 · 正在复核/);
  assert.match(sections[5] ?? "", /25 · PR #125 · 12345678 · 证据暂不可用/);
  assert.match(sections[6] ?? "", /证据不完整[\s\S]*缺少实现复核结论[\s\S]*缺少需求复核结论/);
  assert.match(sections[7] ?? "", /代码与测试质量 · 有阻塞 · 实现缺少回归测试[\s\S]*缺少需求复核结论/);
  assert.doesNotMatch(outerText(details), /AC-\d+ · 证据不完整|AC-\d+ · incomplete|测试失败/);
});

test("AC-2 相同轮询保留展开节点，回执更新、对话切换和空列表清理旧摘要", () => {
  const details = new Element();
  const entries = [ticket(21, { status: "block", implementation,
    requirements: { criteria: [blockedCriterion("AC-2", "旧阻塞原因")] } })];
  renderDeliveryReviews(details, node, "first", entries);
  details.open = true;
  const [row] = reviewRows(details);
  assert.ok(row);
  row.open = true;
  const [axis] = reviewRows(row);
  assert.ok(axis);
  axis.open = true;
  renderDeliveryReviews(details, node, "first", structuredClone(entries));
  assert.equal(details.open, true);
  assert.equal(reviewRows(details)[0], row);
  assert.equal(row.open, true);
  assert.equal(reviewRows(row)[0], axis);
  assert.equal(axis.open, true);
  renderDeliveryReviews(details, node, "first", [ticket(21, { status: "incomplete", implementation })]);
  assert.equal(details.open, true);
  assert.doesNotMatch(details.textContent, /旧阻塞原因/);
  assert.match(outerText(details), /缺少需求复核结论/);
  renderDeliveryReviews(details, node, "second", [ticket(22, { status: "incomplete" })]);
  assert.equal(details.open, false);
  assert.doesNotMatch(details.textContent, /Issue #21|实现与测试符合代码规范/);
  assert.match(outerText(details), /Issue #22/);
  renderDeliveryReviews(details, node, undefined, []);
  assert.equal(details.hidden, true);
  assert.deepEqual(details.children, []);
});

test("AC-2 验收确认、取消、回调恢复与续修状态和链接保持原行为", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  let confirmed = false;
  const prompts: string[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    confirm(message: string) { prompts.push(message); return confirmed; },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const details = new Element();
  const entry = ticket(21, { status: "incomplete", implementation });
  const target = { pull: entry.pull, head, packetId: "packet" };
  const calls: [number, unknown][] = [];
  let fail = false;
  const accept = async (issue: number, value: unknown) => {
    calls.push([issue, value]);
    if (fail) throw Error("验收回调失败");
  };
  const url = "https://github.com/example/project/issues/42";
  const repairs = [{ head, state: "running" }, { head: previousHead, state: "linked", issue: 42, url }];
  renderDeliveryReviews(details, node, "flow", [{ ...entry, acceptRepairs: target, repairs,
    repairUnavailable: "<b>等待续修核对</b>" }], accept);
  const button = details.children.find(child => child.tag === "button");
  assert.ok(button);
  assert.equal(button.type, "button");
  assert.equal(button.text, "确认交付验收");
  assert.match(outerText(details), /正在续修/);
  assert.match(outerText(details), /已关联修复工单/);
  assert.match(outerText(details), /<b>等待续修核对<\/b>/);
  const link = details.children.flatMap(child => child.children).find(child => child.tag === "a");
  assert.ok(link);
  assert.equal(link.href, url);
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener");
  assert.match(link.text, /Issue #42/);
  await button.click();
  assert.equal(calls.length, 0);
  assert.equal(button.disabled, false);
  assert.match(prompts[0] ?? "", /PR #121/);
  confirmed = true;
  const pending = button.click();
  assert.equal(button.disabled, true);
  await pending;
  assert.equal(button.disabled, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.[0], 21);
  assert.equal(calls[0]?.[1], target);
  fail = true;
  await assert.rejects(button.click(), /验收回调失败/);
  assert.equal(button.disabled, false);
  assert.equal(prompts.length, 3);
  renderDeliveryReviews(details, node, "flow", [{ ...entry, acceptedRepairs: 0 }], accept);
  assert.equal(details.children.some(child => child.tag === "button"), false);
  assert.match(outerText(details), /已确认交付验收 · 已回读 0 张修复单关闭/);
  renderDeliveryReviews(details, node, "flow", [entry], accept);
  assert.equal(details.children.some(child => child.tag === "button"), false);
  assert.doesNotMatch(outerText(details), /已确认交付验收|等待续修核对/);
});
