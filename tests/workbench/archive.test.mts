import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { readFile, } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test, { type TestContext } from "node:test";

test("[AC-2] 公开检索回执约束文档来源、导出和后续规划，残缺标记不能吞掉回执", async t => {
  const { createCodexInbox } = await import("../../src/workbench/decisions/inbox.mts");
  const { createConversationFlows } = await import("../../src/planning/conversation/flow.mts");
  const { documentMarkdown } = await import(new URL("../../src/workbench/public/archive/markdown.mjs", import.meta.url).href);
  const url = "https://example.org/real";
  const date = "2026-01-01";
  const receipt = (status: string) => "公开检索 · " + date + "T00:00:00.000Z · 50 ms · 100 tokens · 完成\nE1 · "
    + status + " · " + url + (status === "原文片段匹配" ? " · SHA-256 " + "b".repeat(64) : "");
  for (const mode of ["摘要", "错址", "日期", "错号", "残缺", "匹配", "推断", "禁止联网", "无回执"]) {
    await t.test(mode, async () => {
      const prompts: string[] = [];
      const proof = receipt(mode === "摘要" ? "仅搜索结果" : "原文片段匹配");
      const id = mode === "错号" ? "E9" : "E1";
      const source = { kind: "web", url: mode === "错址" ? "https://example.org/other" : url,
        accessedAt: mode === "日期" ? "2025-12-31" : date };
      const data = { evidence: [{ id, visibility: "public", source }], conclusions: [
        { id: "C1", visibility: "public", text: "支持新接口", judgment: ["推断", "禁止联网", "无回执"].includes(mode) ? "inference" : "fact",
          sectionIndex: 0, evidenceIds: [id] }] };
      const marker = "\n<!-- souflow-evidence:v1\n" + JSON.stringify(data) + (mode === "残缺" ? "" : "\n-->");
      const inbox = createCodexInbox(process.cwd(), { limit: 1, answerMaxLength: 100, startAttempt(options) {
        prompts.push(options.prompt);
        assert.equal(options.disableWebSearch, true);
        if (mode === "禁止联网") assert.equal(options.research, undefined);
        if (mode !== "无回执") options.research?.receipt(proof);
        const fields = options.outputSchema?.required;
        assert.ok(Array.isArray(fields));
        const output = Object.fromEntries(fields.map(field => [field, "有效正文" +
          (field === "待核实事项" || field === "PRD" ? marker : "")]));
        return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false, output: () => JSON.stringify(output) };
      } });
      try {
        const manager = createConversationFlows(inbox.runPhase, 1);
        const offline = mode === "禁止联网";
        const flow = manager.begin("公开调研：接口设计\n请深度规划并实现" + (offline ? "，不要联网" : ""));
        assert.ok(flow);
        await manager.settled();
        assert.equal(flow.status, "ready");
        const artifacts = flow.outputs.flatMap(output => output.artifacts);
        const report = artifacts.find(item => item.kind === "research");
        assert.ok(report);
        const hasReceipt = !offline && mode !== "无回执";
        assert.equal(report.sections.some(section => section.text.includes(proof)), hasReceipt);
        const markdown = documentMarkdown(flow, report);
        assert.equal(markdown.includes(proof), hasReceipt);
        assert.ok(!markdown.includes("example.org/other"));
        assert.equal(prompts.slice(1).some(prompt => prompt.includes(url)), hasReceipt);
        assert.ok(prompts.every(prompt => !prompt.includes('"judgment":"fact"')));
        if (mode !== "残缺") {
          const expected = mode === "推断" ? "inference" : "unverified";
          assert.equal(report.conclusions?.[0]?.judgment, expected);
          assert.equal(artifacts.find(item => item.kind === "prd")?.conclusions?.[0]?.judgment, expected);
        }
      } finally { await inbox.close(); }
    });
  }
});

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
    close() { this.open = false; }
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
  archive.clearMemberState();
  assert.equal(archive.visible, false);
  assert.equal(reader.children.length, 0);
  assert.equal(querySelector("#archive-list").children.length, 0);
  assert.equal(querySelector("#archive-project").textContent, "");
  archive.show(flow, location);
  assert.equal(mounted.length, 4);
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

type HistorySession = { member?: { id: string; login: string }; workflowAdmission?: boolean };

