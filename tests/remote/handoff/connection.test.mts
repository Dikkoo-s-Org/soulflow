import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openActivityStore } from "../../../src/audit/store.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../../../src/execution/remote/handoff.mts";
import { issueRevision, type IssueDetail, type IssueTracker } from "../../../src/connections/issue-tracker.mts";
import { createCodeWorkerPool, type CodeWorkerPool } from "../../../src/execution/code-worker/pool.mts";
import { contentDigest, workerProtocolVersion, type CodeOffer, type CodeWork } from "../../../src/execution/code-worker/protocol.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { Claim } from "../../../src/workbench/issue/dispatch.mts";
import { remoteWorkerNetwork } from "../../../src/workbench/device/ingress.mts";
import { revision } from "../fixtures.mts";

test("局域网继续可用，共享地址仅接受本机 Tailscale IPv4", async () => {
  let queries = 0;
  const readAddress = async () => {
    queries++;
    return "100.82.12.34";
  };

  for (const host of ["127.0.0.1", "10.0.0.1", "172.31.0.1", "192.168.0.1"]) {
    assert.equal(await remoteWorkerNetwork(host, readAddress), "lan", host);
  }
  for (const host of ["0.0.0.0", "::", "100.63.255.255", "100.128.0.0", "172.32.0.1", "192.168.0.256", "localhost", "8.8.8.8"]) {
    assert.equal(await remoteWorkerNetwork(host, readAddress), undefined, host);
  }
  assert.equal(queries, 0);

  assert.equal(await remoteWorkerNetwork("100.82.12.34", readAddress), "tailscale");
  assert.equal(await remoteWorkerNetwork("100.82.12.35", readAddress), undefined);
  for (const host of ["100.64.0.1", "100.127.255.254"]) {
    assert.equal(await remoteWorkerNetwork(host, async () => host), "tailscale", host);
  }
  assert.equal(await remoteWorkerNetwork("100.82.12.34", async () => { throw Error("Tailscale 未启动"); }), undefined);
});

test("工作台启动拒绝其他共享地址及与本机地址不符的证书", { skip: process.platform === "win32" }, async t => {
  const openssl = spawnSync("openssl", ["version"]);
  if ((openssl.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("生成一次性测试证书需要 OpenSSL");
    return;
  }
  assert.ifError(openssl.error);
  assert.equal(openssl.status, 0);
  const dir = await mkdtemp(join(tmpdir(), "souflow-tailscale-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 用不同的 IP SAN 验证启动入口确实检查证书，测试后删除一次性密钥。
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "worker-key.pem",
    "-out", "worker-cert.pem", "-days", "1", "-subj", "/CN=souflow-test", "-addext", "subjectAltName=IP:127.0.0.1"],
  { cwd: dir, stdio: "ignore", timeout: 5000 });
  await writeFile(join(dir, "tailscale"), "#!/bin/sh\n[ \"$*\" = 'ip -4' ] || exit 1\nprintf '%s\\n' 100.82.12.34\n", { mode: 0o700 });
  const entry = fileURLToPath(new URL("../../../src/workbench/demo-server.mts", import.meta.url));
  for (const [host, failure] of [["100.82.12.35", /确认的本机 Tailscale IPv4/], ["100.82.12.34", /IP SAN 必须包含本机 Tailscale IPv4/]] as const) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", entry, "--codex"], {
      cwd: dir, timeout: 5000, encoding: "utf8",
      env: { PATH: dir, SOULFLOW_DEMO_PORT: "0", SOULFLOW_LAN_BIND: host, SOULFLOW_LAN_PORT: "0",
        SOULFLOW_LAN_CERT_FILE: "worker-cert.pem", SOULFLOW_LAN_KEY_FILE: "worker-key.pem" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, host);
    assert.match(result.stderr, failure);
    assert.doesNotMatch(result.stdout, /决策收件箱/);
  }
});

