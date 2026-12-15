import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

test("AC-3 个人设备页在身份失效时清理配对和下载凭据", async t => {
  for (const [label, invalidResponse] of [
    ["列表返回 403 后，迟到的确认回执无法生成下载链接", () => Response.json({}, { status: 403 })],
    ["列表返回其他成员后，迟到的确认回执无法生成下载链接", () => Response.json({ identity: "Bob", devices: [] })],
    ["AC-3 列表身份变更后清空上一成员的设备行和已生成的下载链接", "member-switch"],
    ["操作返回 401 时立即撤销已有下载链接，即使列表请求仍在等待", 401],
    ["AC-3 确认连接返回 403 时立即撤销已有下载链接并隐藏确认按钮，即使列表请求仍在等待", 403],
  ] as const) {
    await t.test(label, async t => {
      class DeviceElement extends EventTarget {
        children: Array<DeviceElement | string> = [];
        dataset: Record<string, string> = {};
        hidden = false;
        disabled = false;
        value = "";
        readonly tag: string;
        textContent: string;

        constructor(tag = "", textContent = "") {
          super();
          this.tag = tag;
          this.textContent = textContent;
        }
        append(...children: Array<DeviceElement | string>) { this.children.push(...children); }
        replaceChildren(...children: Array<DeviceElement | string>) { this.children = children; }
        querySelector(tag: string) { return this.children.find(child => child instanceof DeviceElement && child.tag === tag); }
        contains() { return false; }
        setAttribute() {}
        focus() {}
        reset() {}
      }

      const section = new DeviceElement();
      const identity = new DeviceElement("p", "Alice");
      const elements = new Map([
        ["#personal-home", new DeviceElement()], ["#personal-devices", section], ["#personal-identity", identity],
        ["#personal-device-list", new DeviceElement()], ["#personal-devices-empty", new DeviceElement()],
      ]);
      const fallback = new DeviceElement();
      for (const [key, value] of Object.entries({
        document: { querySelector: (selector: string) => elements.get(selector) ?? fallback },
        MutationObserver: class { observe() {} },
      })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => {
          if (previous) Object.defineProperty(globalThis, key, previous);
          else Reflect.deleteProperty(globalThis, key);
        });
      }
      t.mock.timers.enable({ apis: ["setInterval"] });
      const createDownload = t.mock.method(URL, "createObjectURL", () => "blob:device-test");
      const revokeDownload = t.mock.method(URL, "revokeObjectURL", (_url: string) => {});
      const previousDevice = { id: randomUUID(), name: "Alice 的 Mac", owner: "alice",
        permitted: true, online: true, ready: true, slots: 1, availableSlots: 1 };
      let listResponse: () => Response | Promise<Response> = () => Response.json({ identity: "Alice",
        devices: invalidResponse === "member-switch" ? [previousDevice] : [] });
      let listSignal: AbortSignal | null | undefined;
      let confirmSignal: AbortSignal | null | undefined;
      let finishConfirmation!: (response: Response) => void;
      const confirmation = new Promise<Response>(resolve => { finishConfirmation = resolve; });
      let confirmResponse: () => Response | Promise<Response> = () => confirmation;
      const path = "/api/remote/personal-devices";
      t.mock.method(globalThis, "fetch", async (input: unknown, options?: RequestInit) => {
        if (input === path) {
          listSignal = options?.signal;
          return listResponse();
        }
        if (input === `${path}/pair`) return Response.json({ code: "pairing-fixture" }, { status: 201 });
        assert.equal(input, `${path}/confirm`);
        confirmSignal = options?.signal;
        // 模拟取消请求后，已经在途的成功回执仍被交付。
        return confirmResponse();
      });
      const flush = () => new Promise<void>(resolve => setImmediate(resolve));
      const { createRemoteWorkers } = await import(new URL("../../../src/workbench/public/monitor/remote-workers.mjs", import.meta.url).href);
      createRemoteWorkers((tag: string, _className?: string, text?: string) => new DeviceElement(tag, text));
      await flush();

      const [form, confirm, feedback, result] = section.children;
      assert.ok(form instanceof DeviceElement && confirm instanceof DeviceElement && feedback instanceof DeviceElement
        && result instanceof DeviceElement);
      const [nameLabel] = form.children;
      assert.ok(nameLabel instanceof DeviceElement);
      const name = nameLabel.querySelector("input");
      assert.ok(name instanceof DeviceElement);
      assert.equal(form.hidden, false);
      const pair = async (deviceName: string) => {
        name.value = deviceName;
        form.dispatchEvent(new Event("submit", { cancelable: true }));
        await flush();
        assert.equal(confirm.hidden, false);
      };
      await pair("新人 Mac");

      if (typeof invalidResponse !== "function") {
        let finishList!: (response: Response) => void;
        const pendingList = new Promise<Response>(resolve => { finishList = resolve; });
        listResponse = () => pendingList;
        confirm.dispatchEvent(new Event("click"));
        finishConfirmation(Response.json({ id: randomUUID(), key: "a".repeat(64), endpoint: "https://127.0.0.1:4717" }, { status: 201 }));
        await flush();
        assert.ok(result.querySelector("a"));
        assert.equal(createDownload.mock.callCount(), 1);
        const pendingListSignal = listSignal;
        assert.ok(pendingListSignal);
        assert.equal(pendingListSignal.aborted, false);

        if (invalidResponse === "member-switch") {
          const list = elements.get("#personal-device-list");
          assert.ok(list);
          assert.equal(list.children.length, 1);
          finishList(Response.json({ identity: "Bob", devices: [] }));
          await flush();
          assert.equal(list.children.length, 0);
          assert.equal(form.hidden, true);
          assert.equal(result.querySelector("a"), undefined);
          assert.deepEqual(revokeDownload.mock.calls.map(call => call.arguments), [["blob:device-test"]]);
          return;
        }

        await pair("备用 Mac");
        confirmResponse = () => invalidResponse === 403
          ? Response.json({ error: "请以工作台成员身份登录。" }, { status: 403 })
          : new Response(null, { status: 401 });
        confirm.dispatchEvent(new Event("click"));
        await flush();
        assert.equal(identity.textContent, "Alice");
        assert.equal(form.hidden, true);
        assert.equal(confirm.hidden, true);
        assert.equal(feedback.textContent, "成员登录已失效，请重新登录。");
        assert.equal(result.querySelector("a"), undefined);
        assert.deepEqual(revokeDownload.mock.calls.map(call => call.arguments), [["blob:device-test"]]);
        assert.equal(pendingListSignal.aborted, true);

        finishList(Response.json({ identity: "Alice", devices: [] }));
        await flush();
        assert.equal(form.hidden, true);
        assert.equal(result.querySelector("a"), undefined);
        return;
      }

      confirm.dispatchEvent(new Event("click"));
      assert.ok(confirmSignal);

      listResponse = invalidResponse;
      t.mock.timers.tick(1500);
      await flush();
      assert.equal(identity.textContent, "Alice");
      assert.equal(form.hidden, true);
      assert.equal(confirm.hidden, true);
      assert.equal(result.querySelector("a"), undefined);

      finishConfirmation(Response.json({ id: randomUUID(), key: "a".repeat(64), endpoint: "https://127.0.0.1:4717" }, { status: 201 }));
      await flush();
      assert.equal(result.querySelector("a"), undefined);
      assert.equal(createDownload.mock.callCount(), 0);
      assert.equal(confirmSignal.aborted, true);
    });
  }
});

