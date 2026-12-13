import { readWorkbenchPageScript } from "../fixtures/workbench/page.mts";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";

async function loadWorkbenchPage(hash = "", { decisions = false } = {}) {
  let focused: PageElement | undefined;
  class PageElement extends EventTarget {
    tag = "";
    type = "";
    value = "";
    textContent = "";
    className = "";
    hidden = false;
    disabled = false;
    checked = false;
    open = false;
    inert = false;
    tabIndex = 0;
    dataset: Record<string, string> = {};
    children: PageElement[] = [];
    parent: PageElement | undefined;
    get childElementCount() { return this.children.length; }
    get activeElement() { return focused; }
    append(...children: (PageElement | string)[]) {
      for (const child of children) {
        if (typeof child === "string") continue;
        child.parent = this;
        this.children.push(child);
      }
    }
    replaceChildren(...children: (PageElement | string)[]) {
      for (const child of this.children) child.parent = undefined;
      this.children = [];
      this.append(...children);
    }
    contains(target?: PageElement): boolean {
      return target === this || this.children.some(child => child.contains(target));
    }
    querySelectorAll(selector: string): PageElement[] {
      return this.children.flatMap(child => {
        const matches = child.tag === selector
          || (selector.startsWith(".") && child.className.split(" ").includes(selector.slice(1)))
          || (selector === '[tabindex="-1"]' && child.tabIndex === -1);
        return [...(matches ? [child] : []), ...child.querySelectorAll(selector)];
      });
    }
    querySelector(selector = "button"): PageElement {
      const found = this.querySelectorAll(selector)[0];
      if (found) return found;
      const child = element(selector);
      this.append(child);
      return child;
    }
    focus() { focused = this; }
    showModal() { this.open = true; }
    close() {
      this.open = false;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
    click() {
      if (this.disabled) return;
      if (!this.dispatchEvent(new Event("click", { cancelable: true }))) return;
      if (this.type === "radio") {
        this.checked = true;
        this.dispatchEvent(new Event("change"));
      }
      if (this.type !== "submit") return;
      let form = this.parent;
      while (form && form.tag !== "form") form = form.parent;
      form?.dispatchEvent(new Event("submit", { cancelable: true }));
    }
    setAttribute() {}
    removeAttribute() {}
  }
  function element(tag = ""): PageElement {
    return Object.assign(new PageElement(), { tag });
  }
  const elements = new Map<string, ReturnType<typeof element>>();
  function get(selector: string) {
    const entry = elements.get(selector) ?? element();
    elements.set(selector, entry);
    return entry;
  }
  const prompt = get("#new-prompt");
  const form = Object.assign(get("#start-session"), { reset() { prompt.value = ""; } });
  const dialog = get("#decision-dialog");
  const detail = get("#detail");
  const feedback = get("#decision-feedback");
  const error = get("#decision-error");
  get("#decision-queue").append(get("#requests"));
  dialog.append(get("#decision-queue"), detail, feedback, error);
  Object.assign(get("#detail-template"), { content: { cloneNode() {
    const fragment = element();
    const title = Object.assign(element(".ticket-title"), { tabIndex: -1 });
    const answerForm = element("form");
    answerForm.append(element(".questions"), element(".actions"));
    fragment.append(element(".ticket-key"), title, element(".source-message"), answerForm,
      element(".history summary"), element(".timeline"));
    return fragment;
  } } });
  const pending: { path: string; send: (status: number, data?: unknown) => void }[] = [];
  const calls: { path: string; answers: unknown }[] = [];
  const sent: { path: string; method: string; body: string | undefined }[] = [];
  let tick: (() => void) | undefined;
  const panel = () => ({ update() {}, setAvailable() {}, navigate() {} });
  const source = await readWorkbenchPageScript();
  // 在会话的 busy 判断之前记录调用，避免只检查 fetch 而漏掉重复提交。
  const probe = decisions ? `
    const originalSession = createWorkbenchSession;
    createWorkbenchSession = options => {
      const session = originalSession(options);
      return { ...session, post: (...args) => {
        recordPost(...args);
        return session.post(...args);
      } };
    };
  ` : "";
  const app = runInNewContext(`${probe}\n${source}\n;({ clearMemberState, render, setError, state })`, {
    document: Object.assign(element(), { querySelector: get, createElement: element,
      querySelectorAll: (selector: string) => selector === ".error" ? [get("#error"), error] : [],
    }),
    recordPost(path: string, answers: unknown) { calls.push({ path, answers: structuredClone(answers) }); },
    window: new EventTarget(), location: { hash }, matchMedia: () => new EventTarget(), AbortSignal,
    // 决策选项依赖随机 ID，旧会话测试仍需覆盖没有 randomUUID 时的提交流程。
    ...(decisions ? { crypto } : {}),
    createArchive: panel, createAuditView: panel, createDispatchPanel: panel,
    createArchiveReferences: () => ({ current() {}, render() {}, clearMemberState() {}, leavePersonalView() {} }),
    createMonitorView: panel, createGithubPanel: panel, renderDeliveryReviews() {}, renderQualityDetails() {},
    setTimeout(callback: () => void) { tick = callback; },
    clearTimeout() { tick = undefined; },
    fetch: (path: string, options: { method?: string; body?: string } = {}) => new Promise((resolve, reject) => {
      if (options.method) sent.push({ path, method: options.method, body: options.body });
      pending.push({ path, send(status, data) {
        if (status === 0) reject(new TypeError("模拟网络异常"));
        else resolve({ status, ok: status === 200, json: async () => data });
      } });
    }),
  });
  function take(path = "/api/decisions") {
    const request = pending.shift();
    assert.equal(request?.path, path);
    assert.ok(request);
    return async (status: number, data?: unknown) => {
      request.send(status, data);
      await new Promise<void>(resolve => setImmediate(resolve));
    };
  }
  function decision() {
    const answerForm = detail.querySelectorAll("form")[0];
    assert.ok(answerForm);
    const button = answerForm.querySelectorAll("button").find(item => item.type === "submit");
    const input = answerForm.querySelectorAll(".custom-answer").find(item => !item.hidden);
    const radio = answerForm.querySelectorAll("input").find(item => item.type === "radio");
    assert.ok(button);
    assert.ok(input);
    assert.ok(radio);
    return { button, input, radio,
      fill(value: string) {
        input.value = value;
        input.dispatchEvent(new Event("input"));
      },
      enter() { answerForm.dispatchEvent(new Event("submit", { cancelable: true })); },
      choose() { radio.click(); },
    };
  }
  return { get, prompt, form, take, decision, dialog, detail, feedback, error, calls, sent,
    open() { get("#open-decisions").click(); },
    select(id: string) {
      const button = get("#requests").querySelectorAll("button").find(item => item.dataset.subject === id);
      assert.ok(button);
      button.click();
    },
    resetMember(login: string) {
      app.clearMemberState();
      app.state.member = memberSnapshot(login).member;
      app.render();
    },
    setActionError(message: string) { app.setError(message, true); },
    focused: () => focused,
    poll() { assert.ok(tick); tick(); return take(); }, submit() {
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    return take("/api/workflows");
  } };
}

function memberSnapshot(login?: string, flowId?: string) {
  return { mode: "codex", requests: [], inputLimits: { promptMaxLength: 4000, answerMaxLength: 500 },
    member: login ? { id: "implementer", login, label: login } : undefined, flowId,
    flows: flowId ? [{ id: flowId, title: flowId, prompt: flowId, status: "ready", outputs: [] }] : [],
  };
}

function decisionCard(id: string, kind = "clarification") {
  return { id, kind, status: "pending", session: `会话-${id}`, title: `决策-${id}`, prompt: "请确认决定", timeline: [],
    questions: [
      { id: "choice", prompt: "选择方案", options: [{ label: "同意", description: "按计划执行" }], allowCustom: false },
      { id: "note", prompt: "补充说明", options: [], allowCustom: true },
    ],
  };
}

function decisionSnapshot(cards: ReturnType<typeof decisionCard>[], login = "alice", reviewer = false) {
  return { ...memberSnapshot(login), requests: cards,
    member: { id: reviewer ? "reviewer" : "implementer", login, label: login },
  };
}

for (const [kind, label] of [
  ["github-authorization", "确认交付决定"], ["clarification", "发送回答"], ["code-review", "提交验收"],
] as const) {
  test(`AC-1 ${label}立即显示进度，重复点击及键盘提交只调用一次 post`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const card = decisionCard("a", kind);
    const reviewer = kind === "code-review";
    await page.take()(200, decisionSnapshot([card], "alice", reviewer));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("保留填写内容");
    page.feedback.textContent = "旧的成功提示";
    assert.equal(current.button.textContent, label);
    current.button.click();
    assert.equal(current.button.textContent, "正在提交…");
    assert.equal(current.button.disabled, true);
    assert.equal(page.feedback.textContent, "");
    current.button.click();
    current.enter();
    const path = "/api/decisions/a/answer";
    const answers = { choice: "同意", note: "保留填写内容" };
    assert.deepEqual(page.calls, [{ path, answers }]);
    assert.deepEqual(page.sent, [{ path, method: "POST", body: JSON.stringify(answers) }]);
    assert.equal(page.feedback.textContent, "");
    assert.equal(current.button.disabled, true);
    assert.equal(current.button.textContent, "正在提交…");
    await page.take(path)(200, decisionSnapshot([], "alice", reviewer));
    assert.equal(page.feedback.textContent, reviewer ? "验收已记录。" : "回答已提交。");
  });
}

