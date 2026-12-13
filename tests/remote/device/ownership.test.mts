import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openActivityStore } from "../../../src/audit/store.mts";
import type { BusinessEvent } from "../../../src/workbench/business-events.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../../../src/execution/remote/handoff.mts";
import { issueRevision, type IssueDetail, type IssueTracker } from "../../../src/connections/issue-tracker.mts";
import { createCodeWorkerPool, type CodeWorkerPool } from "../../../src/execution/code-worker/pool.mts";
import { contentDigest, workerProtocolVersion, type CodeOffer, type CodeWork } from "../../../src/execution/code-worker/protocol.mts";
import { IssueVerificationUncertain } from "../../../src/execution/issue/verify.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { checkpoint, revision, files, receipt } from "../fixtures.mts";

async function verifyCodeDeviceDispatch(t: TestContext, mode: "personal" | "member") {
  const openssl = spawnSync("openssl", ["version"]);
  if ((openssl.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("生成一次性 HTTPS 测试证书需要 OpenSSL");
    return;
  }
  assert.ifError(openssl.error);
  assert.equal(openssl.status, 0);
  const workspace = await mkdtemp(join(tmpdir(), "souflow-worker-authorization-"));
  const stop = new AbortController();
  let server: ReturnType<typeof createWorkbenchServer> | undefined;
  t.after(async () => {
    stop.abort();
    try {
      if (server?.listening) {
        const closed = once(server, "workbenchClosed");
        server.close();
        await closed;
      }
    } finally { await rm(workspace, { recursive: true, force: true }); }
  });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem",
    "-days", "1", "-subj", "/CN=souflow-test", "-addext", "subjectAltName=IP:127.0.0.1"],
  { cwd: workspace, stdio: "ignore", timeout: 5000 });
  const [cert, tlsKey] = await Promise.all([readFile(join(workspace, "cert.pem"), "utf8"), readFile(join(workspace, "key.pem"), "utf8")]);
  const path = join(workspace, "audit.sqlite");
  const repo = "owner/repository";
  const digest = contentDigest("authorization fixture");
  const plan = { flowId: randomUUID(), version: 1, flowDigest: digest, batchDigest: digest };
  const issue = (number: number, owner: string): IssueDetail => ({ number, title: `Issue ${number}`, body: "Review fixture",
    url: `https://github.com/${repo}/issues/${number}`, state: "OPEN", assignees: [owner], pulls: [] });
  // 在成员模式也使用同名登录，确保是否可用旧设备由运行模式决定。
  const actor = "personal";
  const account = mode === "personal" ? "scheduler" : "alice";
  const own = issue(10, account);
  const other = issue(11, "bob");
  const issues = new Map([[own.number, own], [other.number, other]]);
  const tracker: IssueTracker = { repo, async account() { return account; }, async candidates() { return []; },
    async assign() { assert.fail("本用例使用已有认领"); },
    async read(number) { const current = issues.get(number); assert.ok(current); return current; },
  };
  const work: CodeWork = { repo, issue: own.number, issueRevision: issueRevision(own), revision, upstream: [], plan,
    files: [{ path: "src/worker.mts", sha256: digest }], instructions: "执行已批准的测试工单。", context: '{"editableFiles":[]}' };
  const database = openActivityStore(path);
  const { bundle, unowned, unlisted } = (() => {
    try {
      const handoff = createRemoteHandoff(database.checkpoint<RemoteDevice>("remote-devices"),
        database.checkpoint<RemoteJob>("remote-jobs"), 8000);
      const enrolled = mode === "personal" ? handoff.addDevice("本机代码设备", actor) : (() => {
        const pending = handoff.startPairing("Alice Mac", actor);
        assert.ok(pending.status === 201);
        return handoff.confirmPairing(pending.code, actor);
      })();
      assert.ok(enrolled.status === 201);
      const unowned = handoff.addDevice("另一个无归属设备", actor);
      assert.ok(unowned.status === 201);
      const unlisted = handoff.addDevice("未配置的代码设备", actor);
      assert.ok(unlisted.status === 201);
      const claims = database.checkpoint<Claim>(`github-issues:${repo}`);
      // 两条记录使用同一流程 ID，以便检查授权确实按 Issue 查找所有者。
      for (const [source, owner, assignee] of [[own, actor, account], [other, "bob", "bob"]] as const) {
        assert.ok(claims.save(String(source.number), { ...source, syncedAt: Date.now(), requestId: randomUUID(),
          claimedBy: owner, account: assignee, phase: "waiting", approval: { flowId: plan.flowId, planId: randomUUID(),
            version: plan.version, issueRevision: issueRevision(source) } }));
      }
      return { bundle: enrolled.bundle, unowned: unowned.bundle, unlisted: unlisted.bundle };
    } finally { database.close(); }
  })();

  const pools: CodeWorkerPool[] = [];
  const recorded: BusinessEvent[] = [];
  const memberKey = "a".repeat(64);
  const members = mode === "member"
    ? { implementer: "i".repeat(64), reviewer: "r".repeat(64), additionalImplementers: { [actor]: memberKey } }
    : undefined;
  const headers = members ? { authorization: `Basic ${Buffer.from(`${actor}:${memberKey}`).toString("base64")}` } : {};
  const codeDevices = new Set([bundle.id, unowned.id]);
  server = createWorkbenchServer(undefined, [workspace], path, {
    ...(members ? { members, memberTrackers: new Map([[actor, tracker]]) } : {}),
    remoteLan: { host: "127.0.0.1", port: 0, offlineMs: 8000, cert, key: tlsKey }, codeDevices,
    issueTracker: tracker, issueDelivery: { conversation: true, specs: new Map(), pollMs: 60_000, image: "node:22", timeoutMs: 5000 },
    // 直接提交工单给执行池，同时使用工作台的生产授权、HTTPS 入口和持久化审计。
    createWorkers(store, allowed, config, now, record, authorize) {
      assert.ok(config && record && authorize);
      const pool = createCodeWorkerPool(store, allowed, { ...config, waitMs: 250 }, now, event => {
        record(event);
        recorded.push(event);
      }, authorize);
      pools.push(pool);
      return pool;
    },
  });
  const [workers] = pools;
  assert.ok(workers);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  async function status() {
    const response = await fetch(`${origin}/api/dispatch-status`, { headers, signal: AbortSignal.timeout(3000) });
    assert.equal(response.status, 200);
    return await response.json() as { remote: { endpoint?: string }; codeWorkers: ReturnType<CodeWorkerPool["snapshot"]> };
  }
  let endpoint = (await status()).remote.endpoint;
  for (let index = 0; !endpoint && index < 20; ++index) {
    await new Promise(resolve => setTimeout(resolve, 25));
    endpoint = (await status()).remote.endpoint;
  }
  assert.ok(endpoint);
  const instance = randomUUID();
  function postWorker(route: "wait" | "receipt", value: object, device = bundle) {
    return new Promise<{ status: number | undefined; body: { offer?: CodeOffer | null } }>((resolve, reject) => {
      const body = JSON.stringify(value);
      const url = new URL(`/v1/code-workers/${device.id}/${route}`, endpoint);
      const request = httpsRequest(url, { method: "POST", ca: cert, signal: AbortSignal.timeout(3000),
        headers: { authorization: ["Bearer", device.key].join(" "), "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, response => {
        response.setEncoding("utf8");
        let text = "";
        response.on("data", chunk => { text += chunk; });
        response.on("error", reject);
        response.on("end", () => {
          try { resolve({ status: response.statusCode, body: JSON.parse(text) }); }
          catch (error) { reject(error); }
        });
      });
      request.on("error", reject);
      request.end(body);
    });
  }
  const poll = (repository = repo, device = bundle) => postWorker("wait",
    { version: workerProtocolVersion, instance, repo: repository, slots: 1, ready: true }, device);
  const receipt = (details: object) => postWorker("receipt", { instance, receipt: details });
  const started: string[] = [];
  const run = (task: CodeWork, signal = stop.signal) => workers.execute(task, signal, 5000, thread => started.push(thread), async () => {
    const current = await tracker.read(task.issue);
    if (current.state !== "OPEN" || issueRevision(current) !== task.issueRevision || current.pulls.length
      || current.assignees.length !== 1 || current.assignees[0]?.toLowerCase() !== account) {
      throw new IssueVerificationUncertain("needs-reconciliation");
    }
  });
  for (const blocked of [{ ...work, issue: other.number, issueRevision: issueRevision(other) },
    { ...work, plan: { ...plan, flowId: randomUUID() } }, { ...work, repo: "another/repository" }]) {
    const cancel = new AbortController();
    const pending = assert.rejects(run(blocked, cancel.signal), { reason: "interrupted" });
    try {
      assert.deepEqual(await poll(blocked.repo), { status: 200, body: { offer: null } });
    } finally { cancel.abort(); }
    await pending;
  }
  if (members) {
    const cancel = new AbortController();
    const pending = assert.rejects(run(work, cancel.signal), { reason: "interrupted" });
    try {
      assert.deepEqual(await poll(repo, unowned), { status: 200, body: { offer: null } });
    } finally { cancel.abort(); }
    await pending;
  }
  assert.deepEqual((await status()).codeWorkers.attempts, []);

  const first = run(work);
  void first.catch(() => undefined);
  assert.deepEqual(await poll(repo, unlisted), { status: 403, body: {} });
  const firstPoll = await poll();
  assert.equal(firstPoll.status, 200);
  const offer = firstPoll.body.offer;
  assert.ok(offer);
  assert.equal(offer.work.issue, own.number);
  const accepted = { id: offer.id, digest: offer.digest, at: Date.now() };
  assert.equal((await receipt({ ...accepted, phase: "accepted" })).status, 200);
  const firstAttempt = (await status()).codeWorkers.attempts.find(row => row.id === offer.id);
  assert.equal(firstAttempt?.state, "accepted");
  assert.equal(firstAttempt?.device, bundle.id);
  assert.equal((await receipt({ ...accepted, phase: "started", thread: "owner-session" })).status, 200);
  assert.equal((await receipt({ ...accepted, phase: "tested", output: "ok", patch: digest })).status, 200);
  assert.equal((await first).phase, "tested");

  const pending = assert.rejects(run(work), { reason: "needs-reconciliation" });
  const nextPoll = await poll();
  assert.equal(nextPoll.status, 200);
  const next = nextPoll.body.offer;
  assert.ok(next);
  assert.notEqual(next.id, offer.id);
  const cached = await fetch(`${origin}/api/github/issues`, { headers, signal: AbortSignal.timeout(3000) });
  assert.equal(cached.status, 200);
  const snapshot = await cached.json() as { items: Array<{ number: number; assignees: string[] }> };
  assert.deepEqual(snapshot.items.find(item => item.number === own.number)?.assignees, [account]);
  await t.test("AC-3 GitHub 改派后即使缓存仍是原负责人，原设备再次轮询也收不到工单内容", async () => {
    assert.deepEqual(await poll(), nextPoll);
    issues.set(own.number, { ...own, assignees: ["bob"] });
    assert.deepEqual(await poll(), { status: 200, body: { offer: null } });
  });
  const held = { id: next.id, digest: next.digest, at: Date.now() };
  assert.equal((await receipt({ ...held, phase: "accepted" })).status, 403);
  assert.equal((await receipt({ ...held, phase: "started", thread: "unexpected" })).status, 409);
  const attempt = (await status()).codeWorkers.attempts.find(row => row.id === held.id);
  assert.equal(attempt?.state, "offered");
  assert.equal(attempt?.receipt, undefined);
  assert.deepEqual(started, ["owner-session"]);
  const denied = recorded.filter(event => (event.details as { action?: string }).action === "acceptance-assignment-denied");
  assert.equal(denied.length, 1);
  const [denial] = denied;
  assert.ok(denial);
  assert.equal(denial.kind, "remote.code");
  assert.equal(denial.subject, held.id);
  assert.equal(denial.attemptId, held.id);
  assert.equal(denial.flowId, plan.flowId);
  const { at, ...details } = denial.details as { at: number; action: string; direction: string; device: string; repo: string; issue: number };
  assert.ok(at >= held.at);
  assert.deepEqual(details, { action: "acceptance-assignment-denied", direction: "from-device", device: bundle.id, repo, issue: own.number });
  stop.abort();
  await pending;
}

