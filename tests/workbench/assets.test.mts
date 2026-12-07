import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { createWorkbenchServer } from "../../src/workbench/demo-server.mts";

test("按模块提供嵌套浏览器资源，旧地址仍能加载相同文件", async t => {
  const server = createWorkbenchServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const stopped = once(server, "workbenchClosed");
    server.close();
    await stopped;
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  const original = await fetch(`${base}/dispatch-monitor.mjs`, { redirect: "manual" });
  assert.equal(original.status, 302);
  const current = original.headers.get("location");
  await original.text();
  assert.equal(current, "/monitor/view.mjs");
  for (const path of [current, "/monitor/detail.mjs", "/archive/view.mjs", "/conversation/composer.mjs", "/session.mjs"]) {
    const response = await fetch(new URL(path, base));
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.match(await response.text(), /export function/);
  }
  const worker = await fetch(`${base}/souflow-worker.mjs`, { redirect: "manual" });
  assert.equal(worker.status, 200);
  await worker.text();
});
