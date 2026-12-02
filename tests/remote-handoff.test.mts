import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defaultAuditThresholds, openActivityStore, type BusinessEvent, type Checkpoint } from "../src/audit/activity-store.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../src/execution/remote-handoff.mts";
import { issueRevision, type IssueDetail, type IssueTracker } from "../src/connections/issue-tracker.mts";
import { createCodeWorkerPool, type CodeWorkerPool } from "../src/execution/code-worker-pool.mts";
import { contentDigest, workerProtocolVersion, type CodeOffer, type CodeWork } from "../src/execution/code-worker-protocol.mts";
import { IssueVerificationUncertain } from "../src/execution/issue-verification.mts";
import { createWorkbenchServer } from "../src/workbench/demo-server.mts";
import type { Claim } from "../src/workbench/issue-dispatch.mts";
import { readRemoteFiles, remoteWorkerNetwork } from "../src/workbench/remote-worker-ingress.mts";

function checkpoint<T extends object>(events: BusinessEvent[]): Checkpoint<T> {
  const saved = new Map<string, T>();
  return {
    load: () => Array.from(saved.values(), row => structuredClone(row)),
    save(id, row, event) {
      if (event) events.push(structuredClone(event));
      saved.set(id, structuredClone(row));
      return true;
    },
  };
}

const revision = "a".repeat(40);
const text = "# 标题\n";
const sha256 = createHash("sha256").update(text).digest("hex");
const bytes = Buffer.byteLength(text);
const files = ["docs/one.md", "docs/two.md"].map(path => ({ path, text, sha256, bytes }));
const receipt = { sha256, bytes, headings: 1 };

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
  const entry = fileURLToPath(new URL("../src/workbench/demo-server.mts", import.meta.url));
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