test("AC-3 成员工作台只向授权成员的设备派单，GitHub 改派后拒绝原受理", { timeout: 20_000 },
  t => verifyCodeDeviceDispatch(t, "member"));

test("个人调度器向已配置的无归属设备派单，设备执行与 GitHub 认领账号独立", { timeout: 20_000 },
  t => verifyCodeDeviceDispatch(t, "personal"));

test("只允许绑定设备领取，重启及断线后继续同一工单，重复回执只写一次", () => {
  const events: BusinessEvent[] = [];
  const devices = checkpoint<RemoteDevice>(events);
  const jobs = checkpoint<RemoteJob>(events);
  let time = 1000;
  const restore = () => createRemoteHandoff(devices, jobs, 10, () => time);
  let hub = restore();
  const first = hub.addDevice("第二台 Mac", "implementer");
  const other = hub.addDevice("备用 Mac", "implementer");
  assert.equal(first.status, 201);
  assert.equal(other.status, 201);
  if (first.status !== 201 || other.status !== 201) assert.fail();
  const { id, key } = first.bundle;
  const auth = `Bearer ${key}`;
  const instance = randomUUID();
  assert.equal(hub.poll(id, "Bearer invalid", { instance }).status, 401);
  assert.equal(hub.snapshot().devices[0]?.status, "pending");
  const job = hub.enqueue(id, revision, files, "implementer");
  assert.equal(job.status, 201);
  if (job.status !== 201) assert.fail();
  assert.equal(hub.enqueue(id, revision, files, "implementer").status, 409);
  assert.equal(hub.poll(other.bundle.id, `Bearer ${other.bundle.key}`, { instance }).status, 200);
  assert.equal(hub.poll(other.bundle.id, `Bearer ${other.bundle.key}`, { instance, update: {id: job.id, receipts: [receipt]} }).status, 409);
  const claimed = hub.poll(id, auth, { instance });
  assert.equal(claimed.status, 200);
  assert.deepEqual(hub.poll(id, auth, { instance }), claimed);
  assert.equal(hub.poll(id, auth, { instance: randomUUID() }).status, 409);
  const update = { instance, update: { id: job.id, receipts: [receipt] } };
  assert.equal(hub.poll(id, auth, update).status, 200);
  time += 15;
  assert.equal(hub.snapshot().devices.find(item => item.id === id)?.status, "offline");
  assert.equal(hub.snapshot().jobs[0]?.receipts.length, 1);
  hub = restore();
  assert.equal(hub.snapshot().devices.find(item => item.id === id)?.status, "offline");
  const resumed = hub.poll(id, auth, update);
  assert.deepEqual(resumed, { status: 200, task: { id: job.id, revision, files, receipts: [receipt] } });
  const finish = { instance, update: { id: job.id, receipts: [receipt, receipt] } };
  assert.deepEqual(hub.poll(id, auth, finish), { status: 200, task: null });
  assert.deepEqual(hub.poll(id, auth, finish), { status: 200, task: null });
  assert.equal(hub.snapshot().jobs[0]?.status, "ready");
  assert.deepEqual(jobs.load()[0]?.files, files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })));
  assert.ok(!JSON.stringify(events).includes(key) && !JSON.stringify(hub.snapshot()).includes(key));
  assert.deepEqual(events.filter(event => event.kind === "remote.job").map(event => (event.details as {action: string}).action),
    ["queued", "claimed", "progress", "finished"]);
});