for (const advance of [true, false]) {
  test(`AC-2 成功快照${advance ? "自动前进至下一张卡" : "进入空列表"}后保留完成提示`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const first = decisionCard("a", "code-review");
    const remaining = advance ? [decisionCard("b", "code-review")] : [];
    await page.take()(200, decisionSnapshot([first, ...remaining], "alice", true));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("通过验收");
    current.enter();
    await page.take("/api/decisions/a/answer")(200, decisionSnapshot(remaining, "alice", true));
    assert.equal(page.feedback.textContent, "验收已记录。");
    assert.equal(page.detail.inert, false);
    assert.equal(page.get("#count").textContent, String(remaining.length));
    if (advance) {
      assert.equal(page.detail.querySelectorAll(".ticket-title")[0]?.textContent, "决策-b");
      assert.equal(page.decision().button.disabled, false);
      assert.equal(page.decision().button.textContent, "提交验收");
      assert.equal(page.decision().input.value, "");
    } else {
      assert.equal(page.detail.querySelectorAll("form").length, 0);
      assert.equal(page.detail.querySelectorAll("p")[0]?.textContent, "目前没有待决策事项。");
    }
    const focusTarget = page.detail.querySelectorAll('[tabindex="-1"]')[0];
    assert.ok(focusTarget);
    assert.equal(page.focused(), focusTarget);
  });
}