test("AC-3 工作台只向本人设备派单，GitHub 改派尚未同步时拒绝原 HTTPS 受理回执", { timeout: 20_000 }, async t => {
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
  const own = issue(10, "alice");
  const other = issue(11, "bob");
  const issues = new Map([[own.number, own], [other.number, other]]);
  const tracker: IssueTracker = { repo, async account() { return "alice"; }, async candidates() { return []; },
    async assign() { assert.fail("本用例使用已有认领"); },
    async read(number) { const current = issues.get(number); assert.ok(current); return current; },
  };
  const work: CodeWork = { repo, issue: own.number, issueRevision: issueRevision(own), revision, upstream: [], plan,
    files: [{ path: "src/worker.mts", sha256: digest }], instructions: "执行已批准的测试工单。", context: '{"editableFiles":[]}' };
  const database = openActivityStore(path);
  const bundle = (() => {
    try {
      const handoff = createRemoteHandoff(database.checkpoint<RemoteDevice>("remote-devices"),
        database.checkpoint<RemoteJob>("remote-jobs"), 8000);
      const pending = handoff.startPairing("Alice Mac", "alice");
      assert.ok(pending.status === 201);
      const enrolled = handoff.confirmPairing(pending.code, "alice");
      assert.ok(enrolled.status === 201);
      const claims = database.checkpoint<Claim>(`github-issues:${repo}`);
      // 两条记录使用同一流程 ID，以便检查授权确实按 Issue 查找所有者。
      for (const [source, owner] of [[own, "alice"], [other, "bob"]] as const) {
        assert.ok(claims.save(String(source.number), { ...source, syncedAt: Date.now(), requestId: randomUUID(),
          claimedBy: owner, account: owner, phase: "waiting", approval: { flowId: plan.flowId, planId: randomUUID(),
            version: plan.version, issueRevision: issueRevision(source) } }));
      }
      return enrolled.bundle;
    } finally { database.close(); }
  })();

  const pools: CodeWorkerPool[] = [];
  const recorded: BusinessEvent[] = [];
  server = createWorkbenchServer(undefined, [workspace], path, {
    remoteLan: { host: "127.0.0.1", port: 0, offlineMs: 8000, cert, key: tlsKey }, codeDevices: new Set([bundle.id]),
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
    const response = await fetch(`${origin}/api/dispatch-status`, { signal: AbortSignal.timeout(3000) });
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
  const workerBase = new URL(`/v1/code-workers/${bundle.id}/`, endpoint);
  function postWorker(route: "wait" | "receipt", value: object) {
    return new Promise<{ status: number | undefined; body: { offer?: CodeOffer | null } }>((resolve, reject) => {
      const body = JSON.stringify(value);
      const request = httpsRequest(new URL(route, workerBase), { method: "POST", ca: cert, signal: AbortSignal.timeout(3000),
        headers: { authorization: ["Bearer", bundle.key].join(" "), "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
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
  const poll = (repository = repo) => postWorker("wait", { version: workerProtocolVersion, instance, repo: repository, slots: 1, ready: true });
  const receipt = (details: object) => postWorker("receipt", { instance, receipt: details });
  const started: string[] = [];
  const run = (task: CodeWork, signal = stop.signal) => workers.execute(task, signal, 5000, thread => started.push(thread), async () => {
    const current = await tracker.read(task.issue);
    if (current.state !== "OPEN" || issueRevision(current) !== task.issueRevision || current.pulls.length
      || current.assignees.length !== 1 || current.assignees[0]?.toLowerCase() !== "alice") {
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
  assert.deepEqual((await status()).codeWorkers.attempts, []);

  const first = run(work);
  void first.catch(() => undefined);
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
  const cached = await fetch(`${origin}/api/github/issues`, { signal: AbortSignal.timeout(3000) });
  assert.equal(cached.status, 200);
  const snapshot = await cached.json() as { items: Array<{ number: number; assignees: string[] }> };
  assert.deepEqual(snapshot.items.find(item => item.number === own.number)?.assignees, ["alice"]);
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
});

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
  assert.ok(jobs.load()[0]?.files.every(file => file.text === undefined));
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

test("AC-3 个人设备页在身份失效时清理配对和下载凭据", async t => {
  for (const [label, invalidResponse] of [
    ["列表返回 403 后，迟到的确认回执无法生成下载链接", () => Response.json({}, { status: 403 })],
    ["列表返回其他成员后，迟到的确认回执无法生成下载链接", () => Response.json({ identity: "Bob", devices: [] })],
    ["AC-3 列表身份变更后清空上一成员的设备行和已生成的下载链接", "member-switch"],
    ["操作返回 401 时立即撤销已有下载链接，即使列表请求仍在等待", 401],
    ["AC-3 确认连接返回 403 时立即撤销已有下载链接并隐藏确认按钮，即使列表请求仍在等待", 403],
  ] as const) {
    await t.test(label, async t => {
      class DeviceElement extends EventTarget {
        children: Array<DeviceElement | string> = [];
        dataset: Record<string, string> = {};
        hidden = false;
        disabled = false;
        value = "";
        readonly tag: string;
        textContent: string;

        constructor(tag = "", textContent = "") {
          super();
          this.tag = tag;
          this.textContent = textContent;
        }
        append(...children: Array<DeviceElement | string>) { this.children.push(...children); }
        replaceChildren(...children: Array<DeviceElement | string>) { this.children = children; }
        querySelector(tag: string) { return this.children.find(child => child instanceof DeviceElement && child.tag === tag); }
        contains() { return false; }
        setAttribute() {}
        focus() {}
        reset() {}
      }

      const section = new DeviceElement();
      const identity = new DeviceElement("p", "Alice");
      const elements = new Map([
        ["#personal-home", new DeviceElement()], ["#personal-devices", section], ["#personal-identity", identity],
        ["#personal-device-list", new DeviceElement()], ["#personal-devices-empty", new DeviceElement()],
      ]);
      const fallback = new DeviceElement();
      for (const [key, value] of Object.entries({
        document: { querySelector: (selector: string) => elements.get(selector) ?? fallback },
        MutationObserver: class { observe() {} },
      })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => {
          if (previous) Object.defineProperty(globalThis, key, previous);
          else Reflect.deleteProperty(globalThis, key);
        });
      }
      t.mock.timers.enable({ apis: ["setInterval"] });
      const createDownload = t.mock.method(URL, "createObjectURL", () => "blob:device-test");
      const revokeDownload = t.mock.method(URL, "revokeObjectURL", (_url: string) => {});
      const previousDevice = { id: randomUUID(), name: "Alice 的 Mac", owner: "alice",
        permitted: true, online: true, ready: true, slots: 1, availableSlots: 1 };
      let listResponse: () => Response | Promise<Response> = () => Response.json({ identity: "Alice",
        devices: invalidResponse === "member-switch" ? [previousDevice] : [] });
      let listSignal: AbortSignal | null | undefined;
      let confirmSignal: AbortSignal | null | undefined;
      let finishConfirmation!: (response: Response) => void;
      const confirmation = new Promise<Response>(resolve => { finishConfirmation = resolve; });
      let confirmResponse: () => Response | Promise<Response> = () => confirmation;
      const path = "/api/remote/personal-devices";
      t.mock.method(globalThis, "fetch", async (input: unknown, options?: RequestInit) => {
        if (input === path) {
          listSignal = options?.signal;
          return listResponse();
        }
        if (input === `${path}/pair`) return Response.json({ code: "pairing-fixture" }, { status: 201 });
        assert.equal(input, `${path}/confirm`);
        confirmSignal = options?.signal;
        // 模拟取消请求后，已经在途的成功回执仍被交付。
        return confirmResponse();
      });
      const flush = () => new Promise<void>(resolve => setImmediate(resolve));
      const { createRemoteWorkers } = await import(new URL("../src/workbench/public/remote-workers.mjs", import.meta.url).href);
      createRemoteWorkers((tag: string, _className?: string, text?: string) => new DeviceElement(tag, text));
      await flush();

      const [form, confirm, feedback, result] = section.children;
      assert.ok(form instanceof DeviceElement && confirm instanceof DeviceElement && feedback instanceof DeviceElement
        && result instanceof DeviceElement);
      const [nameLabel] = form.children;
      assert.ok(nameLabel instanceof DeviceElement);
      const name = nameLabel.querySelector("input");
      assert.ok(name instanceof DeviceElement);
      assert.equal(form.hidden, false);
      const pair = async (deviceName: string) => {
        name.value = deviceName;
        form.dispatchEvent(new Event("submit", { cancelable: true }));
        await flush();
        assert.equal(confirm.hidden, false);
      };
      await pair("新人 Mac");

      if (typeof invalidResponse !== "function") {
        let finishList!: (response: Response) => void;
        const pendingList = new Promise<Response>(resolve => { finishList = resolve; });
        listResponse = () => pendingList;
        confirm.dispatchEvent(new Event("click"));
        finishConfirmation(Response.json({ id: randomUUID(), key: "a".repeat(64), endpoint: "https://127.0.0.1:4717" }, { status: 201 }));
        await flush();
        assert.ok(result.querySelector("a"));
        assert.equal(createDownload.mock.callCount(), 1);
        const pendingListSignal = listSignal;
        assert.ok(pendingListSignal);
        assert.equal(pendingListSignal.aborted, false);

        if (invalidResponse === "member-switch") {
          const list = elements.get("#personal-device-list");
          assert.ok(list);
          assert.equal(list.children.length, 1);
          finishList(Response.json({ identity: "Bob", devices: [] }));
          await flush();
          assert.equal(list.children.length, 0);
          assert.equal(form.hidden, true);
          assert.equal(result.querySelector("a"), undefined);
          assert.deepEqual(revokeDownload.mock.calls.map(call => call.arguments), [["blob:device-test"]]);
          return;
        }

        await pair("备用 Mac");
        confirmResponse = () => invalidResponse === 403
          ? Response.json({ error: "请以工作台成员身份登录。" }, { status: 403 })
          : new Response(null, { status: 401 });
        confirm.dispatchEvent(new Event("click"));
        await flush();
        assert.equal(identity.textContent, "Alice");
        assert.equal(form.hidden, true);
        assert.equal(confirm.hidden, true);
        assert.equal(feedback.textContent, "成员登录已失效，请重新登录。");
        assert.equal(result.querySelector("a"), undefined);
        assert.deepEqual(revokeDownload.mock.calls.map(call => call.arguments), [["blob:device-test"]]);
        assert.equal(pendingListSignal.aborted, true);

        finishList(Response.json({ identity: "Alice", devices: [] }));
        await flush();
        assert.equal(form.hidden, true);
        assert.equal(result.querySelector("a"), undefined);
        return;
      }

      confirm.dispatchEvent(new Event("click"));
      assert.ok(confirmSignal);

      listResponse = invalidResponse;
      t.mock.timers.tick(1500);
      await flush();
      assert.equal(identity.textContent, "Alice");
      assert.equal(form.hidden, true);
      assert.equal(confirm.hidden, true);
      assert.equal(result.querySelector("a"), undefined);

      finishConfirmation(Response.json({ id: randomUUID(), key: "a".repeat(64), endpoint: "https://127.0.0.1:4717" }, { status: 201 }));
      await flush();
      assert.equal(result.querySelector("a"), undefined);
      assert.equal(createDownload.mock.callCount(), 0);
      assert.equal(confirmSignal.aborted, true);
    });
  }
});

test("AC-5 设备管理区在成员切换、登录失效或收回管理权时作废接入结果", async t => {
  for (const reason of ["切换成员", "登录失效", "收回管理权", "换人后迟到拒绝", 401, 403]) {
    await t.test(typeof reason === "number" ? `POST 返回 ${reason}` : reason, async t => {
      class ManagementElement extends EventTarget {
        children: Array<ManagementElement | string> = [];
        dataset: Record<string, string> = {};
        hidden = false;
        disabled = false;
        value = "";
        readonly tag: string;
        textContent: string;

        constructor(tag = "", textContent = "") {
          super();
          this.tag = tag;
          this.textContent = textContent;
        }

        append(...children: Array<ManagementElement | string>) { this.children.push(...children); }
        replaceChildren(...children: Array<ManagementElement | string>) { this.children = children; }
        querySelector(tag: string) { return this.children.find(child => child instanceof ManagementElement && child.tag === tag); }
        reset() {}
      }

      const enrolButton = new ManagementElement("button");
      const enqueueButton = new ManagementElement("button");
      const enrol = new ManagementElement("form");
      const enqueue = new ManagementElement("form");
      enrol.append(enrolButton);
      enqueue.append(enqueueButton);
      const section = new ManagementElement();
      const selector = new ManagementElement();
      const result = new ManagementElement();
      const feedback = new ManagementElement();
      const devices = new ManagementElement();
      const elements = new Map([
        ["#remote-workers", section], ["#remote-enrol", enrol], ["#remote-enqueue", enqueue],
        ["#remote-device", selector], ["#remote-enrol-result", result], ["#remote-feedback", feedback], ["#remote-devices", devices],
      ]);
      for (const [key, value] of Object.entries({
        document: { querySelector: (selector: string) => elements.get(selector) ?? null },
        FormData: class extends FormData {
          constructor() {
            super();
            this.set("name", "测试 Mac");
            this.set("device", "managed-device");
            this.set("paths", "docs/one.md");
          }
        },
      })) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => {
          if (previous) Object.defineProperty(globalThis, key, previous);
          else Reflect.deleteProperty(globalThis, key);
        });
      }

      let downloads = 0;
      const createDownload = t.mock.method(URL, "createObjectURL", (_blob: Blob) => `blob:managed-device-${++downloads}`);
      const revokeDownload = t.mock.method(URL, "revokeObjectURL", (_url: string) => {});
      const requests: Array<{ signal: AbortSignal | null | undefined; finish: (response: Response) => void }> = [];
      const fetchMock = t.mock.method(globalThis, "fetch", (input: unknown, options?: RequestInit) => {
        assert.equal(input, "/api/remote/devices");
        assert.equal(options?.method, "POST");
        return new Promise<Response>(finish => { requests.push({ signal: options?.signal, finish }); });
      });
      const flush = () => new Promise<void>(resolve => setImmediate(resolve));
      const { createRemoteWorkers } = await import(new URL("../src/workbench/public/remote-workers.mjs", import.meta.url).href);
      const update = createRemoteWorkers((tag: string, _className?: string, text?: string) => new ManagementElement(tag, text));
      const data = { canManage: true, devices: [{ id: "managed-device", name: "测试 Mac", status: "online" }] };
      const submit = (form = enrol) => form.dispatchEvent(new Event("submit", { cancelable: true }));
      const success = (host: string) => Response.json({ id: randomUUID(), endpoint: `https://${host}.example.invalid` }, { status: 201 });
      function assertCleared() {
        assert.deepEqual(result.children, []);
        assert.equal(result.dataset.file, undefined);
        assert.equal(feedback.textContent, "");
        assert.deepEqual(revokeDownload.mock.calls.map(call => call.arguments), [["blob:managed-device-1"]]);
      }

      update(data);
      submit();
      const [initial] = requests;
      assert.ok(initial);
      initial.finish(success("old"));
      await flush();
      assert.ok(result.querySelector("a"));
      assert.equal(result.dataset.file, "blob:managed-device-1");
      assert.equal(createDownload.mock.callCount(), 1);

      submit();
      const held = requests[1];
      assert.ok(held?.signal);
      assert.equal(enrolButton.disabled, true);
      const status = typeof reason === "number" ? reason : undefined;
      if (status !== undefined) {
        held.finish(new Response(null, { status }));
        await flush();
      } else if (reason === "收回管理权") update({ ...data, canManage: false });
      else update.invalidate();
      assertCleared();
      assert.equal(held.signal.aborted, true);
      assert.equal(enrolButton.disabled, false);
      assert.equal(enrol.hidden, true);
      assert.equal(enqueue.hidden, true);
      assert.equal(section.hidden, reason !== "收回管理权");
      const [deviceRow] = devices.children;
      assert.equal(deviceRow instanceof ManagementElement && !!deviceRow.querySelector("button"), false);
      submit();
      submit(enqueue);
      assert.equal(requests.length, 2);
      if (status !== undefined) {
        assert.equal(fetchMock.mock.callCount(), 2);
        return;
      }

      if (reason === "换人后迟到拒绝") {
        update(data);
        submit();
        const current = requests[2];
        assert.ok(current);
        current.finish(success("current"));
        await flush();
        const file = result.dataset.file;
        assert.equal(file, "blob:managed-device-2");
        held.finish(new Response(null, { status: 403 }));
        await flush();
        assert.equal(result.dataset.file, file);
        assert.equal(revokeDownload.mock.callCount(), 1);
        assert.equal(enrol.hidden, false);
        return;
      }
      if (reason === "切换成员") {
        update(data);
        submit();
      }
      held.finish(success("late"));
      await flush();
      assertCleared();
      assert.equal(createDownload.mock.callCount(), 1);

      if (reason === "切换成员") {
        const current = requests[2];
        assert.ok(current);
        assert.equal(enrolButton.disabled, true);
        current.finish(Response.json({ error: "当前设备暂时无法接入。" }, { status: 503 }));
        await flush();
        assert.equal(feedback.textContent, "当前设备暂时无法接入。");
        assert.equal(enrolButton.disabled, false);
        submit();
        const retry = requests[3];
        assert.ok(retry);
        retry.finish(success("current"));
        await flush();
        assert.equal(feedback.textContent, "");
        assert.equal(result.dataset.file, "blob:managed-device-2");
        assert.ok(result.children.some(child => child instanceof ManagementElement && child.textContent.includes("current.example.invalid")));
        update.invalidate();
        assert.equal(revokeDownload.mock.callCount(), 2);
      }
    });
  }
});

test("撤销设备后旧设备凭据无法继续领取或回传", () => {
  const events: BusinessEvent[] = [];
  const hub = createRemoteHandoff(checkpoint<RemoteDevice>(events), checkpoint<RemoteJob>(events), 1000);
  const created = hub.addDevice("test-device", "implementer");
  if (created.status !== 201) assert.fail();
  const { id, key } = created.bundle;
  const instance = randomUUID();
  assert.equal(hub.enqueue(id, revision, files, "implementer").status, 201);
  assert.equal(hub.poll(id, `Bearer ${key}`, { instance }).status, 200);
  assert.equal(hub.revoke(id, "implementer"), 200);
  assert.equal(hub.poll(id, `Bearer ${key}`, { instance }).status, 401);
  assert.equal(hub.enqueue(id, revision, files, "implementer").status, 404);
  assert.equal(hub.snapshot().jobs[0]?.status, "revoked");
});

test("历史过多时保留离线工单，重连完成后排在历史首位", () => {
  const events: BusinessEvent[] = [];
  let time = 0;
  const hub = createRemoteHandoff(checkpoint<RemoteDevice>(events), checkpoint<RemoteJob>(events), 10, () => time);
  const first = hub.addDevice("first", "implementer");
  const other = hub.addDevice("other", "implementer");
  if (first.status !== 201 || other.status !== 201) assert.fail();
  const worker = ({ id, key }: typeof first.bundle) => {
    const instance = randomUUID();
    return {
      enqueue: () => hub.enqueue(id, revision, files, "implementer"),
      poll: (update?: { id: string; receipts: typeof receipt[] }) => hub.poll(id, `Bearer ${key}`, { instance, update }),
    };
  };
  const slow = worker(first.bundle);
  const busy = worker(other.bundle);
  const job = slow.enqueue();
  if (job.status !== 201) assert.fail();
  assert.equal(slow.poll().status, 200);
  assert.equal(slow.poll({ id: job.id, receipts: [receipt] }).status, 200);
  for (let index = 0; index < 25; ++index) {
    ++time;
    const item = busy.enqueue();
    if (item.status !== 201) assert.fail();
    assert.equal(busy.poll().status, 200);
    assert.equal(busy.poll({ id: item.id, receipts: [receipt, receipt] }).status, 200);
  }
  const offline = hub.snapshot();
  assert.equal(offline.devices.find(device => device.id === first.bundle.id)?.status, "offline");
  assert.equal(offline.jobs.length, 25);
  assert.equal(offline.jobs[0]?.id, job.id);
  assert.equal(offline.jobs[0]?.receipts.length, 1);
  ++time;
  assert.equal(slow.poll({ id: job.id, receipts: [receipt, receipt] }).status, 200);
  const history = hub.snapshot().jobs;
  assert.equal(history.length, 24);
  assert.equal(history[0]?.id, job.id);
  assert.equal(history[0]?.status, "ready");
});

test("SQLite 审计关联设备心跳与工单回执，拒绝错误身份并去重", async t => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-remote-audit-"));
  const path = join(directory, "audit.sqlite");
  let time = Date.now();
  const audit = openActivityStore(path, () => time, defaultAuditThresholds);
  const reader = new DatabaseSync(path, { readOnly: true });
  t.after(async () => {
    reader.close();
    audit.close();
    await rm(directory, { recursive: true, force: true });
  });
  const deviceStore = audit.checkpoint<RemoteDevice>("remote-devices");
  let deviceSaves = 0;
  let remainingFailures = 0;
  const hub = createRemoteHandoff({
    ...deviceStore,
    save(id, row, event) {
      ++deviceSaves;
      // 仅让携带本次通信时间的写入失败，以便发现提前写入的重连审计。
      if (remainingFailures > 0 && row.lastSeen === time) {
        --remainingFailures;
        return false;
      }
      return deviceStore.save(id, row, event);
    },
  }, audit.checkpoint<RemoteJob>("remote-jobs"), 10, () => time);
  const created = hub.addDevice("audit-device", "implementer");
  if (created.status !== 201) assert.fail();
  const { id, key } = created.bundle;
  const instance = randomUUID();
  const rawMessage = "private-remote-audit-message";
  const body = "# private-remote-audit-document\n";
  const proof = { sha256: createHash("sha256").update(body).digest("hex"), bytes: Buffer.byteLength(body), headings: 1 };
  const shippedFiles = files.map(file => ({ path: file.path, text: body, sha256: proof.sha256, bytes: proof.bytes }));
  const poll = (identity: string, update?: { id: string; receipts: typeof proof[] }) =>
    hub.poll(id, `Bearer ${key}`, { instance: identity, message: rawMessage, update });

  // 读取 SQLite 行的所有列，按业务事件类型筛出记录，避开需要续传文件正文的工单快照。
  const tables = reader.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
  const auditRows = () => tables.flatMap(({ name }) => {
    const table = String(name).replaceAll('"', '""');
    return reader.prepare(`SELECT * FROM "${table}"`).all().map(row => JSON.stringify(row, (_key, value: unknown) => {
      if (typeof value === "string" && value.startsWith("{")) return JSON.parse(value) as unknown;
      return value;
    }));
  }).filter(row => row.includes('"remote.device"') || row.includes('"remote.job"'));
  const event = (kind: string, action: string, subject: string) => auditRows().filter(row =>
    [kind, action, subject].every(value => row.includes(JSON.stringify(value))));
  function metadata(row: string | undefined, expected: Record<string, string | number>) {
    assert.ok(row);
    for (const [field, value] of Object.entries(expected)) {
      assert.ok(row.includes(`${JSON.stringify(field)}:${JSON.stringify(value)}`), `缺少审计字段 ${field}`);
    }
  }

  assert.deepEqual(poll(instance), { status: 200, task: null });
  const connections = event("remote.device", "connected", id);
  assert.equal(connections.length, 1);
  metadata(connections[0], { direction: "from-device", at: time });
  const heartbeat = () => event("remote.device", "heartbeat", id);
  assert.equal(heartbeat().length, 0);
  const heartbeatAt = ++time;
  assert.equal(poll(instance).status, 200);
  assert.equal(heartbeat().length, 1);
  metadata(heartbeat()[0], { direction: "from-device", at: heartbeatAt });
  ++time;
  assert.equal(poll(instance).status, 200);
  assert.equal(heartbeat().length, 1);
  assert.equal(hub.snapshot().devices.find(device => device.id === id)?.lastSeen, time);

  const job = hub.enqueue(id, revision, shippedFiles, "implementer");
  if (job.status !== 201) assert.fail();
  const claimedAt = ++time;
  assert.equal(poll(instance).status, 200);
  const claims = event("remote.job", "claimed", job.id);
  assert.equal(claims.length, 1);
  metadata(claims[0], { deviceId: id, direction: "to-device", at: claimedAt, received: 0 });
  const updates = () => auditRows().filter(row => ["remote.job", "from-device", job.id].every(value => row.includes(JSON.stringify(value))));
  assert.equal(updates().length, 0);
  const first = { id: job.id, receipts: [proof], message: rawMessage };
  ++time;
  assert.equal(poll(randomUUID(), first).status, 409);
  assert.equal(updates().length, 0);
  assert.equal(hub.snapshot().devices.find(device => device.id === id)?.lastSeen, claimedAt);
  assert.equal(poll(instance, first).status, 200);
  assert.equal(updates().length, 1);
  metadata(event("remote.job", "progress", job.id)[0], { deviceId: id, direction: "from-device", at: time, received: 1 });
  assert.equal(hub.snapshot().devices.find(device => device.id === id)?.lastSeen, time);
  ++time;
  assert.equal(poll(instance, first).status, 200);
  assert.equal(updates().length, 1);

  const finish = { id: job.id, receipts: [proof, proof], message: rawMessage };
  ++time;
  const results = await Promise.all([first, finish].map(() => Promise.resolve().then(() => poll(instance, finish))));
  assert.deepEqual(results, [{ status: 200, task: null }, { status: 200, task: null }]);
  assert.equal(updates().length, 2);
  metadata(event("remote.job", "finished", job.id)[0], { deviceId: id, direction: "from-device", at: time, received: 2 });
  const deviceState = () => hub.snapshot().devices.find(device => device.id === id);
  const savedDevice = () => deviceStore.load().find(device => device.id === id);
  const reconnected = () => event("remote.device", "reconnected", id);
  const previous = savedDevice();
  assert.equal(previous?.instance, instance);
  assert.equal(previous?.lastSeen, time);
  time += 11;
  const offline = deviceState();
  assert.equal(offline?.status, "offline");
  assert.equal(offline?.lastSeen, previous?.lastSeen);
  assert.equal(reconnected().length, 0);

  remainingFailures = 2;
  const savesBeforeReconnect = deviceSaves;
  for (let attempt = 1; attempt <= 2; ++attempt) {
    assert.deepEqual(poll(instance), { status: 503 });
    assert.deepEqual(deviceState(), offline);
    assert.deepEqual(savedDevice(), previous);
    assert.equal(reconnected().length, 0);
    assert.equal(deviceSaves, savesBeforeReconnect + attempt);
    ++time;
  }

  assert.deepEqual(poll(instance), { status: 200, task: null });
  assert.equal(deviceSaves, savesBeforeReconnect + 3);
  assert.deepEqual(deviceState(), { ...offline, status: "online", lastSeen: time });
  assert.deepEqual(savedDevice(), { ...previous, instance, lastSeen: time });
  assert.equal(reconnected().length, 1);
  metadata(reconnected()[0], { direction: "from-device", at: time });
  assert.equal(heartbeat().length, 1);
  ++time;
  assert.equal(poll(instance).status, 200);
  assert.equal(reconnected().length, 1);
  assert.equal(heartbeat().length, 2);

  const logged = auditRows().join("\n");
  for (const privateValue of [key, rawMessage, body.trim()]) assert.ok(!logged.includes(privateValue));
});

test("远端核验只读取固定提交中的普通 Markdown，排除未提交内容和符号链接", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-remote-files-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
  await mkdir(join(workspace, "docs"));
  await writeFile(join(workspace, "docs/one.md"), text);
  await symlink("one.md", join(workspace, "docs/link.md"));
  git("init", "-q");
  git("add", "docs");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  await writeFile(join(workspace, "docs/one.md"), "未提交");
  assert.deepEqual(await readRemoteFiles(workspace, ["docs/one.md"]), {
    revision: git("rev-parse", "HEAD"), files: [{ path: "docs/one.md", text, bytes, sha256 }],
  });
  await assert.rejects(readRemoteFiles(workspace, ["docs/link.md"]));
  await assert.rejects(readRemoteFiles(workspace, ["../docs/one.md"]));
});