async function historyWorkbench(t: TestContext, loseFirstReceipt = false,
  session: HistorySession = { member: { id: "implementer", login: "implementer" } }) {
  const { createWorkflowComposer } = await import(new URL("../../src/workbench/public/conversation/composer.mjs", import.meta.url).href);
  const node = (tag: string, className = "", text = "") => new HistoryElement(tag, className, text);
  const submissions = node("ol");
  const activity = node("details");
  activity.append(node("summary"), node("div"));
  const prompt = node("textarea");
  const discussion = Object.assign(node("input"), { checked: false });
  const form = Object.assign(node("form"), { reset() { prompt.value = ""; } });
  const legacyPosts: { path: string; input: { prompt: string } }[] = [];
  const receipts: Promise<Response>[] = [];
  function holdReceipt() {
    let release!: (response: Response) => void;
    receipts.push(new Promise<Response>(resolve => { release = resolve; }));
    return release;
  }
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
      if (selector === "#discussion-only") return discussion;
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
      const receipt = receipts.shift();
      if (receipt) return receipt;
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
    post(path: string, input: { prompt: string }) {
      legacyPosts.push({ path, input });
      return true;
    },
    refresh() {},
    rejectAuthentication: () => assert.fail("不应拒绝当前成员"), nextRequest: () => 1,
    currentMember: () => session.member,
    workflowAdmission: () => session.workflowAdmission === true,
    canSubmit: () => true, visibleFlow: () => selected,
  });
  composer.updateHistory();
  function edit(value: string) {
    prompt.value = value;
    prompt.dispatchEvent(new Event("input"));
  }
  function submit() {
    form.dispatchEvent(new Event("submit", { cancelable: true }));
  }
  async function send() {
    edit("受控历史需求");
    submit();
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
    refresh: composer.updateHistory, clear: composer.clear, session, legacyPosts, holdReceipt, edit, submit, discussion };
}

test("#658 展开活动后保留原回执模式", async t => {
  const view = await historyWorkbench(t);
  view.discussion.checked = true;
  view.histories.set(view.sent, [{ kind: "request.submitted", at: 1000, details: { mode: "discussion", status: "queued" } }]);
  const { status, panel } = await view.send();
  assert.equal(view.discussion.checked, false);
  await view.expand(panel);
  assert.match(status.textContent, /只讨论.*排队中/);
  assert.match(panel.textContent, /只讨论/);
});

test("[AC-1] [Issue #595] 个人丢失回执后重试原请求，保留发送中编辑的输入且不读取历史", async t => {
  const view = await historyWorkbench(t, true, { workflowAdmission: true });
  const { status, retry, panel } = await view.send();
  assert.deepEqual(view.legacyPosts, []);
  assert.equal(view.posts.length, 1);
  const original = view.posts[0];
  assert.ok(original);
  assert.equal(original.prompt, "受控历史需求");
  assert.match(original.requestId, /^[a-f0-9-]{36}$/);
  assert.match(status.textContent, /可重试原请求/);
  assert.equal(retry.hidden, false);
  const release = view.holdReceipt();
  retry.dispatchEvent(new Event("click"));
  view.edit("下一条尚未发送的需求");
  assert.deepEqual(view.posts, [original, original]);
  release(Response.json({ flowId: view.sent, requestId: original.requestId }, { status: 202 }));
  await delay(0);
  assert.equal(status.textContent, `已受理 · ${view.sent}`);
  assert.equal(retry.hidden, true);
  assert.equal(view.prompt.value, "下一条尚未发送的需求");
  view.refresh();
  assert.equal(panel.hidden, true);
  assert.equal(view.activity.hidden, true);
  for (const history of [panel, view.activity]) {
    history.open = true;
    history.dispatchEvent(new Event("toggle"));
  }
  await delay(0);
  assert.deepEqual(view.requests, ["POST /api/workflows", "POST /api/workflows"]);
});

