import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import type { IssueDetail, } from "../../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { readyQualityFlow } from "../../fixtures/planning-quality.mts";
import { discoveryPollMs, candidateIssue, waitForDiscovery, discoveryWorkbench } from "../../fixtures/github/workbench.mts";

function scanGate() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

test("后台回读缺少发布回执的工单，显示外部关闭并保留原交付绑定", { timeout: 15_000 }, async t => {
  const missing = candidateIssue(2);
  const closed = candidateIssue(3);
  const olderClaims = [missing, closed];
  const workbench = await discoveryWorkbench(t, false, undefined, olderClaims);
  olderClaims.shift();
  closed.state = "CLOSED";
  closed.pulls.push({ number: 12, url: "https://github.com/example/repo/pull/12", state: "MERGED", mergeCommit: "b".repeat(40) });
  await waitForDiscovery(async () => (await workbench.snapshot()).items.some(item => item.number === 3 && item.progress === "已关闭"));
  assert.equal((await workbench.snapshot()).items.find(item => item.number === 2)?.state, "OPEN");
  closed.state = "OPEN";
  await waitForDiscovery(async () => (await workbench.snapshot()).items.some(item => item.number === 3 && item.state === "OPEN"));
  await workbench.close();
  const audit = openActivityStore(workbench.database);
  try {
    const resumed = [...audit.checkpoint<Claim>(workbench.checkpoint).load()].find(claim => claim.number === 3);
    assert.deepEqual(resumed?.pulls, closed.pulls);
    assert.equal(resumed?.pull, undefined);
    assert.equal(resumed?.target, undefined);
    assert.equal(resumed?.phase, "waiting");
  } finally { audit.close(); }
  assert.equal(workbench.calls.writes, 0);
  assert.equal(workbench.scans.length, 0);
});

test("AC-3 扫描与 PR 同步独立，失败保留候选，成功替换列表，关服等待读取", { timeout: 15_000 }, async t => {
  const a = candidateIssue(2);
  const b = candidateIssue(3);
  const gates = [scanGate(), scanGate(), scanGate(), scanGate()] as const;
  const [failed, onlyB, empty, stopping] = gates;
  const workbench = await discoveryWorkbench(t, true, async call => {
    switch (call) {
      case 1: return [a];
      case 2: await failed.ready; throw Error("夹具读取暂时失败");
      case 3: await onlyB.ready; return [b];
      case 4: await empty.ready; return [];
      default: await stopping.ready; return [a];
    }
  });
  try {
    await waitForDiscovery(() => workbench.scans.length >= 2);
    assert.deepEqual(await workbench.candidateNumbers(), [a.number]);
    const reads = workbench.pollReads();
    workbench.pull.state = "CLOSED";
    await waitForDiscovery(() => workbench.pollReads() >= reads + 3);
    const tracked = (await workbench.snapshot()).items.find(item => item.number === 1);
    assert.equal(tracked?.pulls[0]?.state, "CLOSED");
    assert.equal(workbench.scans.length, 2);
    assert.equal(workbench.scans[1]?.finished, undefined);

    failed.release();
    await waitForDiscovery(() => workbench.scans.length >= 3);
    assert.equal(workbench.scans[1]?.finished, true);
    assert.equal(workbench.scans[1]?.numbers, undefined);
    assert.deepEqual(await workbench.candidateNumbers(), [a.number]);
    await workbench.refresh();
    assert.deepEqual(await workbench.candidateNumbers(), [a.number]);

    onlyB.release();
    await waitForDiscovery(() => workbench.scans.length >= 4);
    assert.deepEqual(await workbench.candidateNumbers(), [b.number]);
    empty.release();
    await waitForDiscovery(() => workbench.scans.length >= 5);
    assert.deepEqual(await workbench.candidateNumbers(), []);
    assert.equal(workbench.scans[4]?.finished, undefined);

    const count = workbench.scans.length;
    let closed = false;
    const shutdown = workbench.close().then(() => { closed = true; });
    await delay(discoveryPollMs * 3);
    assert.equal(closed, false);
    assert.equal(workbench.scans.length, count);
    stopping.release();
    await shutdown;
    await delay(discoveryPollMs * 3);
    assert.equal(workbench.scans.length, count);
    let active = 0;
    let peak = 0;
    for (const event of workbench.scanEvents) {
      active += event === "start" ? 1 : -1;
      peak = Math.max(peak, active);
    }
    assert.equal(active, 0);
    assert.equal(peak, 1);
  } finally {
    for (const gate of gates) gate.release();
  }
});

