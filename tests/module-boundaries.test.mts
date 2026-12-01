import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

test("规划选单、交付规则、恢复决策和 Git 取证可以脱离 SQLite 与交付执行器加载", async t => {
  const adapters = new Set([
    "node:sqlite",
    new URL("../src/execution/issue-delivery.mts", import.meta.url).href,
    new URL("../src/execution/codex-quality-review.mts", import.meta.url).href,
    new URL("../src/execution/codex-command-attempt.mts", import.meta.url).href,
    new URL("../src/execution/codex-admission.mts", import.meta.url).href,
  ]);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      assert.ok(!adapters.has(result.url), `${context.parentURL} 引入了 ${result.url}`);
      return result;
    },
  });
  t.after(() => hooks.deregister());
  await import("../src/planning/github-selection.mts");
  await import("../src/planning/delivery-review.mts");
  await import("../src/connections/git-sources.mts");
  await import("../src/delivery/plan.mts");
  await import("../src/delivery/execution-contracts.mts");
  await import("../src/delivery/recovery-history.mts");
  await import("../src/delivery/issue-recovery.mts");
});
