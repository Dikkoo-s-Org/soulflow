import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readFile, } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test, { type TestContext } from "node:test";

test("#195 归档按版本恢复段落位置，回调保留挂载节点与原文", async () => {
  const { createDocumentMarkdown } = await import(new URL("../../src/workbench/public/archive/markdown.mjs", import.meta.url).href);
  const { default: MarkdownIt } = await import("markdown-it/browser");
  class Element extends EventTarget {
    children: Element[] = [];
    dataset: Record<string, string> = {};
    scrollTop = 0;
    clientTop = 0;
    textContent = "";
    innerHTML = "";
    open = false;
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren(...children: Element[]) { this.children = children; }
    contains() { return false; }
    querySelectorAll() { return this.children.flatMap(child => child.children); }
    querySelector(selector: string) {
      const section = /data-section-index="(\d+)"/.exec(selector)?.[1];
      return this.children.find(child => String(child.dataset.sectionIndex) === section);
    }
    getBoundingClientRect() {
      return { top: this === reader ? 0 : Number(this.dataset.sectionIndex ?? 0) * 100 - reader.scrollTop };
    }
    setAttribute() {}
    removeAttribute() {}
    showModal() { this.open = true; }
  }
  const reader = new Element();
  const elements = new Map([["#archive-document", reader]]);
  const querySelector = (id: string) => {
    const element = elements.get(id) ?? new Element();
    elements.set(id, element);
    return element;
  };
  const text = await readFile(new URL("../../src/workbench/public/archive/view.mjs", import.meta.url), "utf8");
  const createArchive = runInNewContext(`${text.replace(/^import .*;\n/gm, "").replace("export function createArchive", "function createArchive")}\ncreateArchive`, {
    document: { querySelector }, MarkdownIt, createDocumentMarkdown,
  });
  const sections = [
    { title: "第一段", text: "前文" },
    { title: "第二段", text: "<proposed_plan>\n## 第二段正文\n</proposed_plan>" },
  ];
  const requirements = { id: "mock-flow/requirements", kind: "requirements", version: 1, upstream: [], sections: [] };
  const historical = { id: "mock-flow/technology", kind: "technology", version: 1,
    upstream: [{ id: requirements.id, version: requirements.version }], sections };
  const current = { ...historical, version: 2 };
  const flow = { id: "mock-flow", title: "夹具", status: "ready",
    outputs: [{ artifacts: [requirements, current] }], planHistory: [historical] };
  const mounted: Array<{ artifact: typeof historical; section: (typeof sections)[number]; sectionIndex: number; node: Element }> = [];
  const archive = createArchive((_tag: string, _className = "", label = "") => {
    const element = new Element();
    element.textContent = label;
    return element;
  }, () => {}, () => false, (item: (typeof mounted)[number]) => {
    assert.ok(reader.children.includes(item.node));
    mounted.push(item);
  });
  const location = { flowId: flow.id, artifactId: historical.id, version: 1, sectionIndex: 1, offset: 25 };
  archive.show(flow, { ...location, version: 99 });
  assert.equal(archive.visible, false);
  archive.show(flow, location);
  assert.equal(reader.scrollTop, 125);
  assert.equal(mounted[1]?.artifact, historical);
  assert.equal(mounted[1]?.section, sections[1]);
  assert.match(mounted[1]?.node.innerHTML ?? "", /<h2>第二段正文<\/h2>/);
  assert.doesNotMatch(mounted[1]?.node.innerHTML ?? "", /proposed_plan/);
  archive.show(flow, { ...location, offset: 70 });
  assert.equal(reader.scrollTop, 170);
  assert.equal(mounted.length, 2);
});

// 仅模拟视图实际使用的 DOM 接口，事件处理和历史请求均由真实输入组件完成。
class HistoryElement extends EventTarget {
  tagName: string;
  className: string;
  children: HistoryElement[] = [];
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  hidden = false;
  open = false;
  value = "";
  dateTime = "";
  private text = "";