test("[AC-2] [Issue #595] 个人请求发送中跨快照重复提交只受理一次", async t => {
  const view = await historyWorkbench(t, false, { workflowAdmission: true });
  const release = view.holdReceipt();
  const { status, retry } = await view.send();
  const original = view.posts[0];
  assert.ok(original);

  delete view.session.workflowAdmission;
  view.refresh();
  view.submit();
  await delay(0);
  assert.deepEqual(view.legacyPosts, []);
  assert.deepEqual(view.posts, [original]);
  assert.equal(view.prompt.value, original.prompt);
  assert.match(status.textContent, /正在发送/);

  view.session.workflowAdmission = true;
  view.refresh();
  view.submit();
  assert.deepEqual(view.posts, [original]);
  release(Response.json({ flowId: view.sent, requestId: original.requestId }, { status: 202 }));
  await delay(0);
  assert.equal(status.textContent, `已受理 · ${view.sent}`);
  assert.equal(retry.hidden, true);
  assert.equal(view.prompt.value, "");
  assert.equal(view.submissions.childElementCount, 1);
  assert.deepEqual(view.requests, ["POST /api/workflows"]);
});

test("[AC-1] [Issue #595] 个人丢失回执后等待受理能力恢复并复用原请求", async t => {
  const view = await historyWorkbench(t, true, { workflowAdmission: true });
  const { status, retry } = await view.send();
  const original = view.posts[0];
  assert.ok(original);
  assert.match(status.textContent, /可重试原请求/);

  delete view.session.workflowAdmission;
  view.refresh();
  retry.dispatchEvent(new Event("click"));
  view.submit();
  await delay(0);
  assert.deepEqual(view.legacyPosts, []);
  assert.deepEqual(view.posts, [original]);
  assert.match(status.textContent, /受理服务恢复后可重试原请求/);
  assert.equal(retry.hidden, false);
  assert.equal(view.prompt.value, original.prompt);

  view.session.workflowAdmission = true;
  view.refresh();
  const release = view.holdReceipt();
  retry.dispatchEvent(new Event("click"));
  view.submit();
  assert.deepEqual(view.posts, [original, original]);
  release(Response.json({ flowId: view.sent, requestId: original.requestId }, { status: 202 }));
  await delay(0);
  assert.equal(status.textContent, `已受理 · ${view.sent}`);
  assert.equal(retry.hidden, true);
  assert.equal(view.prompt.value, "");
  assert.equal(view.submissions.childElementCount, 1);
  assert.deepEqual(view.requests, ["POST /api/workflows", "POST /api/workflows"]);
});

test("[AC-2] [Issue #595] 无能力字段的个人继续走旧提交并在成功后清空输入", async t => {
  const view = await historyWorkbench(t, false, {});
  view.edit("旧版个人需求");
  view.submit();
  await delay(0);
  assert.deepEqual(view.legacyPosts, [{ path: "/api/workflows", input: { prompt: "旧版个人需求" } }]);
  assert.deepEqual(view.requests, []);
  assert.equal(view.submissions.childElementCount, 0);
  assert.equal(view.prompt.value, "");
});

test("[AC-2] [Issue #595] 无能力字段的成员仍可重试和查看历史，连续点击不会重复发送", async t => {
  const view = await historyWorkbench(t, true);
  view.histories.set(view.sent, [{ kind: "request.submitted", at: 1_000, details: { status: "queued" } }]);
  const { retry, panel, status } = await view.send();
  const original = view.posts[0];
  assert.ok(original);
  assert.equal(retry.hidden, false);
  const release = view.holdReceipt();
  retry.dispatchEvent(new Event("click"));
  retry.dispatchEvent(new Event("click"));
  view.submit();
  assert.deepEqual(view.posts, [original, original]);
  release(Response.json({ flowId: view.sent, requestId: original.requestId, member: view.session.member }, { status: 202 }));
  await delay(0);
  assert.equal(status.textContent, `已受理 · ${view.sent}`);
  assert.equal(retry.hidden, true);
  retry.dispatchEvent(new Event("click"));
  await view.expand(panel);
  assert.match(panel.textContent, /排队中/);
  assert.deepEqual(view.legacyPosts, []);
  assert.deepEqual(view.requests, ["POST /api/workflows", "POST /api/workflows", `GET ${view.historyPath(view.sent)}`]);
});

test("[AC-2] [Issue #595] 开启受理能力也不允许只读成员发送", async t => {
  const view = await historyWorkbench(t, false, { member: { id: "reviewer", login: "reviewer" }, workflowAdmission: true });
  view.edit("只读成员输入");
  view.submit();
  await delay(0);
  assert.deepEqual(view.requests, []);
  assert.deepEqual(view.legacyPosts, []);
  assert.equal(view.submissions.childElementCount, 0);
  assert.equal(view.prompt.value, "只读成员输入");
});

