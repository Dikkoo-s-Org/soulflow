import assert from "node:assert/strict";
import test from "node:test";
import { freezePlanningSources } from "../../src/workbench/frozen-planning-sources.mts";
import { frozenNavigationFixture } from "./fixtures/navigation.mts";

const files = {
  "tests/orders.test.mts": 'import { subtotal } from "../src/orders.mts"; test("orders", () => subtotal());',
  "src/orders.mts": 'import { orderTotal } from "./order-total.mts"; export function subtotal() { return orderTotal(); }',
  "src/order-total.mts": 'import { tax } from "./tax.mts"; export function orderTotal() { return tax; }',
  "src/tax.mts": "export const tax = 1;",
  "src/refunds.mts": "export const refund = 2;",
  "src/other.mts": "export const other = 3;",
};

test("[Issue #637] [AC-1] 保留命中测试和实现后，独立退款入口不被订单导入链挤掉", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, files);
  const { revision } = evidence.repository;
  const selection = await freezePlanningSources(repo, revision, ["src/other.mts"], 3, { question: "orders 和 refunds" });
  assert.deepEqual(selection?.files.map(file => file.path), ["tests/orders.test.mts", "src/orders.mts", "src/refunds.mts"]);
});

test("[Issue #637] [AC-2] 问题点名函数时，真实引用优先于材料中的独立入口", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, files);
  const priority = ["tests/orders.test.mts", "src/orders.mts"];
  const result = await freezePlanningSources(repo, evidence.repository.revision, ["src/refunds.mts"], 3,
    { question: "subtotal() 如何计算 refunds", priority });
  assert.deepEqual(result?.files.map(file => file.path), [...priority, "src/order-total.mts"]);
});

test("[Issue #637] [AC-1] 只命中目录时参考平级模块的共同入口，不靠路径字序", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    ...files,
    "src/billing/cache.mts": "export const unrelated = 1;",
    "src/portal/billing/page.mts": "export function showBilling() { invoice(); showOther(); /* missing(); */ }",
    "src/portal/support/page.mts": "export const support = 2;",
    "src/portal/customers/page.mts": "export const customers = 3;",
    "src/invoice.mts": "export function invoice() { return 4; }",
  });
  const { revision } = evidence.repository;
  const query = { question: "orders 和 billing" };
  const result = await freezePlanningSources(repo, revision, [], 3, query);
  assert.deepEqual(result?.files.map(file => file.path),
    ["tests/orders.test.mts", "src/orders.mts", "src/portal/billing/page.mts"]);
  const related = await freezePlanningSources(repo, revision, ["src/other.mts", "src/invoice.mts"], 4, query);
  assert.equal(related?.files[3]?.path, "src/invoice.mts");
  assert.match(related?.files[3]?.reason ?? "", /待核对/);
  const noise = await freezePlanningSources(repo, revision, ["src/other.mts", "src/missing.mts"], 4, query);
  assert.equal(noise?.files[3]?.path, "src/order-total.mts");
});

test("[Issue #637] [AC-2] 必读文档不替代实现，混入同词路径仍保留真实依赖", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    ...files,
    "tests/support.mts": "export const fixture = 1;",
    "src/portal/billing.mts": "export function billing() { showSummary(); showInvoice(); showDetails(); }",
    "src/portal/invoice.mts": "export const invoice = 1;",
    "src/archive/summary.mts": "export const summary = 2;",
    "src/archive/details.mts": "export const details = 3;",
    "AGENTS.md": "订单示例",
  });
  const hints = ["src/archive/summary.mts", "src/archive/details.mts", "src/portal/invoice.mts"];
  for (const priority of [[], ["AGENTS.md"], ["tests/support.mts"]]) {
    for (const material of [hints, [...hints].reverse()]) {
      const result = await freezePlanningSources(repo, evidence.repository.revision, material, priority.length + 5,
        { question: "orders 和 billing", priority });
      assert.deepEqual(result?.files.map(item => item.path), [...priority, "tests/orders.test.mts", "src/orders.mts",
        "src/portal/billing.mts", "src/portal/invoice.mts", "src/order-total.mts"]);
    }
  }
});

test("[Issue #637] [AC-1] 同一个问题词的不同译名不重复补查，保留用户明确写出的区别", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    "tests/ticket.test.mts": 'test("工单", () => {});',
    "src/ticket.mts": 'import { ticketValid } from "./policy.mts"; export const ok = ticketValid();',
    "src/policy.mts": "export function ticketValid() { return true; }",
    "src/issue.mts": "export const issue = 1;",
  });
  const priority = ["tests/ticket.test.mts", "src/ticket.mts"];
  const last = async (question: string) => (await freezePlanningSources(repo, evidence.repository.revision, [], 3,
    { priority, question }))?.files[2]?.path;
  assert.equal(await last("怎样核验工单"), "src/policy.mts");
  assert.equal(await last("ticket 和 issue 有何区别"), "src/issue.mts");
});

test("[Issue #637] [AC-2] 孤立的部分文件名相似不足以抢占已知依赖", async t => {
  const { repo, evidence } = await frozenNavigationFixture(t, {
    ...files,
    "src/auto-save.mts": "export const saved = true;",
  });
  const result = await freezePlanningSources(repo, evidence.repository.revision, [], 3, { question: "orders 如何自动计算？" });
  assert.equal(result?.files[2]?.path, "src/order-total.mts");
});
