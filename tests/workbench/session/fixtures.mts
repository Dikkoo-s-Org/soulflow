import { readWorkbenchPageScript } from "../fixtures/page.mts";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";

export async function loadWorkbenchPage(hash = "", { decisions = false } = {}) {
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
  let canEdit = false;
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
    createArchive: () => ({ ...panel(), update(_flow: unknown, _limit: unknown, edit: boolean) { canEdit = edit; } }),
    createAuditView: panel, createDispatchPanel: panel,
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
    canEdit: () => canEdit,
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

export function memberSnapshot(login?: string, flowId?: string) {
  return { mode: "codex", requests: [], inputLimits: { promptMaxLength: 4000, answerMaxLength: 500 },
    member: login ? { id: "implementer", login, label: login } : undefined, flowId,
    flows: flowId ? [{ id: flowId, title: flowId, prompt: flowId, status: "ready", outputs: [] }] : [],
  };
}

export function decisionCard(id: string, kind = "clarification") {
  return { id, kind, status: "pending", session: `会话-${id}`, title: `决策-${id}`, prompt: "请确认决定", timeline: [],
    questions: [
      { id: "choice", prompt: "选择方案", options: [{ label: "同意", description: "按计划执行" }], allowCustom: false },
      { id: "note", prompt: "补充说明", options: [], allowCustom: true },
    ],
  };
}

export function decisionSnapshot(cards: ReturnType<typeof decisionCard>[], login = "alice", reviewer = false) {
  return { ...memberSnapshot(login), requests: cards,
    member: { id: reviewer ? "reviewer" : "implementer", login, label: login },
  };
}