test("[AC-2] [Issue #595] 个人拒绝错误请求标识和其他成员的回执，仍可重试原文", async t => {
  const view = await historyWorkbench(t, false, { workflowAdmission: true });
  const first = view.holdReceipt();
  const { status, retry, panel } = await view.send();
  const original = view.posts[0];
  assert.ok(original);
  first(Response.json({ flowId: view.sent, requestId: randomUUID() }, { status: 202 }));
  await delay(0);
  assert.match(status.textContent, /可重试原请求/);
  const second = view.holdReceipt();
  retry.dispatchEvent(new Event("click"));
  second(Response.json({ flowId: view.sent, requestId: original.requestId,
    member: { id: "implementer", login: "implementer" } }, { status: 202 }));
  await delay(0);
  assert.match(status.textContent, /可重试原请求/);
  assert.equal(retry.hidden, false);
  assert.equal(panel.hidden, true);
  assert.equal(view.prompt.value, original.prompt);
  assert.deepEqual(view.posts, [original, original]);
});

test("[AC-2] [Issue #595] 个人重复提交只发送一次，切换身份后忽略旧回执和旧重试", async t => {
  const view = await historyWorkbench(t, false, { workflowAdmission: true });
  const release = view.holdReceipt();
  const { status, retry } = await view.send();
  view.submit();
  const original = view.posts[0];
  assert.ok(original);
  assert.equal(view.posts.length, 1);
  const sending = status.textContent;
  view.clear();
  view.session.member = { id: "implementer", login: "implementer" };
  view.refresh();
  view.edit("新成员尚未发送的需求");
  release(Response.json({ flowId: view.sent, requestId: original.requestId }, { status: 202 }));
  await delay(0);
  retry.dispatchEvent(new Event("click"));
  await delay(0);
  assert.equal(status.textContent, sending);
  assert.equal(view.submissions.childElementCount, 0);
  assert.equal(view.submissions.hidden, true);
  assert.equal(view.prompt.value, "新成员尚未发送的需求");
  assert.deepEqual(view.requests, ["POST /api/workflows"]);
  assert.deepEqual(view.legacyPosts, []);
});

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

function parsePlanningHeader(text: string) {
  assert.ok(text.startsWith("---\n"));
  const end = text.indexOf("\n---\n", 4);
  assert.ok(end > 4);
  return Object.fromEntries(text.slice(4, end).split("\n").map(line => {
    const colon = line.indexOf(":");
    assert.ok(colon > 0);
    return [line.slice(0, colon), JSON.parse(line.slice(colon + 1).trim())];
  }));
}