for (const status of [422, 0]) {
  test(`AC-2 ${status === 422 ? "服务端拒绝" : "网络异常"}后恢复按钮、保留草稿并允许重试`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const card = decisionCard("a", "github-authorization");
    await page.take()(200, decisionSnapshot([card]));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("原始决定");
    current.button.click();
    const path = "/api/decisions/a/answer";
    await page.take(path)(status, { ...decisionSnapshot([card]), error: "请核对交付决定" });
    const retry = page.decision();
    assert.equal(retry.button.disabled, false);
    assert.equal(retry.button.textContent, "确认交付决定");
    assert.equal(retry.radio.checked, true);
    assert.equal(retry.input.value, "原始决定");
    assert.equal(page.feedback.textContent, "");
    assert.equal(page.error.hidden, false);
    assert.equal(page.error.textContent, status === 422 ? "请核对交付决定" : "发送失败，请刷新页面核对答复状态。");
    assert.equal(page.detail.inert, false);
    retry.enter();
    assert.equal(retry.button.textContent, "正在提交…");
    assert.equal(retry.button.disabled, true);
    assert.equal(page.calls.length, 2);
    assert.equal(page.sent.length, 2);
    assert.deepEqual(page.sent[1], page.sent[0]);
    assert.equal(page.sent[1]?.body, JSON.stringify({ choice: "同意", note: "原始决定" }));
    await page.take(path)(200, decisionSnapshot([]));
    assert.equal(page.feedback.textContent, "回答已提交。");
    assert.equal(page.error.hidden, true);
    assert.equal(page.error.textContent, "");
  });
}