  constructor(tag: string, className = "", text = "") {
    super();
    this.tagName = tag;
    this.className = className;
    this.text = text;
  }

  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.text = value; this.children = []; }
  get lastElementChild() { return this.children.at(-1); }
  get childElementCount() { return this.children.filter(child => child.tagName !== "#text").length; }
  #parent: HistoryElement | undefined;
  append(...children: HistoryElement[]) {
    for (const child of children) child.#parent = this;
    this.children.push(...children);
  }
  remove() {
    if (this.#parent) this.#parent.children = this.#parent.children.filter(child => child !== this);
    this.#parent = undefined;
  }
  replaceChildren(...children: HistoryElement[]) { this.text = ""; this.children = children; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  querySelector(selector: string) {
    return this.children.find(child => child.className.split(" ").includes(selector.slice(1)));
  }
  descendants(tag: string): HistoryElement[] {
    return this.children.flatMap(child => [
      ...(child.tagName === tag ? [child] : []), ...child.descendants(tag),
    ]);
  }
}

async function historyWorkbench(t: TestContext, loseFirstReceipt = false) {
  const { createWorkflowComposer } = await import(new URL("../../src/workbench/public/conversation/composer.mjs", import.meta.url).href);
  const node = (tag: string, className = "", text = "") => new HistoryElement(tag, className, text);
  const submissions = node("ol");
  const activity = node("details");
  activity.append(node("summary"), node("div"));
  const form = node("form");
  const prompt = node("textarea");
  const original = randomUUID();
  const sent = randomUUID();
  let selected: string = original;
  const histories = new Map<string, object[] | Promise<object[]>>();
  const requests: string[] = [];
  const posts: { prompt: string; requestId: string }[] = [];
  const historyPath = (id: string) => `/api/workflows/${encodeURIComponent(id)}/history`;

  function install(name: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  install("document", {
    activeElement: null,
    createTextNode: (text: string) => node("#text", "", text),
    querySelector(selector: string) {
      if (selector === "#workflow-submissions") return submissions;
      if (selector === "#conversation-activity") return activity;
      return assert.fail(`未预期的 DOM 查询 ${selector}`);
    },
  });
  install("fetch", async (path: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? "GET";
    requests.push(`${method} ${path}`);
    if (method === "POST" && path === "/api/workflows") {
      const input = JSON.parse(init.body ?? "null");
      posts.push(input);
      if (loseFirstReceipt && posts.length === 1) throw new TypeError("受控回执丢失");
      return Response.json({ flowId: sent, requestId: input.requestId }, { status: 202 });
    }
    const id = [...histories.keys()].find(key => historyPath(key) === path);
    if (method !== "GET" || !id) return new Response(null, { status: 404 });
    return Response.json({ flowId: id, events: await histories.get(id) }, {
      headers: { Date: new Date(20_000).toUTCString() },
    });
  });
  const actionButton = (label: string, className: string, action: () => void) => {
    const button = node("button", className, label);
    button.addEventListener("click", action);
    return button;
  };
  const composer = createWorkflowComposer(node, actionButton, form, prompt, {
    post: () => assert.fail("不应使用旧版提交入口"), refresh() {},
    rejectAuthentication: () => assert.fail("不应拒绝当前成员"), nextRequest: () => 1,
    currentMember: () => ({ id: "implementer", login: "implementer" }),
    canSubmit: () => true, visibleFlow: () => selected,
  });
  composer.updateHistory();
  async function send() {
    prompt.value = "受控历史需求";
    prompt.dispatchEvent(new Event("input"));
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await delay(0);
    const row = submissions.children[0];
    assert.ok(row);
    const [status, retry, panel] = row.children;
    assert.ok(status && retry && panel);
    return { status, retry, panel };
  }
  async function expand(panel: HistoryElement) {
    assert.equal(panel.hidden, false);
    panel.open = true;
    panel.dispatchEvent(new Event("toggle"));
    await delay(0);
  }
  function select(id: string) { selected = id; composer.updateHistory(); }
  return { original, sent, histories, requests, posts, historyPath, activity, submissions, prompt, send, expand, select,
    refresh: composer.updateHistory };
}

function historyRows(panel: HistoryElement) {
  const list = panel.descendants("ol")[0];
  assert.ok(list, "展开活动后应显示历史列表");
  return list.children;
}

test("AC-1 原对话和本页发送记录逐条解释已知阶段、启动未确认及四种兼容原因", async t => {
  const view = await historyWorkbench(t);
  // 真实重启与恢复保护由 admission.test.mts 的持久化工作台用例覆盖。
  const cases = [
    { phase: "调研", status: "interrupted", reconciliation: "start-unconfirmed", expected: /启动尚未确认/ },
    { phase: "需求澄清", status: "interrupted", reconciliation: "start-unconfirmed", reason: "restart", expected: /启动尚未确认/ },
    { phase: "技术选型", status: "failed", reconciliation: "start-unconfirmed", reason: "execution-failed", expected: /启动尚未确认/ },
    { phase: "开发文档", status: "interrupted", reason: "before-claim-failed", expected: /领取前.*条件恢复后.*原提交者.*原需求继续/ },
    { phase: "拆单", status: "failed", reason: "execution-failed", expected: /执行失败.*核对执行记录/ },
    { phase: "调研", status: "failed", reason: "missing-output", expected: /未取得.*结果.*核对结果生成/ },
    { phase: "需求澄清", status: "failed", reason: "invalid-json", expected: /格式.*核对输出格式/ },
    { phase: "技术选型", status: "failed", reason: "output-too-long", expected: /超过.*长度限制.*核对长度限制/ },
    { phase: "开发文档", status: "interrupted", reason: "restart", expected: /工作台重启.*查看活动记录/ },
  ];
  const events = cases.map(({ expected, ...details }, index) => ({
    kind: "flow.finished", at: 1_000 + index * 1_000, attemptId: randomUUID(), details,
  }));
  view.histories.set(view.original, events);
  view.histories.set(view.sent, events);
  const { panel } = await view.send();
  for (const [entry, target, id] of [["原对话", view.activity, view.original], ["本页发送记录", panel, view.sent]] as const) {
    await view.expand(target);
    assert.equal(target.dataset["flow"], id, entry);
    const rows = historyRows(target);
    assert.equal(rows.length, cases.length, entry);
    for (const [index, sample] of cases.entries()) {
      const row = rows[index];
      const event = events[index];
      assert.ok(row && event);
      assert.ok(row.textContent.includes(`${sample.phase}阶段`), `${entry} ${sample.phase}`);
      assert.match(row.textContent, sample.expected);
      assert.ok(row.textContent.includes(event.attemptId));
      assert.equal(row.descendants("time")[0]?.dateTime, new Date(event.at).toISOString());
      assert.ok(row.textContent.includes(new Date(event.at).toLocaleString("zh-CN")));
      if (sample.reconciliation) {
        assert.match(row.textContent, /维护者.*核对原尝试编号和时间.*确认前不要重复启动/);
        assert.doesNotMatch(row.textContent, /工作台重启|执行失败|原需求继续/);
      } else if (sample.reason === "restart") {
        assert.doesNotMatch(row.textContent, /执行失败|启动尚未确认/);
      }
    }
  }
  assert.deepEqual(view.requests, ["POST /api/workflows", `GET ${view.historyPath(view.original)}`, `GET ${view.historyPath(view.sent)}`]);
});

test("AC-2 两个历史入口保留活动顺序和等待时间，未知阶段、旧记录及特殊文本安全降级", async t => {
  const view = await historyWorkbench(t);
  const secret = "PRIVATE_HISTORY_<img src=x onerror=alert(1)>";
  const events = [
    { kind: "request.submitted", at: 1_000, details: { status: "queued", text: secret } },
    { kind: "phase.started", at: 3_000, subject: "调研", details: { reason: "execution-failed" } },
    { kind: "decision.opened", at: 4_000, details: { decisionId: "card-1" } },
    { kind: "decision.updated", at: 7_000, details: { decisionId: "card-1", status: "closed" } },
    { kind: "flow.finished", at: 8_000, details: { status: "ready", phase: "拆单", reason: "execution-failed" } },
    { kind: "flow.finished", at: 9_000, details: { status: "failed", phase: `调研${secret}`, reason: secret, output: secret, result: secret } },
    { kind: "flow.finished", at: 10_000, details: { status: "interrupted" } },
    { kind: "flow.finished", at: 11_000, details: { status: "failed", phase: "调研 ", reason: "constructor", rawOutput: secret } },
    { kind: "flow.finished", at: 12_000 },
    { kind: "dispatch.finished", at: 13_000, details: { status: "failed", phase: "拆单", reason: "execution-failed" } },
    { kind: "decision.opened", at: 14_000, details: { decisionId: "card-2" } },
  ];
  view.histories.set(view.original, events);
  view.histories.set(view.sent, events);
  const { panel, retry } = await view.send();
  for (const target of [view.activity, panel]) {
    await view.expand(target);
    const rows = historyRows(target);
    assert.equal(rows.length, events.length);
    assert.deepEqual(rows.map(row => row.descendants("time")[0]?.dateTime), events.map(event => new Date(event.at).toISOString()));
    assert.match(target.textContent, /首次入队至实际开始：2 秒/);
    assert.match(target.textContent, /决策卡 card-1 发出至确认：3 秒/);
    assert.match(target.textContent, /决策卡 card-2 发出至确认：进行中 · 6 秒/);
    assert.match(rows[4]?.textContent ?? "", /规划完成/);
    for (const index of [5, 6, 7]) {
      const text = rows[index]?.textContent ?? "";
      assert.match(text, /查看活动记录.*联系维护者核对/);
      assert.doesNotMatch(text, /调研阶段|拆单阶段|执行失败/);
    }
    for (const index of [1, 4, 8, 9]) {
      assert.doesNotMatch(rows[index]?.textContent ?? "", /核对执行记录|查看活动记录|拆单阶段|调研阶段/);
    }
    assert.doesNotMatch(target.textContent, /PRIVATE_HISTORY/);
    assert.doesNotMatch(JSON.stringify(target), /PRIVATE_HISTORY/);
    assert.equal(target.descendants("button").length, 0);
    assert.equal(target.descendants("img").length, 0);
  }
  assert.equal(retry.hidden, true);
  assert.equal(view.submissions.descendants("button").length, 1);
  assert.deepEqual(view.requests, ["POST /api/workflows", `GET ${view.historyPath(view.original)}`, `GET ${view.historyPath(view.sent)}`]);
});

test("AC-2 历史初读失败可恢复，连续刷新失败仍保留展开和原记录，相同数据返回时清除唯一提示", async t => {
  let now = 20_000;
  t.mock.method(Date, "now", () => now);
  const view = await historyWorkbench(t);
  const panel = view.activity;
  const events = [{ kind: "flow.finished", at: 1_000, details: {
    status: "failed", phase: "调研", reason: "execution-failed", output: "不可展示的内部数据",
  } }];
  async function refresh(available: boolean) {
    if (available) view.histories.set(view.original, events);
    else view.histories.delete(view.original);
    now += 1_001;
    view.refresh();
    await delay(0);
    assert.equal(panel.open, true);
    assert.equal(panel.textContent.match(/暂时无法读取工作台活动/g)?.length ?? 0, available ? 0 : 1);
    assert.doesNotMatch(panel.textContent, /不可展示的内部数据|正在读取工作台活动…/);
  }
  await view.expand(panel);
  assert.match(panel.textContent, /暂时无法读取工作台活动/);
  assert.equal(panel.descendants("ol").length, 0);
  await refresh(true);
  const rows = historyRows(panel);
  assert.match(panel.textContent, /调研阶段.*执行失败/);
  for (const available of [false, false, true]) {
    await refresh(available);
    assert.equal(historyRows(panel), rows);
    assert.match(panel.textContent, /调研阶段.*执行失败/);
  }
  assert.deepEqual(view.requests, Array(5).fill(`GET ${view.historyPath(view.original)}`));
});

test("AC-2 切换对话后迟到的历史不能覆盖当前活动，丢失回执仍以原请求标识重试", async t => {
  const view = await historyWorkbench(t, true);
  let release!: (events: object[]) => void;
  view.histories.set(view.original, new Promise<object[]>(resolve => { release = resolve; }));
  const next = randomUUID();
  view.histories.set(next, [{ kind: "flow.finished", at: 2_000, details: { status: "failed", phase: "技术选型", reason: "invalid-json" } }]);
  view.histories.set(view.sent, [{ kind: "flow.finished", at: 3_000, details: { status: "failed", phase: "拆单", reason: "missing-output" } }]);
  await view.expand(view.activity);
  view.select(next);
  assert.equal(view.activity.open, false);
  await view.expand(view.activity);
  assert.match(view.activity.textContent, /技术选型阶段.*核对输出格式/);
  const current = view.activity.textContent;
  release([{ kind: "flow.finished", at: 1_000, details: { status: "failed", phase: "调研", reason: "execution-failed" } }]);
  await delay(0);
  assert.equal(view.activity.textContent, current);
  assert.equal(view.activity.dataset["flow"], next);
  const { status, retry, panel } = await view.send();
  assert.equal(retry.hidden, false);
  assert.match(status.textContent, /可重试原请求/);
  assert.equal(view.prompt.value, "受控历史需求");
  retry.dispatchEvent(new Event("click"));
  await delay(0);
  assert.equal(view.posts.length, 2);
  assert.match(view.posts[0]?.requestId ?? "", /^[a-f0-9-]{36}$/);
  assert.deepEqual(view.posts[1], view.posts[0]);
  assert.equal(retry.hidden, true);
  assert.equal(view.prompt.value, "");
  assert.ok(status.textContent.includes(view.sent));
  await view.expand(panel);
  assert.match(panel.textContent, /拆单阶段.*核对结果生成/);
  assert.doesNotMatch(panel.textContent, /技术选型阶段|调研阶段/);
  assert.equal(view.activity.textContent, current);
  assert.equal(view.submissions.descendants("button").length, 1);
  assert.deepEqual(view.requests, [`GET ${view.historyPath(view.original)}`, `GET ${view.historyPath(next)}`,
    "POST /api/workflows", "POST /api/workflows", `GET ${view.historyPath(view.sent)}`]);
});
