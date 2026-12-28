import assert from "node:assert/strict";
import test from "node:test";
import { loadWorkbenchPage, memberSnapshot } from "./fixtures.mts";

test("#658 待重试草稿保留原模式和键，修改当前选择后同文另发新请求", async () => {
  const page = await loadWorkbenchPage("", { decisions: true });
  const snapshot = memberSnapshot("alice");
  await page.take()(200, snapshot);
  const checkbox = page.get("#discussion-only");
  assert.equal(checkbox.checked, false);
  const toggle = (checked: boolean) => {
    checkbox.checked = checked;
    checkbox.dispatchEvent(new Event("change"));
  };
  toggle(true);
  page.prompt.value = "开发 #42";
  const lost = page.submit();
  toggle(false);
  await lost(0);
  const sent = () => JSON.parse(page.sent.at(-1)?.body ?? "null");
  const original = sent();
  assert.equal(original.mode, "discussion");
  assert.ok(original.requestId);
  const pending = page.get("#workflow-submissions");
  assert.match(pending.querySelector("p").textContent, /只讨论/);
  pending.querySelector("button").click();
  assert.deepEqual(sent(), original);
  await page.take("/api/workflows")(202, { flowId: "aa" });
  const history = memberSnapshot("alice", "aa");
  await page.take()(200, { ...history, flows: history.flows.map(flow => ({ ...flow, mode: "discussion" })) });
  assert.match(page.get("#conversation-status").textContent, /只讨论/);
  assert.equal(checkbox.checked, false);
  assert.equal(page.prompt.value, original.prompt);
  const fresh = page.submit();
  assert.equal(sent().mode, undefined);
  assert.notEqual(sent().requestId, original.requestId);
  toggle(true);
  await fresh(0);
  pending.querySelectorAll("button").at(-1)?.click();
  assert.equal(sent().mode, undefined);
  await page.take("/api/workflows")(202, { flowId: "bb" });
  assert.equal(checkbox.checked, true);
});

test("#658 无请求键时也发送只讨论，成功后下一条默认普通委托", async () => {
  const page = await loadWorkbenchPage();
  const demo = { ...memberSnapshot(), mode: "demo" };
  await page.take()(200, demo);
  const checkbox = page.get("#discussion-only");
  checkbox.checked = true;
  checkbox.dispatchEvent(new Event("change"));
  page.prompt.value = "讨论设计";
  await page.submit()(200, demo);
  assert.deepEqual(JSON.parse(page.sent[0]?.body ?? "null"), { prompt: "讨论设计", mode: "discussion" });
  assert.equal(checkbox.checked, false);
  page.prompt.value = "开发 #42";
  await page.submit()(200, demo);
  assert.deepEqual(JSON.parse(page.sent[1]?.body ?? "null"), { prompt: "开发 #42" });
});