for (const departure of ["切卡", "关闭重开同卡", "成员重置"]) {
  for (const status of [200, 422, 0]) {
    const outcome = status === 200 ? "成功" : status === 422 ? "422" : "网络异常";
    test(`AC-2 ${departure}后迟到的${outcome}不干扰当前决策`, async () => {
      const page = await loadWorkbenchPage("", { decisions: true });
      const cards = [decisionCard("a"), decisionCard("b")];
      await page.take()(200, decisionSnapshot(cards));
      page.open();
      const old = page.decision();
      old.choose();
      old.fill("旧操作草稿");
      old.button.click();
      const complete = page.take("/api/decisions/a/answer");
      assert.equal(old.button.disabled, true);
      if (departure === "切卡") page.select("b");
      else if (departure === "关闭重开同卡") {
        page.get("#close-decision").click();
        assert.equal(page.dialog.open, false);
        page.open();
      } else page.resetMember("bob");
      const current = page.decision();
      assert.equal(current.button.disabled, false);
      assert.equal(current.button.textContent, "发送回答");
      if (departure === "关闭重开同卡") {
        assert.equal(current.button, old.button);
        assert.equal(current.input.value, "旧操作草稿");
      } else assert.equal(current.input.value, "");
      current.choose();
      current.fill("当前草稿");
      page.setActionError("当前错误");
      page.feedback.textContent = "当前反馈";
      page.get("#open-decisions").focus();
      const capture = () => {
        const active = page.decision();
        return { error: page.error.textContent, hidden: page.error.hidden, feedback: page.feedback.textContent,
          label: active.button.textContent, disabled: active.button.disabled, draft: active.input.value,
          checked: active.radio.checked };
      };
      const before = capture();
      assert.deepEqual(before, { error: "当前错误", hidden: false, feedback: "当前反馈",
        label: "发送回答", disabled: false, draft: "当前草稿", checked: true });
      const focus = page.focused();
      // 有效快照仍应更新队列，旧操作的提示和焦点不能随之写回。
      const login = departure === "成员重置" ? "bob" : "alice";
      await complete(status, { ...decisionSnapshot([...cards, decisionCard("c")], login), error: "旧请求错误" });
      assert.deepEqual(capture(), before);
      assert.equal(page.decision().button, current.button);
      assert.equal(page.focused(), focus);
      assert.equal(page.detail.inert, false);
      assert.equal(page.get("#count").textContent, status === 0 ? "2" : "3");
    });
  }
}

test("AC-2 提交响应自身切换成员后不再写入原成员错误", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  const card = decisionCard("a");
  await page.take()(200, decisionSnapshot([card]));
  page.open();
  const current = page.decision();
  current.choose();
  current.fill("甲的回答");
  current.enter();
  await page.take("/api/decisions/a/answer")(422, { ...decisionSnapshot([card], "bob"), error: "甲的错误" });
  assert.equal(page.get("#member-label").textContent, "bob");
  assert.equal(page.error.textContent, "");
  assert.equal(page.feedback.textContent, "");
  assert.equal(page.decision().input.value, "");
  assert.equal(page.decision().button.disabled, false);
});

