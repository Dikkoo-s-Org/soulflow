import { readWorkbenchPageScript } from "../fixtures/workbench/page.mts";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";

async function loadWorkbenchPage(hash = "") {
  function element() {
    const button = { disabled: false };
    return Object.assign(new EventTarget(), {
      value: "", textContent: "", hidden: false, dataset: {}, childElementCount: 0,
      querySelector: () => button, querySelectorAll: () => [], contains: () => false,
      append() {}, replaceChildren() {}, setAttribute() {}, removeAttribute() {},
    });
  }
  const elements = new Map<string, ReturnType<typeof element>>();
  function get(selector: string) {
    const entry = elements.get(selector) ?? element();
    elements.set(selector, entry);
    return entry;
  }
  const prompt = get("#new-prompt");
  const form = Object.assign(get("#start-session"), { reset() { prompt.value = ""; } });
  const pending: { path: string; send: (status: number, data?: unknown) => void }[] = [];
  let tick: (() => void) | undefined;
  const panel = () => ({ update() {}, setAvailable() {}, navigate() {} });
  const source = await readWorkbenchPageScript();
  runInNewContext(source, {
    document: Object.assign(element(), { querySelector: get, createElement: element }),
    window: new EventTarget(), location: { hash }, matchMedia: () => new EventTarget(), AbortSignal,
    createArchive: panel, createAuditView: panel, createDispatchPanel: panel,
    createArchiveReferences: () => ({ current() {}, render() {}, clearMemberState() {}, leavePersonalView() {} }),
    createMonitorView: panel, createGithubPanel: panel, renderDeliveryReviews() {}, renderQualityDetails() {},
    setTimeout(callback: () => void) { tick = callback; },
    clearTimeout() { tick = undefined; },
    fetch: (path: string) => new Promise(resolve => pending.push({ path,
      send: (status, data) => resolve({ status, ok: status === 200, json: async () => data }),
    })),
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
  return { get, prompt, form, take, poll() { assert.ok(tick); tick(); return take(); }, submit() {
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
