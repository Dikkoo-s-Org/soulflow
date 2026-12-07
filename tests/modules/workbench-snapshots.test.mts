import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

test("工作台响应投影可以脱离启动、HTTP 侦听、数据库和执行进程独立加载", async t => {
  const forbidden = new Set([
    "node:http", "node:https", "node:sqlite", "node:child_process",
    new URL("../../src/workbench/demo-server.mts", import.meta.url).href,
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      assert.ok(!forbidden.has(result.url), `${context.parentURL} 引入了 ${result.url}`);
      return result;
    },
  });
  t.after(() => hooks.deregister());
  await import("../../src/workbench/snapshot/page.mts");
  await import("../../src/workbench/snapshot/dispatch.mts");
});