for (const status of [200, 422]) {
  test(`AC-2 提交失败后重试返回 ${status} 并切换成员，原错误及草稿不残留`, async () => {
    const page = await loadWorkbenchPage("", { decisions: true });
    const card = decisionCard("a");
    await page.take()(200, decisionSnapshot([card]));
    page.open();
    const current = page.decision();
    current.choose();
    current.fill("甲的回答");
    current.enter();
    await page.take("/api/decisions/a/answer")(422, { ...decisionSnapshot([card]), error: "甲首次提交失败" });
    assert.equal(page.error.textContent, "甲首次提交失败");
    current.enter();
    const next = decisionSnapshot([card], "bob");
    await page.take("/api/decisions/a/answer")(status, status === 200 ? next : { ...next, error: "甲重试失败" });
    assert.equal(page.get("#member-label").textContent, "bob");
    assert.equal(page.error.textContent, "");
    assert.equal(page.get("#error").hidden, true);
    assert.equal(page.feedback.textContent, "");
    assert.equal(page.decision().input.value, "");
    await page.poll()(200, next);
    assert.equal(page.error.textContent, "");
    assert.equal(page.decision().button.disabled, false);
  });
}

test("AC-2 决策提交收到 401 时仍清理身份和草稿", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  const card = decisionCard("a");
  await page.take()(200, decisionSnapshot([card]));
  page.open();
  const current = page.decision();
  current.choose();
  current.fill("失效成员的回答");
  current.enter();
  await page.take("/api/decisions/a/answer")(401);
  assert.equal(page.get("#member-label").hidden, true);
  assert.equal(page.form.hidden, true);
  assert.equal(page.feedback.textContent, "");
  assert.equal(page.detail.querySelectorAll("form").length, 0);
  await page.poll()(200, decisionSnapshot([card], "bob"));
  assert.equal(page.decision().input.value, "");
  assert.equal(page.decision().button.disabled, false);
});

test("AC-2 非决策提交仍按默认行为写入和清除错误", async () => {
  const page = await loadWorkbenchPage();
  await page.take()(200, memberSnapshot("alice"));
  page.prompt.value = "待提交需求";
  await page.submit()(422, { ...memberSnapshot("alice"), error: "需求提交失败" });
  assert.equal(page.get("#error").textContent, "需求提交失败");
  assert.equal(page.get("#error").hidden, false);
  page.prompt.value = "修订需求";
  await page.submit()(200, memberSnapshot("alice", "新对话"));
  assert.equal(page.get("#error").textContent, "");
  assert.equal(page.get("#error").hidden, true);
});

test("AC-3 直接打开个人主页时首次读取失败，重试恢复当前成员", async () => {
  const page = await loadWorkbenchPage("#personal");
  const status = page.get("#personal-status");
  const identity = page.get("#personal-identity");
  const olderSnapshot = page.take();
  assert.equal(page.get("#personal-home").hidden, false);
  assert.match(status.textContent, /正在读取/);
  await page.poll()(503);
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /无法读取.*重试/);
  await olderSnapshot(200, memberSnapshot("alice"));
  assert.equal(identity.hidden, true);
  assert.equal(identity.textContent, "");
  assert.equal(page.get("#member-label").hidden, true);
  await page.poll()(200, memberSnapshot("bob"));
  assert.equal(status.hidden, true);
  assert.equal(identity.hidden, false);
  assert.equal(identity.textContent, "bob");
  assert.equal(page.get("#personal-devices").hidden, false);
});

test("AC-3 同一成员保留草稿，切换成员或登出清空草稿", async () => {
  const page = await loadWorkbenchPage();
  const label = page.get("#member-label");
  await page.take()(200, memberSnapshot("alice", "甲的对话"));
  page.prompt.value = "甲的未提交需求";
  await page.poll()(200, memberSnapshot("alice", "甲的对话"));
  assert.equal(page.prompt.value, "甲的未提交需求");

  const oldUnauthorized = page.poll();
  await page.poll()(200, memberSnapshot("bob"));
  assert.equal(label.textContent, "bob");
  assert.equal(page.prompt.value, "");
  assert.equal(page.get("#conversation").hidden, true);
  page.prompt.value = "乙的未提交需求";
  await oldUnauthorized(401);
  assert.equal(label.textContent, "bob");
  assert.equal(page.prompt.value, "乙的未提交需求");

  await page.poll()(200, memberSnapshot());
  assert.equal(label.hidden, true);
  assert.equal(page.prompt.value, "");
  await page.poll()(200, memberSnapshot("alice"));
  assert.equal(label.textContent, "alice");
  assert.equal(page.prompt.value, "");
});