test("AC-3 配对码过期失效，跨成员确认不消费原码，并发确认只绑定一次", async () => {
  const events: BusinessEvent[] = [];
  const devices = checkpoint<RemoteDevice>(events);
  let now = 1000;
  const hub = createRemoteHandoff(devices, checkpoint<RemoteJob>(events), 1000, () => now,
    event => { events.push(event); return true; });
  const expired = hub.startPairing("过期 Mac", "alice");
  assert.ok(expired.status === 201);
  now = expired.expiresAt;
  assert.equal(hub.confirmPairing(expired.code, "alice").status, 409);
  assert.equal(devices.load().length, 0);

  const pending = hub.startPairing("新人 Mac", "alice");
  const other = hub.startPairing("另一台 Mac", "bob");
  assert.ok(pending.status === 201 && other.status === 201);
  assert.equal(hub.confirmPairing(pending.code, "bob").status, 409);
  assert.equal(devices.load().length, 0);
  const results = await Promise.all([pending.code, pending.code].map(async code => {
    await Promise.resolve();
    return hub.confirmPairing(code, "alice");
  }));
  assert.deepEqual(results.map(result => result.status), [201, 409]);
  const [bound] = results;
  assert.ok(bound?.status === 201);
  const { id, key } = bound.bundle;
  assert.equal(hub.confirmPairing(pending.code, "alice").status, 409);
  assert.equal(hub.confirmPairing(other.code, "bob").status, 201);
  assert.deepEqual(devices.load().map(device => device.owner), ["alice", "bob"]);
  assert.equal(hub.ownsDevice(id, "alice"), true);
  assert.equal(hub.ownsDevice(id, "bob"), false);
  assert.equal(hub.revoke(id, "bob"), 404);
  assert.equal(hub.canAuthenticateCodeDevice(id, `Bearer ${key}`), true);
  assert.equal(hub.revoke(id, "alice"), 200);
  assert.equal(hub.ownsDevice(id, "alice"), false);
  assert.equal(hub.canAuthenticateCodeDevice(id, `Bearer ${key}`), false);
  assert.deepEqual(events.filter(event => event.subject === id).map(event => (event.details as { action: string }).action),
    ["pairing-started", "paired", "revoked"]);
  const audit = JSON.stringify(events);
  assert.ok(!audit.includes(pending.code) && !audit.includes(key));
});

test("AC-3 首次设备写入失败后，同一所有者可用原配对码重试且只绑定一次", () => {
  const events: BusinessEvent[] = [];
  const devices = checkpoint<RemoteDevice>(events);
  let writes = 0;
  const hub = createRemoteHandoff({
    ...devices,
    save(id, row, event) {
      if (++writes === 1) return false;
      return devices.save(id, row, event);
    },
  }, checkpoint<RemoteJob>(events), 1000, () => 1000);
  const owner = "alice";
  const pending = hub.startPairing("新人 Mac", owner);
  assert.ok(pending.status === 201);
  const { code } = pending;

  assert.equal(hub.confirmPairing(code, owner).status, 503);
  assert.equal(writes, 1);
  assert.deepEqual(devices.load(), []);

  const confirmed = hub.confirmPairing(code, owner);
  assert.ok(confirmed.status === 201);
  const saved = devices.load();
  assert.deepEqual(saved.map(({ id, owner }) => ({ id, owner })), [{ id: confirmed.bundle.id, owner }]);

  assert.equal(hub.confirmPairing(code, owner).status, 409);
  assert.equal(writes, 2);
  assert.deepEqual(devices.load(), saved);
});
