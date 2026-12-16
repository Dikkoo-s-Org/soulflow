import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import { createGitHubDelivery } from "../../../src/connections/github/delivery.mts";
import { issueRevision, type DeliveryTracker, type IssueDetail, } from "../../../src/connections/issue-tracker.mts";
import { currentDevelopmentPlan, type StoredFlow } from "../../../src/planning/conversation/flow.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { readyQualityFlow } from "../../fixtures/planning-quality.mts";
import { candidateIssue } from "./fixtures.mts";

test("工单快照仅向认领成员展示同批上游的指定 PR，并保留依赖标识", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-github-dependency-view-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const repo = "example/repo";
  const flow = await readyQualityFlow();
  flow.requestedBy = "implementer";
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);

  const unrelated = { number: 10, state: "MERGED", url: `https://github.com/${repo}/pull/10`, mergeCommit: "a".repeat(40) };
  const designated = { number: 11, state: "OPEN", url: `https://github.com/${repo}/pull/11`, head: "b".repeat(40) };
  const a = { ...candidateIssue(1), assignees: ["fixture"] };
  const b = { ...candidateIssue(2), assignees: ["fixture"] };
  const rows = new Map<number, IssueDetail>([[a.number, a], [b.number, b]]);
  const target = { branch: "fixture-dependency-view", head: designated.head };
  const handoffPath = "src/shared.mts";
  const membership = { requestId: "approved-batch", claimedBy: "implementer", account: "fixture", syncedAt: 0 };
  const quality = { policy: 1, flowDigest: "a".repeat(64), batchDigest: "b".repeat(64) };
  const approval = (issue: IssueDetail) => ({
    flowId: flow.id, planId: plan.id, version: plan.version, issueRevision: issueRevision(issue), quality,
  });
  const delivery = { instructions: "使用获批的上游源码", files: ["src/downstream.mts"], dependsOn: [a.number],
    sourceFrom: [{ issue: a.number, path: handoffPath }] };
  const release = { id: randomUUID(), releasedAt: Date.now(), planVersion: plan.version,
    upstream: [{ issue: a.number, pull: designated.number, mergeCommit: "c".repeat(40) }], executionRevision: "d".repeat(40) };
  const history: Claim[] = [
    { ...candidateIssue(3), ...membership, approval: approval(candidateIssue(3)), phase: "uncertain", delivery, handoffRelease: release },
    { ...candidateIssue(4), state: "CLOSED", ...membership, approval: approval(candidateIssue(4)), phase: "uncertain", delivery },
    { ...candidateIssue(5), ...membership, approval: { ...approval(candidateIssue(5)), planId: "previous-plan" }, phase: "uncertain", delivery },
    { ...candidateIssue(6), pulls: [unrelated], ...membership, approval: approval(candidateIssue(6)), phase: "uncertain", delivery },
    { ...candidateIssue(7), ...membership, approval: approval(candidateIssue(7)), phase: "uncertain",
      delivery: { instructions: delivery.instructions, files: delivery.files, dependsOn: delivery.dependsOn } },
    { ...candidateIssue(8), ...membership, phase: "uncertain", delivery },
    { ...candidateIssue(9), ...membership, approval: approval(candidateIssue(9)), phase: "uncertain", delivery, handoffReleaseNotRequired: true },
  ];
  for (const { number, state, pulls } of history) rows.set(number, { ...candidateIssue(number), state, pulls });
  const store = openActivityStore(database);
  try {
    assert.equal(store.checkpoint<StoredFlow>("flows").save(flow.id, { flow }), true);
    const claims = store.checkpoint<Claim>(`github-issues:${repo}`);
    assert.equal(claims.save(String(a.number), { ...a, ...membership, phase: "uncertain", approval: approval(a), target,
      delivery: { instructions: "供下游使用", files: [handoffPath], dependsOn: [] } }), true);
    assert.equal(claims.save(String(b.number), { ...b, ...membership, phase: "waiting", approval: approval(b), delivery }), true);
    for (const item of history) assert.equal(claims.save(String(item.number), item), true);
  } finally { store.close(); }

  let confirmed = false;
  let publicationReads = 0;
  const executionCalls: string[] = [];
  function unexpected(operation: string): never {
    executionCalls.push(operation);
    return assert.fail(`查看工单时触发了 ${operation}`);
  }
  const tracker: DeliveryTracker = {
    repo,
    async read(number) {
      const issue = rows.get(number);
      assert.ok(issue);
      return structuredClone(issue);
    },
    async candidates() { return []; },
    async account() { return unexpected("读取执行账号"); },
    async assign() { return unexpected("认领"); },
    delivery: {
      async checkout() { return unexpected("准备开发工作区"); },
      async publish() { return unexpected("发布 PR"); },
      async find(branch, head) {
        assert.equal(branch, target.branch);
        assert.equal(head, target.head);
        publicationReads++;
        return confirmed ? structuredClone(designated) : undefined;
      },
    },
  };
  const keys = { implementer: "a".repeat(32), reviewer: "b".repeat(32), second: "c".repeat(32) };
  const server = createWorkbenchServer(0, [workspace], database, {
    issueTracker: tracker,
    verifyIssue: async () => unexpected("触发核验"),
    members: { implementer: keys.implementer, reviewer: keys.reviewer, additionalImplementers: { second: keys.second } },
    issueDelivery: { specs: new Map(), image: "node:22", pollMs: 60_000, timeoutMs: 1_000, conversation: true },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    async function snapshot(member: keyof typeof keys, refresh = false) {
      const authorization = `Basic ${Buffer.from(`${member}:${keys[member]}`).toString("base64")}`;
      if (refresh) {
        const synced = await fetch(`${url}/api/github/issues/refresh`, {
          method: "POST", headers: { authorization, origin: url, "Content-Type": "application/json" }, body: "{}",
        });
        assert.equal(synced.status, 200);
      }
      const response = await fetch(`${url}/api/github/issues`, { headers: { authorization } });
      assert.equal(response.status, 200);
      return (await response.json()).items as Array<{
        number: number; pulls: IssueDetail["pulls"]; handoffRelease?: Claim["handoffRelease"]; handoffReleasePending?: true;
        dependencyWait?: { phase: string; upstream: Array<{
          id: string; issue: number; paths: string[]; upstreamKnown: boolean; pull?: IssueDetail["pulls"][number];
        }> };
      }>;
    }

    const before = await snapshot("implementer");
    assert.deepEqual(before.find(item => item.number === a.number)?.pulls, []);
    const wait = before.find(item => item.number === b.number)?.dependencyWait;
    assert.equal(wait?.phase, "waiting");
    assert.equal(wait?.upstream.length, 1);
    const dependency = wait?.upstream[0];
    assert.ok(dependency?.id);
    assert.deepEqual(JSON.parse(dependency.id), [flow.id, plan.id, plan.version, b.number, a.number]);
    assert.equal(dependency.issue, a.number);
    assert.deepEqual(dependency.paths, [handoffPath]);
    assert.equal(dependency.upstreamKnown, true);
    assert.equal(dependency.pull, undefined);

    a.pulls = [unrelated];
    const withUnrelated = await snapshot("implementer", true);
    assert.deepEqual(withUnrelated.find(item => item.number === a.number)?.pulls, [unrelated]);
    assert.deepEqual(withUnrelated.find(item => item.number === b.number)?.dependencyWait, wait);

    // 由正常刷新回读目标分支的发布回执，工单已有的关联 PR 仍保留。
    confirmed = true;
    const refreshed = await snapshot("implementer", true);
    assert.deepEqual(refreshed.find(item => item.number === a.number)?.pulls.map(pull => pull.number), [unrelated.number, designated.number]);
    const downstream = refreshed.find(item => item.number === b.number);
    assert.deepEqual(downstream?.dependencyWait?.upstream, [{ ...dependency, pull: {
      number: designated.number, url: designated.url, state: designated.state,
    } }]);
    assert.deepEqual((await snapshot("implementer")).find(item => item.number === b.number)?.dependencyWait, downstream?.dependencyWait);
    for (const refresh of [false, true]) {
      const other = (await snapshot("second", refresh)).find(item => item.number === b.number);
      assert.ok(other);
      assert.equal(Object.hasOwn(other, "dependencyWait"), false);
    }
    for (const snapshotResult of [before, refreshed, await snapshot("implementer")]) {
      const item = snapshotResult.find(issue => issue.number === 3);
      assert.deepEqual(item?.handoffRelease, release);
      assert.equal(item?.handoffReleasePending, undefined);
      assert.deepEqual(snapshotResult.filter(issue => issue.handoffReleasePending).map(issue => issue.number).sort(), [2, 4, 5, 6]);
      assert.deepEqual(snapshotResult.filter(issue => issue.handoffRelease).map(issue => issue.number), [3]);
      assert.equal(Object.hasOwn(snapshotResult.find(issue => issue.number === 9) ?? {}, "handoffReleaseNotRequired"), false);
    }
    for (const item of await snapshot("second")) {
      assert.equal(Object.hasOwn(item, "handoffRelease"), false);
      assert.equal(Object.hasOwn(item, "handoffReleasePending"), false);
    }
    assert.ok(publicationReads >= 2);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
  assert.deepEqual(executionCalls, []);
});