test("AC-3 先返回的轮询切换成员，后返回的当前 401 清空身份", async () => {
  const page = await loadWorkbenchPage();
  const label = page.get("#member-label");
  await page.take()(200, memberSnapshot("alice"));

  const switched = page.poll();
  const unauthorized = page.poll();
  await switched(200, memberSnapshot("bob"));
  assert.equal(label.textContent, "bob");
  assert.equal(page.form.hidden, false);

  await unauthorized(401);
  assert.equal(label.textContent, "");
  assert.equal(label.hidden, true);
  assert.equal(page.form.hidden, true);
});

test("AC-3 早一条 401 先清理身份，晚一条成功响应恢复切换后的成员", async () => {
  const page = await loadWorkbenchPage("#personal");
  const identity = page.get("#personal-identity");
  await page.take()(200, memberSnapshot("alice", "甲的对话"));
  page.prompt.value = "甲的未提交需求";
  const unauthorized = page.poll();
  const switched = page.poll();
  await unauthorized(401);
  assert.equal(identity.hidden, true);
  assert.equal(page.prompt.value, "");
  await switched(200, memberSnapshot("bob"));
  assert.equal(identity.hidden, false);
  assert.equal(identity.textContent, "bob");
  assert.equal(page.prompt.value, "");
});

test("AC-3 401 后在途旧成员成功响应不恢复身份，重新读取确认后才恢复", async () => {
  const page = await loadWorkbenchPage("#personal");
  const identity = page.get("#personal-identity");
  await page.take()(200, memberSnapshot("alice"));
  const unauthorized = page.poll();
  const stale = page.poll();
  await unauthorized(401);
  await stale(200, memberSnapshot("alice", "已失效的对话"));
  assert.equal(identity.hidden, true);
  assert.equal(page.get("#conversation").hidden, true);
  await page.poll()(200, memberSnapshot("alice"));
  assert.equal(identity.hidden, false);
  assert.equal(identity.textContent, "alice");
});

test("AC-3 迟到的轮询保留当前提交和新对话，当前 401 清理成员状态", async () => {
  const page = await loadWorkbenchPage();
  const label = page.get("#member-label");
  await page.take()(200, memberSnapshot("alice"));
  let finishOldSnapshot!: (data: unknown) => void;
  await page.poll()(200, new Promise(resolve => { finishOldSnapshot = resolve; }));
  const oldUnauthorized = page.poll();
  page.prompt.value = "待提交需求";
  const submitted = page.submit();
  await oldUnauthorized(401);
  assert.equal(page.form.querySelector().disabled, true);
  assert.equal(page.prompt.value, "待提交需求");
  assert.equal(label.textContent, "alice");

  await submitted(200, memberSnapshot("bob", "新对话"));
  page.prompt.value = "下一项需求";
  finishOldSnapshot(memberSnapshot("alice", "旧对话"));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(label.textContent, "bob");
  assert.equal(page.get("#conversation").hidden, false);
  assert.equal(page.get("#conversation-message").textContent, "新对话");
  assert.equal(page.prompt.value, "下一项需求");
  assert.equal(page.form.querySelector().disabled, false);

  const oldSuccess = page.poll();
  await page.submit()(401);
  await oldSuccess(200, memberSnapshot("bob", "新对话"));
  assert.equal(label.hidden, true);
  assert.equal(page.form.hidden, true);
  assert.equal(page.prompt.value, "");
  assert.equal(page.get("#conversation").hidden, true);
});