test("AC-5 设备管理区在成员切换、登录失效或收回管理权时作废接入结果", async t => {
  for (const reason of ["切换成员", "登录失效", "收回管理权", "换人后迟到拒绝", 401, 403]) {
    await t.test(typeof reason === "number" ? `POST 返回 ${reason}` : reason, async t => {
      class ManagementElement extends EventTarget {
        children: Array<ManagementElement | string> = [];
        dataset: Record<string, string> = {};
        hidden = false;
        disabled = false;
        value = "";
        readonly tag: string;
        textContent: string;

        constructor(tag = "", textContent = "") {
          super();
          this.tag = tag;
          this.textContent = textContent;
        }

        append(...children: Array<ManagementElement | string>) { this.children.push(...children); }
        replaceChildren(...children: Array<ManagementElement | string>) { this.children = children; }
        querySelector(tag: string) { return this.children.find(child => child instanceof ManagementElement && child.tag === tag); }
        reset() {}
      }

      const enrolButton = new ManagementElement("button");
      const enqueueButton = new ManagementElement("button");
      const enrol = new ManagementElement("form");
      const enqueue = new ManagementElement("form");
      enrol.append(enrolButton);
      enqueue.append(enqueueButton);
      const section = new ManagementElement();
      const selector = new ManagementElement();
      const result = new ManagementElement();
      const feedback = new ManagementElement();
      const devices = new ManagementElement();
      const elements = new Map([
        ["#remote-workers", section], ["#remote-enrol", enrol], ["#remote-enqueue", enqueue],
        ["#remote-device", selector], ["#remote-enrol-result", result], ["#remote-feedback", feedback], ["#remote-devices", devices],
      ]);
      for (const [key, value] of Object.entries({
        document: { querySelector: (selector: string) => elements.get(selector) ?? null },
        FormData: class extends FormData {
          constructor() {
            super();
            this.set("name", "测试 Mac");
            this.set("device", "managed-device");
            this.set("paths", "docs/one.md");
          }
        },
      })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => {
          if (previous) Object.defineProperty(globalThis, key, previous);
          else Reflect.deleteProperty(globalThis, key);
        });
      }

      let downloads = 0;
      const createDownload = t.mock.method(URL, "createObjectURL", (_blob: Blob) => `blob:managed-device-${++downloads}`);
      const revokeDownload = t.mock.method(URL, "revokeObjectURL", (_url: string) => {});
      const requests: Array<{ signal: AbortSignal | null | undefined; finish: (response: Response) => void }> = [];
      const fetchMock = t.mock.method(globalThis, "fetch", (input: unknown, options?: RequestInit) => {
        assert.equal(input, "/api/remote/devices");
        assert.equal(options?.method, "POST");
        return new Promise<Response>(finish => { requests.push({ signal: options?.signal, finish }); });
      });
      const flush = () => new Promise<void>(resolve => setImmediate(resolve));
      const { createRemoteWorkers } = await import(new URL("../../../src/workbench/public/monitor/remote-workers.mjs", import.meta.url).href);
      const update = createRemoteWorkers((tag: string, _className?: string, text?: string) => new ManagementElement(tag, text));
      const data = { canManage: true, devices: [{ id: "managed-device", name: "测试 Mac", status: "online" }] };
      const submit = (form = enrol) => form.dispatchEvent(new Event("submit", { cancelable: true }));
      const success = (host: string) => Response.json({ id: randomUUID(), endpoint: `https://${host}.example.invalid` }, { status: 201 });
      function assertCleared() {
        assert.deepEqual(result.children, []);
        assert.equal(result.dataset.file, undefined);
        assert.equal(feedback.textContent, "");
        assert.deepEqual(revokeDownload.mock.calls.map(call => call.arguments), [["blob:managed-device-1"]]);
      }

      update(data);
      submit();
      const [initial] = requests;
      assert.ok(initial);
      initial.finish(success("old"));
      await flush();
      assert.ok(result.querySelector("a"));
      assert.equal(result.dataset.file, "blob:managed-device-1");
      assert.equal(createDownload.mock.callCount(), 1);

      submit();
      const held = requests[1];
      assert.ok(held?.signal);
      assert.equal(enrolButton.disabled, true);
      const status = typeof reason === "number" ? reason : undefined;
      if (status !== undefined) {
        held.finish(new Response(null, { status }));
        await flush();
      } else if (reason === "收回管理权") update({ ...data, canManage: false });
      else update.invalidate();
      assertCleared();
      assert.equal(held.signal.aborted, true);
      assert.equal(enrolButton.disabled, false);
      assert.equal(enrol.hidden, true);
      assert.equal(enqueue.hidden, true);
      assert.equal(section.hidden, reason !== "收回管理权");
      const [deviceRow] = devices.children;
      assert.equal(deviceRow instanceof ManagementElement && !!deviceRow.querySelector("button"), false);
      submit();
      submit(enqueue);
      assert.equal(requests.length, 2);
      if (status !== undefined) {
        assert.equal(fetchMock.mock.callCount(), 2);
        return;
      }

      if (reason === "换人后迟到拒绝") {
        update(data);
        submit();
        const current = requests[2];
        assert.ok(current);
        current.finish(success("current"));
        await flush();
        const file = result.dataset.file;
        assert.equal(file, "blob:managed-device-2");
        held.finish(new Response(null, { status: 403 }));
        await flush();
        assert.equal(result.dataset.file, file);
        assert.equal(revokeDownload.mock.callCount(), 1);
        assert.equal(enrol.hidden, false);
        return;
      }
      if (reason === "切换成员") {
        update(data);
        submit();
      }
      held.finish(success("late"));
      await flush();
      assertCleared();
      assert.equal(createDownload.mock.callCount(), 1);

      if (reason === "切换成员") {
        const current = requests[2];
        assert.ok(current);
        assert.equal(enrolButton.disabled, true);
        current.finish(Response.json({ error: "当前设备暂时无法接入。" }, { status: 503 }));
        await flush();
        assert.equal(feedback.textContent, "当前设备暂时无法接入。");
        assert.equal(enrolButton.disabled, false);
        submit();
        const retry = requests[3];
        assert.ok(retry);
        retry.finish(success("current"));
        await flush();
        assert.equal(feedback.textContent, "");
        assert.equal(result.dataset.file, "blob:managed-device-2");
        assert.ok(result.children.some(child => child instanceof ManagementElement && child.textContent.includes("current.example.invalid")));
        update.invalidate();
        assert.equal(revokeDownload.mock.callCount(), 2);
      }
    });
  }
});