test("旧设备升级与个人设备派发", { timeout: 30_000 }, async t => {
  const openssl = spawnSync("openssl", ["version"]);
  if ((openssl.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("设备 HTTPS 测试需要 OpenSSL 生成一次性证书");
    return;
  }
  assert.ifError(openssl.error);
  assert.equal(openssl.status, 0);
  const workspace = await mkdtemp(join(tmpdir(), "souflow-device-upgrade-"));
  const path = join(workspace, "audit.sqlite");
  let server: ReturnType<typeof createWorkbenchServer> | undefined;
  let pool: CodeWorkerPool | undefined;
  let origin = "";
  let workerPort = 0;
  const stop = new AbortController();
  async function closeWorkbench() {
    if (!server?.listening) return;
    const closed = once(server, "workbenchClosed");
    server.close();
    await closed;
  }
  t.after(async () => {
    stop.abort();
    try { await closeWorkbench(); }
    finally { await rm(workspace, { recursive: true, force: true }); }
  });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem",
    "-days", "1", "-subj", "/CN=souflow-test", "-addext", "subjectAltName=IP:127.0.0.1"],
  { cwd: workspace, stdio: "ignore", timeout: 5000 });
  const [certificate, key] = await Promise.all([readFile(join(workspace, "cert.pem"), "utf8"), readFile(join(workspace, "key.pem"), "utf8")]);
  const members = {
    implementer: contentDigest(randomUUID()), reviewer: contentDigest(randomUUID()),
    additionalImplementers: { alice: contentDigest(randomUUID()), bob: contentDigest(randomUUID()) },
  };
  type Actor = keyof typeof members.additionalImplementers;
  type Bundle = { id: string; name: string; key: string; endpoint: string; certificate: string };
  type DeviceList = { devices: Array<{ id: string; name: string; owner: string; permitted: boolean;
    online: boolean; ready: boolean; availableSlots: number }> };
  const repo = "owner/repository";
  const digest = contentDigest("device upgrade fixture");
  const plan = { flowId: randomUUID(), version: 2, flowDigest: digest, batchDigest: digest };
  const makeIssue = (number: number, actor: Actor): IssueDetail => ({ number, title: `Issue ${number}`, body: "Review fixture",
    url: `https://github.com/${repo}/issues/${number}`, state: "OPEN", assignees: [actor], pulls: [] });
  const own = makeIssue(21, "alice");
  const other = makeIssue(22, "bob");
  const toRevoke = makeIssue(23, "alice");
  const issues = new Map([own, other, toRevoke].map(issue => [issue.number, issue]));
  const tracker: IssueTracker = { repo, async account() { return "alice"; }, async candidates() { return []; },
    async assign() { assert.fail("本用例使用已批准的工单"); },
    async read(number) { const issue = issues.get(number); assert.ok(issue); return issue; },
  };
  const store = openActivityStore(path);
  const old = (() => {
    try {
      const devices = store.checkpoint<RemoteDevice>("remote-devices");
      const handoff = createRemoteHandoff(devices, store.checkpoint<RemoteJob>("remote-jobs"), 8000);
      const result = handoff.addDevice("原来的 Mac", "alice");
      assert.ok(result.status === 201);
      assert.equal(devices.load().find(row => row.id === result.bundle.id)?.owner, undefined);
      const claims = store.checkpoint<Claim>(`github-issues:${repo}`);
      for (const issue of issues.values()) {
        const actor = issue.assignees[0];
        assert.ok(actor);
        assert.ok(claims.save(String(issue.number), { ...issue, syncedAt: Date.now(), requestId: randomUUID(),
          claimedBy: actor, account: actor, phase: "waiting", approval: { flowId: plan.flowId, planId: randomUUID(),
            version: plan.version, issueRevision: issueRevision(issue) } }));
      }
      return result.bundle;
    } finally { store.close(); }
  })();
  function oldAudit() {
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      return reader.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
        .flatMap(({ name }) => {
          const table = String(name).replaceAll('"', '""');
          return reader.prepare(`SELECT * FROM "${table}"`).all().map(row => JSON.stringify(row));
        }).filter(row => row.includes(old.id) && row.includes("remote.device") && row.includes("created"));
    } finally { reader.close(); }
  }
  const originalAudit = oldAudit();
  assert.equal(originalAudit.length, 1);

  function workbench(actor: Actor, route: string, input?: object) {
    const headers = new Headers({ Authorization: `Basic ${Buffer.from(`${actor}:${members.additionalImplementers[actor]}`).toString("base64")}` });
    const signal = AbortSignal.timeout(3000);
    if (input === undefined) return fetch(`${origin}${route}`, { headers, signal });
    headers.set("Origin", origin);
    headers.set("Content-Type", "application/json");
    return fetch(`${origin}${route}`, { method: "POST", headers, body: JSON.stringify(input), signal });
  }
  function workers() { assert.ok(pool); return pool; }
  async function startWorkbench(...allowed: string[]) {
    await closeWorkbench();
    server = createWorkbenchServer(undefined, [workspace], path, {
      members, remoteLan: { host: "127.0.0.1", port: workerPort, offlineMs: 8000, cert: certificate, key },
      codeDevices: new Set(allowed), issueTracker: tracker,
      issueDelivery: { conversation: true, specs: new Map(), pollMs: 60_000, image: "node:22", timeoutMs: 5000 },
      createWorkers(checkpoint, ids, config, now, record, authorize) {
        assert.ok(config && record && authorize);
        pool = createCodeWorkerPool(checkpoint, ids, { ...config, waitMs: 250 }, now, record, authorize);
        return pool;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = `http://127.0.0.1:${address.port}`;
    for (let index = 0; index < 20; ++index) {
      const response = await workbench("alice", "/api/dispatch-status");
      assert.equal(response.status, 200);
      const { remote } = await response.json() as { remote: { endpoint?: string } };
      if (remote.endpoint) {
        workerPort = Number(new URL(remote.endpoint).port);
        return remote.endpoint;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail("设备 HTTPS 接口未启动");
  }
  const personal = "/api/remote/personal-devices";
  async function list(actor: Actor) {
    const response = await workbench(actor, personal);
    assert.equal(response.status, 200);
    return (await response.json() as DeviceList).devices;
  }
  async function guide(actor: Actor) {
    const response = await workbench(actor, "/");
    assert.equal(response.status, 200);
    const panel = /<section id="personal-devices"[^>]*>([\s\S]*?)<\/section>/.exec(await response.text())?.[1];
    assert.ok(panel);
    assert.match(panel, /id="personal-devices-empty"[^>]*>[^<]*<\/p>\s*<ul id="personal-device-list"[^>]*><\/ul>\s*<details\b/);
    const guides = [...panel.matchAll(/<details\b[^>]*>\s*<summary>升级后找不到原设备？<\/summary>([\s\S]*?)<\/details>/g)];
    assert.equal(guides.length, 1);
    const copy = guides[0]?.[1];
    assert.ok(copy);
    return copy;
  }
  async function pair(actor: Actor, name: string) {
    const response = await workbench(actor, `${personal}/pair`, { name });
    assert.equal(response.status, 201);
    const { code } = await response.json() as { code: string };
    assert.ok(code);
    return code;
  }
  async function bind(actor: Actor, name: string) {
    const response = await workbench(actor, `${personal}/confirm`, { code: await pair(actor, name) });
    assert.equal(response.status, 201);
    const bundle = await response.json() as Bundle;
    assert.equal(bundle.name, name);
    assert.equal(bundle.certificate, certificate);
    assert.match(bundle.key, /^[a-f0-9]{64}$/);
    return bundle;
  }
  function postDevice(bundle: Bundle, route: "wait" | "receipt", value: object) {
    return new Promise<{ status: number | undefined; body: { offer?: CodeOffer | null } }>((resolve, reject) => {
      const body = JSON.stringify(value);
      const request = httpsRequest(new URL(`/v1/code-workers/${bundle.id}/${route}`, bundle.endpoint), {
        method: "POST", ca: bundle.certificate, signal: AbortSignal.timeout(3000),
        headers: { Authorization: `Bearer ${bundle.key}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
      }, response => {
        response.setEncoding("utf8");
        let data = "";
        response.on("data", chunk => { data += chunk; });
        response.on("error", reject);
        response.on("end", () => {
          try { resolve({ status: response.statusCode, body: JSON.parse(data) }); }
          catch (error) { reject(error); }
        });
      });
      request.on("error", reject);
      request.end(body);
    });
  }
  const device = (bundle: Bundle) => {
    const instance = randomUUID();
    return {
      poll: () => postDevice(bundle, "wait", { version: workerProtocolVersion, instance, repo, slots: 1, ready: true }),
      receipt: (receipt: object) => postDevice(bundle, "receipt", { instance, receipt }),
    };
  };
  const noOffer = { status: 200, body: { offer: null } };
  function execute(issue: IssueDetail, started: string[], signal = stop.signal) {
    const work: CodeWork = { repo, issue: issue.number, issueRevision: issueRevision(issue), revision, upstream: [], plan,
      files: [{ path: "src/worker.mts", sha256: digest }], instructions: "执行已批准的测试工单。", context: '{"editableFiles":[]}' };
    return workers().execute(work, signal, 5000, thread => started.push(thread), async () => {
      const current = await tracker.read(issue.number);
      assert.equal(issueRevision(current), work.issueRevision);
      assert.equal(current.state, "OPEN");
      assert.deepEqual(current.assignees, issue.assignees);
      assert.deepEqual(current.pulls, []);
    });
  }
  async function verifyNoDispatch(issue: IssueDetail, worker: ReturnType<typeof device>) {
    const cancel = new AbortController();
    const started: string[] = [];
    const before = workers().snapshot().attempts;
    const pending = assert.rejects(execute(issue, started, cancel.signal), { reason: "interrupted" });
    try {
      assert.deepEqual(await worker.poll(), noOffer);
      assert.deepEqual(workers().snapshot().attempts, before);
      assert.deepEqual(started, []);
    } finally { cancel.abort(); await pending; }
  }
  async function offerFor(worker: ReturnType<typeof device>, issue: IssueDetail) {
    const { status, body } = await worker.poll();
    assert.equal(status, 200);
    assert.ok(body.offer);
    assert.equal(body.offer.work.issue, issue.number);
    return body.offer;
  }

  const endpoint = await startWorkbench(old.id);
  const oldWorker = device({ ...old, endpoint, certificate });
  assert.deepEqual(await oldWorker.poll(), noOffer);
  let replacement: Bundle | undefined;
  await t.test("AC-1 空列表和非空列表的页面各返回一份指引，名称冲突后可继续配对", async () => {
    assert.deepEqual(await list("alice"), []);
    const copy = await guide("alice");
    assert.equal(await guide("alice"), copy);
    for (const phrase of ["缺少成员归属", "连接", "未被占用", "确认配对", "下载并妥善保管接入文件", "只将新设备 ID 交给管理员批准",
      "加载新设备许可", "重启连接器", "在线", "Codex 就绪", "空闲执行位"]) assert.ok(copy.includes(phrase));
    const conflict = () => pair("alice", old.name).then(code => workbench("alice", `${personal}/confirm`, { code }));
    assert.equal((await conflict()).status, 409);
    replacement = await bind("alice", "升级后的 Mac");
    assert.deepEqual((await list("alice")).map(row => row.id), [replacement.id]);
    assert.equal(await guide("alice"), copy);
    assert.equal(await guide("alice"), copy);
    assert.equal((await conflict()).status, 409);
    await pair("alice", "备用 Mac");
  });
  assert.ok(replacement);
  const fresh = replacement;
  await t.test("AC-3 两名成员的接口各自只列本人设备，页面指引使用相同通用说明", async () => {
    const bob = await bind("bob", "Bob 的 Mac");
    for (const [actor, bundle] of [["alice", fresh], ["bob", bob], ["alice", fresh]] as const) {
      assert.deepEqual((await list(actor)).map(({ id, name, owner }) => ({ id, name, owner })),
        [{ id: bundle.id, name: bundle.name, owner: actor }]);
    }
    const copy = await guide("alice");
    assert.equal(await guide("bob"), copy);
    assert.doesNotMatch(copy, /<\s*(a|button|form)\b/);
    for (const bundle of [old, fresh, bob]) {
      for (const value of [bundle.name, bundle.id, bundle.key]) assert.ok(!copy.includes(value));
    }
  });
  await t.test("AC-2 工作台重启后旧设备保留名单和审计，在线且有空位时仍无派发尝试", async () => {
    assert.equal(await startWorkbench(old.id), endpoint);
    assert.deepEqual(oldAudit(), originalAudit);
    assert.equal(workers().permits(old.id), true);
    assert.deepEqual(await oldWorker.poll(), noOffer);
    const presence = workers().snapshot().devices.find(row => row.id === old.id);
    assert.ok(presence?.online && presence.ready);
    assert.ok(presence.slots > presence.count);
    assert.ok((await list("alice")).every(row => row.id !== old.id));
    await verifyNoDispatch(own, oldWorker);
    await closeWorkbench();
    const persisted = openActivityStore(path);
    try {
      const record = persisted.checkpoint<RemoteDevice>("remote-devices").load().find(row => row.id === old.id);
      assert.ok(record);
      assert.equal(Object.hasOwn(record, "owner"), false);
    } finally { persisted.close(); }
  });
  const upgradedWorker = device(fresh);
  await t.test("AC-4 本人重新配对后需要单独许可，重连只领取本人的获准工单", async () => {
    assert.notEqual(fresh.id, old.id);
    assert.equal(fresh.endpoint, endpoint);
    assert.equal(await startWorkbench(old.id), fresh.endpoint);
    const entry = (await list("alice")).find(row => row.id === fresh.id);
    assert.ok(entry);
    assert.equal(entry.owner, "alice");
    assert.equal(entry.permitted, false);
    const denied = await upgradedWorker.poll();
    assert.ok(denied.status === 401 || denied.status === 403 || denied.status === 404);
    assert.equal(denied.body.offer == null, true);
    assert.equal(await startWorkbench(old.id, fresh.id), fresh.endpoint);
    assert.equal(workers().permits(old.id), true);
    assert.equal(workers().permits(fresh.id), true);
    assert.deepEqual(await upgradedWorker.poll(), noOffer);
    const connected = (await list("alice")).find(row => row.id === fresh.id);
    assert.ok(connected?.online && connected.ready && connected.permitted);
    assert.equal(connected.availableSlots, 1);
    await verifyNoDispatch(other, upgradedWorker);
    const started: string[] = [];
    const pending = execute(own, started);
    void pending.catch(() => undefined);
    const offer = await offerFor(upgradedWorker, own);
    const base = { id: offer.id, digest: offer.digest, at: Date.now() };
    assert.equal((await upgradedWorker.receipt({ ...base, phase: "accepted" })).status, 200);
    const attempt = workers().snapshot().attempts.find(row => row.id === offer.id);
    assert.equal(attempt?.device, fresh.id);
    assert.equal(attempt?.state, "accepted");
    assert.equal((await upgradedWorker.receipt({ ...base, phase: "started", thread: "upgraded-session" })).status, 200);
    assert.equal((await upgradedWorker.receipt({ ...base, phase: "tested", output: "ok", patch: digest })).status, 200);
    assert.equal((await pending).phase, "tested");
    assert.deepEqual(started, ["upgraded-session"]);
    assert.deepEqual(oldAudit(), originalAudit);
  });
  await t.test("AC-5 本人撤销设备后，原 HTTPS 凭据无法补交已派发工单的受理回执", async () => {
    const cancel = new AbortController();
    const started: string[] = [];
    const pending = assert.rejects(execute(toRevoke, started, cancel.signal));
    try {
      assert.equal(workers().permits(fresh.id), true);
      const offer = await offerFor(upgradedWorker, toRevoke);
      const attempt = () => workers().snapshot().attempts.find(row => row.id === offer.id);
      assert.equal(attempt()?.device, fresh.id);
      assert.equal(attempt()?.state, "offered");
      assert.equal(attempt()?.receipt, undefined);
      assert.equal((await workbench("alice", `${personal}/${fresh.id}/revoke`, {})).status, 200);
      assert.equal(workers().permits(fresh.id), true);
      assert.ok((await list("alice")).every(row => row.id !== fresh.id));
      const response = await upgradedWorker.receipt({ id: offer.id, digest: offer.digest, at: Date.now(), phase: "accepted" });
      assert.ok(response.status === 401 || response.status === 403);
      assert.equal(attempt()?.device, fresh.id);
      assert.equal(attempt()?.receipt, undefined);
      assert.deepEqual(started, []);
    } finally { cancel.abort(); await pending; }
  });
});