test("验收成员可读共享双维度复核，其他实施成员仍不能读取该回执或替人派发", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-reviews-http-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const flow = await readyQualityFlow();
  flow.requestedBy = "implementer";
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const head = "a".repeat(40);
  const issueRevision = "b".repeat(64);
  const quality = { policy: 1, flowDigest: "c".repeat(64), batchDigest: "d".repeat(64) };
  const pull = { number: 2, url: "https://github.com/example/repo/pull/2", state: "OPEN", head };
  const issue: IssueDetail = { number: 1, title: "交付复核", body: "核对验收", state: "OPEN", assignees: ["member"],
    pulls: [pull], url: "https://github.com/example/repo/issues/1" };
  const store = openActivityStore(database);
  try {
    assert.equal(store.checkpoint<StoredFlow>("flows").save(flow.id, { flow }), true);
    assert.equal(store.checkpoint<Claim>("github-issues:example/repo").save("1", { ...issue, pull, syncedAt: 0,
      requestId: "fixture", claimedBy: "implementer", account: "member", phase: "submitted",
      approval: { flowId: flow.id, planId: plan.id, version: plan.version, issueRevision, quality },
      deliveryReviews: [{ observed: "historical", receipt: { packetId: "example", status: "block",
        key: { repo: "example/repo", issue: 1, issueRevision, pull: 2, head, mergeBase: head, plan: { id: plan.id, version: plan.version, quality } },
        implementation: { status: "pass", summary: "代码核对", evidence: [{ ref: "change:src/main.mts", quote: "代码依据" }] },
        requirements: { criteria: [{ criterion: "AC-1", status: "block", summary: "验收遗漏",
          evidence: [{ ref: "criterion:AC-1", quote: "需求依据" }] }] },
      } }],
    }), true);
  } finally { store.close(); }

  const keys = { implementer: "e".repeat(32), reviewer: "f".repeat(32), second: "g".repeat(32) };
  const auth = (name: keyof typeof keys) => `Basic ${Buffer.from(`${name}:${keys[name]}`).toString("base64")}`;
  const server = createWorkbenchServer(0, [workspace], database, {
    members: { implementer: keys.implementer, reviewer: keys.reviewer, additionalImplementers: { second: keys.second } },
    issueTracker: { repo: "example/repo", account: async () => assert.fail("回读无需 GitHub 身份"), candidates: async () => [],
      read: async () => issue, assign: async () => assert.fail("验收成员不能认领") },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const route = `${url}/api/decisions`;
    const snapshot = async (name: keyof typeof keys) => {
      const response = await fetch(route, { headers: { authorization: auth(name) } });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.equal((await fetch(route)).status, 401);
    const reviewer = await snapshot("reviewer");
    const evidence = reviewer.deliveryReviews[0].reviews[0].reviews[0];
    assert.equal(reviewer.deliveryReviews[0].flowId, flow.id);
    assert.deepEqual(evidence.implementation.evidence, [{ ref: "change:src/main.mts", quote: "代码依据" }]);
    assert.deepEqual(evidence.requirements.criteria[0].evidence, [{ ref: "criterion:AC-1", quote: "需求依据" }]);
    assert.deepEqual((await snapshot("implementer")).deliveryReviews, reviewer.deliveryReviews);
    assert.equal((await snapshot("second")).deliveryReviews, undefined);
    assert.equal((await fetch(`${url}/api/github/issues/claim`, { method: "POST", headers: { origin: url,
      "Content-Type": "application/json", authorization: auth("reviewer") }, body: JSON.stringify({ requestId: randomUUID() }) })).status, 403);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test("AC-2 命令行仅在已配置对话交付且显式开启时启用候选发现", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-cli-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const cliUrl = new URL("../../../src/workbench/cli.mts", import.meta.url).href;
  const script = `
    const { runWorkbenchCli } = await import(process.argv[1]);
    process.argv.push("--codex");
    await runWorkbenchCli((_port, _roots, _auditPath, options) => {
      process.stdout.write(JSON.stringify({
        candidateDiscovery: options.candidateDiscovery,
        issueDelivery: options.issueDelivery !== undefined,
      }));
      return { listen() {}, close() {} };
    }, "127.0.0.1");
  `;
  const scenarios = [
    { name: "开关缺省", delivery: "1", expectedDiscovery: false },
    { name: "开关为 0", delivery: "1", discovery: "0", expectedDiscovery: false },
    { name: "开关为 1", delivery: "1", discovery: "1", expectedDiscovery: true },
    { name: "关闭对话交付时开关为 1", delivery: "0", discovery: "1", expectedDiscovery: false },
  ];

  for (const { name, delivery, discovery, expectedDiscovery } of scenarios) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, "--", cliUrl], {
      cwd: workspace,
      encoding: "utf8",
      timeout: 10_000,
      env: {
        SOULFLOW_PROJECT_GITHUB_REPO: "example/repo",
        SOULFLOW_PROJECT_PLAN: "fixture-plan.md",
        SOULFLOW_GITHUB_CHECK_IMAGE: "node:22",
        SOULFLOW_GITHUB_CLAIMS: "1",
        SOULFLOW_GITHUB_ACCOUNTS: JSON.stringify({ personal: "fixture" }),
        SOULFLOW_GITHUB_CONVERSATION_DELIVERY: delivery,
        ...(discovery === undefined ? {} : { SOULFLOW_GITHUB_CANDIDATE_DISCOVERY: discovery }),
      },
    });
    assert.equal(result.status, 0, `${name}：${result.error?.message ?? result.stderr}`);
    assert.deepEqual(JSON.parse(result.stdout), {
      candidateDiscovery: expectedDiscovery,
      issueDelivery: delivery === "1",
    }, name);
  }
});
