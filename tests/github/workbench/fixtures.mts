import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { TestContext } from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import type { DeliveryTracker, IssueDetail, } from "../../../src/connections/issue-tracker.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";

export const discoveryPollMs = 25;

export function candidateIssue(number: number): IssueDetail {
  return { number, title: `候选工单 ${number}`, body: "候选描述", state: "OPEN", assignees: [], pulls: [],
    url: `https://github.com/example/repo/issues/${number}` };
}

export async function waitForDiscovery(predicate: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await delay(15);
  }
  assert.fail("等待 GitHub 后台周期超时");
}

export async function discoveryWorkbench(t: TestContext, enabled?: boolean,
  readCandidates?: (call: number) => Promise<readonly IssueDetail[]>, olderClaims: IssueDetail[] = []) {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-discovery-"));
  const database = join(workspace, "audit.sqlite");
  const repo = "example/repo";
  const checkpoint = `github-issues:${repo}`;
  const pull = { number: 10, state: "OPEN", head: "a".repeat(40), url: `https://github.com/${repo}/pull/10` };
  const target = { branch: "fixture-discovery", head: pull.head };
  const trackedIssue: IssueDetail = { ...candidateIssue(1), assignees: ["fixture"], pulls: [pull] };
  const baseline: Claim = { ...trackedIssue, pull, syncedAt: 0, requestId: "tracked", claimedBy: "personal", account: "fixture", phase: "submitted" };
  const trackedClaim = { ...baseline, target };
  const store = openActivityStore(database);
  try {
    const claims = store.checkpoint<Claim>(checkpoint);
    assert.equal(claims.save("1", trackedClaim), true);
    for (const issue of olderClaims) {
      const { pull: _pull, ...old } = { ...baseline, ...issue };
      assert.equal(claims.save(String(issue.number), { ...old, phase: "waiting" }), true);
    }
  } finally { store.close(); }

  const rows: IssueDetail[] = [];
  const scans: { repo: string; excluded: number[]; numbers?: number[]; finished?: boolean }[] = [];
  const scanEvents: ("start" | "end")[] = [];
  const calls = { account: 0, writes: 0, verify: 0, checkout: 0, workerPool: 0 };
  let pollReads = 0;
  const tracker: DeliveryTracker = {
    repo,
    async candidates(exclude, allowed) {
      assert.equal(allowed, undefined);
      const scan: (typeof scans)[number] = { repo: tracker.repo, excluded: [...(exclude ?? [])] };
      scans.push(scan);
      scanEvents.push("start");
      try {
        const result = (readCandidates ? await readCandidates(scans.length) : rows).filter(row => !exclude?.has(row.number));
        scan.numbers = result.map(row => row.number);
        return structuredClone(result);
      } finally {
        scan.finished = true;
        scanEvents.push("end");
      }
    },
    async read(number) {
      const issue = number === trackedIssue.number ? trackedIssue : olderClaims.find(item => item.number === number);
      if (!issue) throw Error("夹具读取暂时失败");
      return structuredClone(issue);
    },
    async account() { calls.account++; return "fixture"; },
    async assign() { calls.writes++; assert.fail("发现不得分配工单"); },
    delivery: {
      async checkout() { calls.checkout++; return assert.fail("发现不得准备开发工作区"); },
      async publish() { calls.writes++; return assert.fail("发现不得发布 PR"); },
      async find(branch, head, knownPull) {
        assert.equal(branch, target.branch);
        assert.equal(head, target.head);
        assert.equal(knownPull, pull.number);
        pollReads++;
        return structuredClone(pull);
      },
    },
  };
  const server = createWorkbenchServer(0, [workspace], database, {
    issueTracker: tracker,
    issueDelivery: { specs: new Map(), image: "node:22", pollMs: discoveryPollMs, timeoutMs: 1_000, conversation: true },
    ...(enabled === undefined ? {} : { candidateDiscovery: enabled }),
    verifyIssue: async () => { calls.verify++; return assert.fail("发现不得触发核验"); },
    createWorkers: () => { calls.workerPool++; return assert.fail("发现不得初始化设备执行池"); },
  });
  let closing: Promise<void> | undefined;
  function close() {
    if (!closing) {
      closing = once(server, "workbenchClosed").then(() => {});
      server.close();
      server.closeAllConnections();
    }
    return closing;
  }
  t.after(async () => {
    try { await close(); } finally { await rm(workspace, { recursive: true, force: true }); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const snapshot = async () => {
    const response = await fetch(`${url}/api/github/issues`);
    assert.equal(response.status, 200);
    return await response.json() as { repo: string; items: Array<Pick<IssueDetail, "number" | "assignees" | "pulls" | "state">
      & { progress: string; claimedBy?: string }> };
  };
  return {
    repo, url, database, checkpoint, rows, scans, scanEvents, calls, pollReads: () => pollReads,
    pull, close, snapshot,
    async candidateNumbers() {
      return (await snapshot()).items.filter(item => item.progress === "待认领").map(item => item.number);
    },
    async refresh() {
      const response = await fetch(`${url}/api/github/issues/refresh`, {
        method: "POST", headers: { origin: url, "Content-Type": "application/json" }, body: "{}",
      });
      assert.equal(response.status, 200);
    },
  };
}