test("[AC-1] [Issue #526] HTTP 与 Codex CLI 登记接手并按归属和精确提交显示证据", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-takeover-http-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const database = join(workspace, "audit.sqlite");
  const repo = "example/repo";
  const from = "a".repeat(40);
  const head = "b".repeat(40);
  const baseRevision = "c".repeat(40);
  const path = "src/allowed.mts";
  const branch = "feat/1-0123456789ab";
  const pull = { number: 22, state: "OPEN", url: `https://github.com/${repo}/pull/22`, head: from, baseName: "main", baseRevision, ci: "SUCCESS" };
  const issue = { ...candidateIssue(1), assignees: ["fixture"], pulls: [pull] };
  const claim: Claim = { ...issue, requestId: randomUUID(), account: "fixture", claimedBy: "implementer", phase: "uncertain", syncedAt: 0,
    pull: { ...pull }, target: { branch, head: from, base: "main" },
    reviewFix: { state: "failed", from },
    approval: { flowId: randomUUID(), planId: randomUUID(), version: 1, issueRevision: issueRevision(issue),
      quality: { policy: 1, flowDigest: "a".repeat(64), batchDigest: "b".repeat(64) } },
    delivery: { instructions: "原审批范围", files: [path], dependsOn: [], baseRevision } };
  const store = openActivityStore(database);
  try { assert.ok(store.checkpoint<Claim>(`github-issues:${repo}`).save(String(issue.number), claim)); }
  finally { store.close(); }

  let paths = [path, path];
  let scopeCurrent = true;
  let changeApprovalDuringRead = false;
  const tracker: DeliveryTracker = {
    repo, async read() { return structuredClone(issue); }, async candidates() { return []; },
    async account() { return "fixture"; }, async assign() { assert.fail("登记触发认领"); },
    delivery: {
      async checkout() { return assert.fail("登记触发开发"); },
      async publish() { return assert.fail("登记触发发布"); },
      async find() { return { ...pull }; },
      async takeoverPaths(target) {
        assert.deepEqual(target, { pull: pull.number, branch, base: "main", from, head });
        if (changeApprovalDuringRead) scopeCurrent = false;
        return paths;
      },
    },
  };
  const keys = { implementer: "i".repeat(32), reviewer: "r".repeat(32), second: "s".repeat(32) };
  const server = createWorkbenchServer(0, [workspace], database, { issueTracker: tracker,
    members: { implementer: keys.implementer, reviewer: keys.reviewer, additionalImplementers: { second: keys.second } },
    issueDelivery: { specs: new Map(), image: "node:22", pollMs: 60_000, timeoutMs: 1_000, conversation: true,
      reviewScopeCurrent: () => scopeCurrent },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    const memberHeader = (member: keyof typeof keys) => ["Basic", Buffer.from(`${member}:${keys[member]}`).toString("base64")].join(" ");
    async function snapshot(member: keyof typeof keys) {
      const response = await fetch(`${origin}/api/github/issues`, { headers: [["Authorization", memberHeader(member)]] });
      assert.equal(response.status, 200);
      const page = await response.json() as { items: { recoveryHistory?: {
        binding?: string; takeovers: NonNullable<Claim["takeovers"]>; reviewFixCount: number;
        evidence?: { pull: number; head: string; ciPassed?: boolean; reviewPassed?: boolean };
      } }[] };
      return page.items[0]?.recoveryHistory;
    }
    const initial = await snapshot("implementer");
    const binding = initial?.binding;
    assert.ok(binding);
    assert.deepEqual(initial?.evidence, { pull: pull.number, head: from, ciPassed: true });
    const manual = { repo, issue: issue.number, binding, kind: "manual", pull: pull.number, from };
    const post = (body: object, member: keyof typeof keys = "implementer") => fetch(`${origin}/api/github/issues/takeover`, {
      method: "POST", headers: [["Content-Type", "application/json"], ["Origin", origin], ["Authorization", memberHeader(member)]],
      body: JSON.stringify(body),
    });
    const cliPath = fileURLToPath(new URL("../../../src/workbench/demo-server.mts", import.meta.url));
    async function stream(events: readonly object[], authorization = true, changeHead?: string) {
      const env = { ...process.env };
      if (authorization) env.SOULFLOW_TAKEOVER_AUTHORIZATION = memberHeader("implementer");
      else delete env.SOULFLOW_TAKEOVER_AUTHORIZATION;
      const child = spawn(process.execPath, ["--experimental-strip-types", cliPath, "--record-codex-takeover",
        repo, String(issue.number), origin, binding as string, String(pull.number), from, "-"], {
        env, stdio: ["pipe", "ignore", "ignore"],
      });
      child.stdin.on("error", () => {});
      const closed = once(child, "close");
      if (changeHead) {
        child.stdin.write(events.slice(0, 2).map(event => JSON.stringify(event)).join("\n") + "\n");
        for (let i = 0; i < 200; i++) {
          if ((await snapshot("implementer"))?.takeovers.some(row => row.id === changeHead)) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        pull.head = head;
      }
      child.stdin.end(events.slice(changeHead ? 2 : 0).map(event => JSON.stringify(event)).join("\n"));
      const [code] = await closed;
      return code;
    }
    for (const outcome of ["completed", "failed", "interrupted"] as const) {
      const id = randomUUID();
      assert.equal(await stream([{ type: "thread.started", thread_id: id }, { type: "turn.started" },
        { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "仅用于事件流" } },
        { type: `turn.${outcome}` }]), 0);
      const record = (await snapshot("implementer"))?.takeovers.find(row => row.id === id);
      assert.equal(record?.started.verification.from, "verified");
      assert.equal(record?.ended?.outcome, outcome);
      assert.equal(record?.ended?.verification.head, "unknown");
    }
    const unfinishedId = randomUUID();
    assert.equal(await stream([{ type: "thread.started", thread_id: unfinishedId }, { type: "turn.started" }]), 1);
    const unfinished = (await snapshot("implementer"))?.takeovers.find(row => row.id === unfinishedId);
    assert.ok(unfinished);
    assert.equal(unfinished.ended, undefined);
    const count = (await snapshot("implementer"))?.takeovers.length;
    for (const events of [[{ type: "turn.started" }], [{ type: "thread.started" }],
      [{ type: "thread.started", thread_id: randomUUID() }, { type: "turn.completed" }],
      [{ type: "thread.started", thread_id: randomUUID() }, { type: "unrelated" }]]) {
      assert.equal(await stream(events), 1);
    }
    assert.equal(await stream([{ type: "thread.started", thread_id: randomUUID() }, { type: "turn.started" },
      { type: "turn.completed" }], false), 1);
    assert.equal((await snapshot("implementer"))?.takeovers.length, count);
    const wrongThread = randomUUID();
    assert.equal(await stream([{ type: "thread.started", thread_id: wrongThread }, { type: "turn.started" },
      { type: "turn.completed", thread_id: randomUUID() }]), 1);
    assert.equal((await snapshot("implementer"))?.takeovers.find(row => row.id === wrongThread)?.ended, undefined);
    const changing = randomUUID();
    assert.equal(await stream([{ type: "thread.started", thread_id: changing }, { type: "turn.started" },
      { type: "turn.completed" }], true, changing), 0);
    const received = (await snapshot("implementer"))?.takeovers.find(row => row.id === changing);
    assert.equal(received?.ended?.head, head);
    assert.deepEqual(received?.ended?.files, [path]);
    assert.equal(received?.ended?.verification.scope, "verified");
    pull.head = from;
    const id = randomUUID();
    assert.equal((await post({ ...manual, id, action: "start" }, "second")).status, 403);
    assert.equal((await post({ ...manual, id, action: "start", from: head })).status, 409);
    assert.equal((await post({ ...manual, id, action: "start" })).status, 200);
    const end = { ...manual, id, action: "end", head, outcome: "completed" };
    assert.equal((await post(end)).status, 409);
    pull.head = head;
    paths = [path, "src/outside.mts"];
    assert.equal((await post(end)).status, 409);
    paths = [path, path];
    changeApprovalDuringRead = true;
    assert.equal((await post(end)).status, 409);
    assert.equal((await snapshot("implementer"))?.takeovers.find(row => row.id === id)?.ended, undefined);
    scopeCurrent = true;
    changeApprovalDuringRead = false;
    pull.state = "MERGED";
    issue.state = "CLOSED";
    const accepted = await post(end);
    assert.equal(accepted.status, 200);
    const receipt = await accepted.json();
    assert.equal(receipt.ended.verification.scope, "verified");
    const final = await snapshot("implementer");
    assert.equal(final?.reviewFixCount, 0);
    assert.equal(final?.evidence, undefined);
    assert.equal(JSON.stringify(final).includes("仅用于事件流"), false);
    assert.equal(await snapshot("second"), undefined);
    assert.equal(await snapshot("reviewer"), undefined);
  } finally {
    const closed = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test("[AC-1] [Issue #526] 真实 Git 逐提交检查接手范围，不能漏掉中途改动后还原的文件", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-takeover-git-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=Test",
    "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  const repo = "fixture/takeover";
  const branch = "feat/1-0123456789ab";
  git("init", "-q", "--initial-branch=main");
  git("commit", "--allow-empty", "-qm", "base");
  const from = git("rev-parse", "HEAD");
  git("switch", "-qc", branch);
  await writeFile(join(root, "out.txt"), "out");
  await writeFile(join(root, "ok.txt"), "one");
  git("add", ".");
  git("commit", "-qm", "change");
  git("rm", "-q", "out.txt");
  await writeFile(join(root, "ok.txt"), "two");
  git("commit", "-qam", "restore");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/22/head", head);
  const publisher = createGitHubDelivery(repo, async () => JSON.stringify({ data: { repository: { pullRequests: { nodes: [{
    number: 22, state: "OPEN", isDraft: true, headRefOid: head, baseRefName: "main", headRepository: { nameWithOwner: repo },
    mergeCommit: null, commits: { nodes: [] },
  }] } } } }), async () => ({ ...process.env, GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(root)}.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`,
    GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
  assert.ok(publisher.takeoverPaths);
  const target = { pull: 22, branch, base: "main", from, head };
  const signal = new AbortController().signal;
  assert.deepEqual(await publisher.takeoverPaths(target, signal), ["ok.txt", "out.txt"]);
  assert.equal(await publisher.takeoverPaths({ ...target, head: from }, signal), null);
});