test("规划文档的版本化 Markdown", async t => {
  const { documentMarkdown, documentIntroduction, createDocumentMarkdown } = await import(new URL("../../src/workbench/public/archive/markdown.mjs", import.meta.url).href);
  const { default: MarkdownIt } = await import("markdown-it/browser");
  const render = createDocumentMarkdown(MarkdownIt);
  const kinds = ["research", "requirements", "technology", "prd", "development-plan"];
  await t.test("[AC-3] [Issue #501] 导出和阅读摘要隐藏受限编号，实测自述保留待核实", () => {
    const artifact = { kind: "prd", id: "flow/prd", version: 1, upstream: [],
      sections: [{ title: "PRD", text: '正文\n<!-- souflow-evidence:v1 {"evidence":[{"id":"PrivateId","visibility":"restricted","text":"-->PRIVATE_TAIL"}]} -->' }],
      evidence: [{ id: "PrivateId", visibility: "restricted", source: { kind: "web", url: "https://private.invalid/", accessedAt: "2026-12-15" } },
        { id: "Run", visibility: "public", source: { kind: "experiment", revision: "a".repeat(40), record: "run.log", command: "npm test", result: "模型自述" } }],
      conclusions: [{ id: "C1", visibility: "public", sectionIndex: 0, text: "公开结论", judgment: "fact", evidenceIds: ["PrivateId", "Run"] }],
      evidenceDiagnostics: [{ id: "PrivateId", code: "missing", sectionIndex: 0 }], evidenceStatus: "verified" };
    const text = documentMarkdown({}, artifact);
    assert.doesNotMatch(text + documentIntroduction(artifact), /PrivateId|PRIVATE_TAIL|private\.invalid/);
    const header = parsePlanningHeader(text);
    assert.equal(header.evidenceStatus, "unverified");
    assert.equal(header.conclusions[0].judgment, "unverified");
    assert.deepEqual(header.conclusions[0].evidenceIds, ["Run"]);
  });
  for (const kind of kinds) await t.test(`[AC-1] [Issue #501] ${kind} 的文件头逐字段对应所选历史版本，正文及特殊字符可读`, () => {
    const evidence = kind === "research" ? [] : [{ id: "E1", visibility: "public", source: {
      kind: "web", url: "https://example.com/a?q=%22quoted%22&x=1", accessedAt: "2026-12-15",
    } }];
    const conclusions = kind === "technology" ? [
      { id: "C2", visibility: "public", sectionIndex: 0, text: "比较：方案 B", judgment: "inference", evidenceIds: ["E1"] },
      { id: "C1", visibility: "public", sectionIndex: 0, text: "采用方案 A", judgment: "recommendation", evidenceIds: ["E1"], conditions: "已有入口可复用", limitations: "不适合离线模式" },
    ] : [];
    const artifact = { kind, id: `flow/${kind}:含"引号`, version: 2,
      upstream: [{ id: "flow/request", version: 1 }], repositorySource: { repo: "owner/repo", revision: "a".repeat(40) },
      sections: [{ title: kind, text: kind === "research" ? "问：继续吗？\n答：继续。" : "AC-1：冒号:、#、引号\"、反斜线\\、换行\n😀" }],
      evidence, conclusions, acceptanceIds: kind === "research" ? [] : ["AC-1"], evidenceDiagnostics: [],
      evidenceStatus: evidence.length ? "verified" : "missing" };
    const flow = { id: "flow", outputs: [{ artifacts: [{ ...artifact, version: 3 }] }], planHistory: [artifact] };
    const text = documentMarkdown(flow, artifact);
    assert.equal(typeof text, "string");
    assert.deepEqual(parsePlanningHeader(text), {
      type: kind, id: artifact.id, version: 2, upstream: artifact.upstream, repository: artifact.repositorySource,
      evidenceStatus: artifact.evidenceStatus, evidence, conclusions, acceptanceIds: artifact.acceptanceIds, diagnostics: [],
    });
    const section = artifact.sections[0];
    assert.ok(section);
    assert.ok(text.includes(section.text));
    assert.doesNotMatch(text, /v3|undefined|souflow-evidence/);
    if (kind === "research") {
      assert.match(text, /缺少来源/);
      assert.doesNotMatch(text, /## 来源记录|## 比较|## 局限/);
    }
    if (kind === "technology") {
      const introduction = documentIntroduction(artifact);
      assert.ok(introduction.indexOf("采用方案 A") < introduction.indexOf("比较：方案 B"));
      assert.match(introduction, /适用条件：已有入口可复用/);
      assert.match(introduction, /局限：不适合离线模式/);
    }
    assert.doesNotMatch(render(text + "\n<script>unsafe</script> ![x](https://example.com/image)"), /<(?:script|img)\b/i);
  });
});

test("归档来源的实际定位和返回", async t => {
  const sourceText = await readFile(new URL("../../src/workbench/public/archive/references.mjs", import.meta.url), "utf8");
  class ReferenceElement extends EventTarget {
    children: ReferenceElement[] = [];
    dataset: Record<string, string> = {};
    hidden = false;
    open = false;
    value = "";
    clientTop = 0;
    siblings: ReferenceElement[] = [];
    label: string;
    constructor(text = "") { super(); this.label = text; }
    get textContent(): string { return this.label + this.children.map(child => child.textContent).join(""); }
    set textContent(value: string) { this.label = value; this.children = []; }
    append(...children: ReferenceElement[]) { this.children.push(...children); }
    replaceChildren(...children: ReferenceElement[]) { this.children = children; }
    after(...elements: ReferenceElement[]) { this.siblings.push(...elements); }
    select() {}
    setAttribute() {}
    querySelector() { return new ReferenceElement(); }
    querySelectorAll() { return []; }
    getBoundingClientRect() { return { top: 0 }; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event("close")); }
  }
  for (const kind of ["research", "technology", "prd"]) await t.test(`[AC-4] [Issue #501] ${kind} 样例解析文件头、跳转确切证据并返回原段落，受限目标不可导航`, async () => {
    const { documentMarkdown } = await import(new URL("../../src/workbench/public/archive/markdown.mjs", import.meta.url).href);
    const evidence = { id: "E1", visibility: "public", source: { kind: "web", url: "https://example.com/original", accessedAt: "2026-12-15" } };
    const artifact = { id: `flow/${kind}`, kind, version: 2, upstream: [], sections: [{ title: kind, text: "AC-1：样例正文" }, { title: "后续段落", text: "后续结论" }],
      evidence: [evidence, { ...evidence, id: "restricted", visibility: "restricted",
        source: { ...evidence.source, url: "https://private.invalid/PRIVATE_REFERENCE" } }],
      conclusions: [{ id: "C1", visibility: "public", sectionIndex: 1, text: "后续结论", judgment: "fact", evidenceIds: ["E1"] }], evidenceStatus: "verified", evidenceDiagnostics: [], acceptanceIds: ["AC-1"] };
    const flow = { id: "flow", outputs: [{ artifacts: [{ ...artifact, version: 3, evidence: [] }] }], planHistory: [artifact] };
    const exported = documentMarkdown(flow, artifact);
    const header = parsePlanningHeader(exported);
    assert.equal(header.version, 2);
    assert.deepEqual(header.evidence, [evidence]);
    assert.doesNotMatch(exported, /PRIVATE_REFERENCE|private\.invalid/);
    const place = [flow.id, artifact.id, 2, 1, 37];
    const location = { hash: "#reference=" + encodeURIComponent(JSON.stringify([place, ["evidence", "E1", 2]])), pathname: "/", search: "" };
    const body = new ReferenceElement();
    const archiveDialog = new ReferenceElement();
    const reader = new ReferenceElement();
    const shown: unknown[] = [];
    const archive = { visible: true, show(selected: unknown, target: unknown) { shown.push({ selected, target }); } };
    const createArchiveReferences = runInNewContext(sourceText.replace("export function createArchiveReferences", "function createArchiveReferences") + "\ncreateArchiveReferences", {
      document: { body, querySelector: (selector: string) => selector === "#archive-dialog" ? archiveDialog : reader },
      location, history: { state: null, replaceState() { location.hash = ""; } },
    });
    const references = createArchiveReferences((_tag: string, _className = "", text = "") => new ReferenceElement(text),
      (text: string, _className: string, action: () => void) => {
        const button = new ReferenceElement(text); button.addEventListener("click", action); return button;
      }, archive, () => ({ memberReadState: "ready", flows: [flow], requests: [], selectedFlow: flow.id }));
    const second = new ReferenceElement();
    references.register({ artifact, sectionIndex: 1, node: second });
    const evidenceLink = second.siblings[0]?.children[1]?.children[0]?.children[0] as (ReferenceElement & { href: string }) | undefined;
    assert.ok(evidenceLink);
    const registered = JSON.parse(decodeURIComponent(evidenceLink.href.split("#reference=")[1] ?? ""));
    assert.deepEqual(registered[0], [flow.id, artifact.id, 2, 1, 0]);
    assert.deepEqual(registered[1], ["evidence", "E1", 2]);
    const reference = references.current();
    assert.equal(reference.target.evidence.source.url, evidence.source.url);
    references.render(reference);
    const dialog = body.children[0];
    assert.ok(dialog?.open);
    assert.ok(dialog.textContent.includes(`${artifact.id} v2`));
    const fields = dialog.children[1]?.children ?? [];
    assert.ok(fields.some(field => field.children.some(child => child.value === evidence.source.url)));
    dialog.children.at(-1)?.dispatchEvent(new Event("click"));
    assert.equal(location.hash, "");
    assert.deepEqual(JSON.parse(JSON.stringify(shown.at(-1))), { selected: flow,
      target: { flowId: "flow", artifactId: artifact.id, version: 2, sectionIndex: 1, offset: 37 } });
    location.hash = "#reference=" + encodeURIComponent(JSON.stringify([place, ["evidence", "restricted", 2]]));
    const denied = references.current();
    assert.equal(denied.target, undefined);
    references.render(denied);
    assert.match(dialog.textContent, /此引用当前不可查看/);
    assert.equal(dialog.children[1]?.children.some(child => child.children.some(field => field.value === evidence.source.url)), false);
  });
});
