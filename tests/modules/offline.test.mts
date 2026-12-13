import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

test("在线审计和对话规划无需加载离线试用分析或实验回放", async t => {
  const root = new URL("../../src/", import.meta.url);
  const offline = ["audit/trial/", "planning/conversation/replay/"].map(path => new URL(path, root).href);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      assert.ok(!offline.some(prefix => result.url.startsWith(prefix)), `${context.parentURL} 引入了 ${result.url}`);
      return result;
    },
  });
  t.after(() => hooks.deregister());
  await import("../../src/audit/store.mts");
  await import("../../src/planning/conversation/flow.mts");
});
