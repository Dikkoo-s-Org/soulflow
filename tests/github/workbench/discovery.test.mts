import assert from "node:assert/strict";
import test from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { candidateIssue, waitForDiscovery, discoveryWorkbench } from "../../fixtures/github/workbench.mts";

test("AC-1 AC-2 AC-4 后台发现默认关闭，启用后首次打开即可只读查看新候选", { timeout: 15_000 }, async t => {
  const disabled = await discoveryWorkbench(t);
  await waitForDiscovery(() => disabled.pollReads() >= 3);
  assert.equal(disabled.scans.length, 0);
  await disabled.close();

  const enabled = await discoveryWorkbench(t, true);
  await waitForDiscovery(() => enabled.scans[0]?.numbers?.length === 0);
  const before = { ...enabled.calls };
  const b = candidateIssue(3);
  const original = structuredClone(b);
  enabled.rows.push(b);
  await waitForDiscovery(() => enabled.scans.some(scan => scan.numbers?.includes(b.number)));
  const scan = enabled.scans.find(row => row.numbers?.includes(b.number));
  assert.deepEqual(scan, { repo: enabled.repo, excluded: [1], numbers: [b.number], finished: true });
  const view = await enabled.snapshot();
  assert.equal(view.repo, scan?.repo);
  const found = view.items.find(item => item.number === b.number);
  assert.ok(found);
  assert.equal(found.progress, "待认领");
  assert.deepEqual(found.assignees, []);
  assert.deepEqual(found.pulls, []);
  assert.equal(found.claimedBy, undefined);
  assert.deepEqual(b, original);
  await enabled.close();
  assert.deepEqual(before, { account: 0, writes: 0, verify: 0, checkout: 0, workerPool: 0 });
  assert.deepEqual(enabled.calls, before);
  const audit = openActivityStore(enabled.database);
  try {
    assert.deepEqual([...audit.checkpoint<Claim>(enabled.checkpoint).load()].map(claim => claim.number), [1]);
  } finally { audit.close(); }
});
