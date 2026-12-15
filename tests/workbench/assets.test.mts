import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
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
  for (const [previous, current] of [
    ["/dispatch-monitor.mjs", "/monitor/view.mjs"],
    ["/github-issues.mjs", "/issue/view.mjs"],
    ["/remote-workers.mjs", "/monitor/remote-workers.mjs"],
  ] as const) {
    const original = await fetch(base + previous, { redirect: "manual" });
    assert.equal(original.status, 302, previous);
    assert.equal(original.headers.get("location"), current);
    await original.text();
    const redirected = await fetch(base + previous);
    assert.equal(redirected.status, 200);
    assert.equal(redirected.url, base + current);
    assert.match(redirected.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.match(await redirected.text(), /export function/);
  }
  for (const path of ["/monitor/detail.mjs", "/issue/reviews.mjs", "/archive/view.mjs", "/conversation/composer.mjs", "/session.mjs"]) {
    const response = await fetch(new URL(path, base));
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.match(await response.text(), /export function/);
  }
  const worker = await fetch(`${base}/souflow-worker.mjs`, { redirect: "manual" });
  assert.equal(worker.status, 200);
  await worker.text();
});

test("缺失浏览器资源时在打开工作台数据库之前中止", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-missing-asset-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "workbench.sqlite");
  const asset = pathToFileURL(join(directory, "missing.mjs")).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      return specifier === "markdown-it/browser" ? { url: asset, shortCircuit: true } : next(specifier, context);
    },
  });
  try {
    assert.throws(() => createWorkbenchServer(undefined, undefined, database), { code: "ENOENT" });
    assert.equal(existsSync(database), false);
  } finally {
    hooks.deregister();
  }
});
