import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

class AuditElement extends EventTarget {
  children: AuditElement[] = [];
  dataset: Record<string, string> = {};
  hidden = false;
  open = false;
  value = "";
  private text: string;

  constructor(text = "") {
    super();
    this.text = text;
  }

  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(text: string) { this.replaceChildren(); this.text = text; }
  append(...children: AuditElement[]) { this.children.push(...children); }
  replaceChildren(...children: AuditElement[]) { this.children = children; this.text = ""; }
  querySelectorAll(_selector: string) { return this.children.flatMap(row => row.children.filter(child => child.open)); }
  setAttribute() {}
}

async function auditViewFixture(t: TestContext) {
  const elements = new Map<string, AuditElement>();
  function element(selector: string) {
    let current = elements.get(selector);
    if (!current) {
      current = new AuditElement();
      elements.set(selector, current);
    }
    return current;
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { querySelector: element } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });

  const range = element("#audit-range");
  const logType = element("#audit-log-type");
  range.value = "7";
  logType.value = "business";
  const queries = new Map<string, Array<(response: Response) => void>>();
  t.mock.method(globalThis, "fetch", (input: unknown) => {
    if (input === "/api/activity") return Promise.resolve(new Response(null, { status: 200 }));
    const url = new URL(String(input), "http://workbench.invalid");
    assert.equal(url.pathname, "/api/audit");
    const days = url.searchParams.get("days");
    assert.ok(days);
    const pending = queries.get(days) ?? [];
    queries.set(days, pending);
    return new Promise<Response>(resolve => { pending.push(resolve); });
  });
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  async function select(days: string, index = 0) {
    await flush();
    const resolve = queries.get(days)?.splice(index, 1)[0];
    assert.ok(resolve, `缺少 ${days} 天的查询`);
    return resolve;
  }
  async function respond(days: string, ...result: [count: number, label: string] | [status: 403]) {
    const resolve = await select(days);
    if (result.length === 1) {
      resolve(new Response(null, { status: 403 }));
      return flush();
    }
    const [count, label] = result;
    resolve(Response.json({
      generatedAt: 1000, missed: false,
      thresholds: { repeatClickMs: 600, quickReturnMs: 1500, insightMinCount: 2 },
      totals: { "request.submitted": count }, clicks: [], transitions: [],
      recent: [{ id: 1, at: 1000, kind: "request.submitted", details: { text: `流程 ${label}` } }],
      interactions: [{ id: 2, at: 1000, kind: "ui.click", view: "home", control: "open-audit", subject: `操作 ${label}` }],
    }));
    await flush();
  }
  function assertReport(count: number, log: string) {
    assert.equal(element("#audit-totals").children[0]?.children[1]?.textContent, String(count));
    assert.ok(element("#audit-events").textContent.includes(log));
    assert.equal(element("#audit-log-count").textContent, "显示 1 条");
  }
  function assertEmpty() {
    for (const selector of ["#audit-totals", "#audit-clicks", "#audit-paths", "#audit-insights", "#audit-events",
      "#audit-log-count", "#audit-status", "#audit-click-rule", "#audit-return-rule"]) {
      assert.equal(element(selector).textContent, "", selector);
    }
  }
  const { createAuditView } = await import(new URL("../../src/workbench/public/audit.mjs", import.meta.url).href);
  const view = createAuditView((_tag: string, _className?: string, text?: string) => new AuditElement(text));
  return { view, element, range, logType, select, respond, flush, assertReport, assertEmpty };
}

test("AC-1 审计刷新收到 403 后清空已显示报告", async t => {
  const { view, respond, assertReport, assertEmpty } = await auditViewFixture(t);
  const initial = view.refresh();
  await respond("7", 17, "AC-1 合成审计记录");
  await initial;
  assertReport(17, "流程 AC-1 合成审计记录");

  const refresh = view.refresh();
  await respond("7", 403);
  await refresh;
  assertEmpty();
});

test("成员切换清空旧审计报告，旧请求迟到的 403 不影响新报告", async t => {
  const { view, element, range, select, respond, assertReport, assertEmpty } = await auditViewFixture(t);
  const initial = view.refresh();
  await respond("7", 17, "旧成员审计记录");
  await initial;
  assertReport(17, "流程 旧成员审计记录");

  const oldRefresh = view.refresh();
  const resolveOld = await select("7");
  view.invalidate();
  assertEmpty();

  range.value = "1";
  const newRefresh = view.refresh();
  await respond("1", 1, "新成员一天审计记录");
  await newRefresh;
  assertReport(1, "流程 新成员一天审计记录");

  resolveOld(new Response(null, { status: 403 }));
  await oldRefresh;
  assertReport(1, "流程 新成员一天审计记录");
  assert.ok(!element("#audit-events").textContent.includes("旧成员审计记录"));
});

test("AC-3 审计区重开保留 30 天和记录类型，迟到的 7 天报告不覆盖结果", async t => {
  const { view, element, range, logType, respond, flush, assertReport } = await auditViewFixture(t);
  const sevenDays = view.refresh();
  await flush();
  range.value = "30";
  range.dispatchEvent(new Event("change"));
  logType.value = "interaction";
  logType.dispatchEvent(new Event("change"));
  await respond("30", 30, "最近 30 天");
  assertReport(30, "操作 最近 30 天");

  const panel = element("#audit");
  panel.hidden = true;
  await flush();
  panel.hidden = false;
  const reopened = view.refresh();
  assert.equal(range.value, "30");
  assert.equal(logType.value, "interaction");
  assertReport(30, "操作 最近 30 天");
  await respond("30", 31, "重开后的 30 天");
  await reopened;
  await respond("7", 7, "迟到的 7 天");
  await sevenDays;
  assertReport(31, "操作 重开后的 30 天");
  assert.equal(range.value, "30");
  assert.equal(logType.value, "interaction");
});

test("AC-5 切换成员或登录失效时立即清空审计区，迟到的成功查询无法恢复旧报告", async t => {
  for (const reason of ["切换成员", "登录失效"]) {
    await t.test(reason, async t => {
      const { view, element, logType, respond, assertReport, assertEmpty } = await auditViewFixture(t);
      const initial = view.refresh();
      await respond("7", 2, "原成员");
      await initial;
      assertReport(2, "流程 原成员");
      assert.ok(element("#audit-status").textContent);

      const held = view.refresh();
      await Promise.resolve();
      view.invalidate();
      assertEmpty();
      logType.value = "interaction";
      logType.dispatchEvent(new Event("change"));
      assertEmpty();
      if (reason === "切换成员") {
        const current = view.refresh();
        // 两次查询的范围相同，先放行旧请求，验证它在新报告到达前也不能填回页面。
        await respond("7", 99, "迟到的原成员");
        await held;
        assertEmpty();
        await respond("7", 3, "当前成员");
        await current;
        assertReport(3, "操作 当前成员");
      } else {
        await respond("7", 99, "迟到的原成员");
        await held;
        assertEmpty();
      }
    });
  }
});
