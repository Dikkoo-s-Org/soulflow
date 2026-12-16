import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Readable, Writable } from "node:stream";
import test from "node:test";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { createCodeWorkerPool, } from "../../src/execution/code-worker/pool.mts";
import { probeCodeDeviceLogin } from "../../src/execution/code-worker/login.mts";
import { contentDigest, modelStartRequest, readCodeOffer, validCodeWork, workerProtocolVersion, type CodeOffer, } from "../../src/execution/code-worker/protocol.mts";
import { IssueVerificationUncertain } from "../../src/execution/issue/verify.mts";
import { createRemoteHandoff, type RemoteDevice, type RemoteJob } from "../../src/execution/remote/handoff.mts";
import { handleCodeWorkerRequest } from "../../src/workbench/device/http.mts";
import { repo, first, revalidate, work, database } from "./fixtures.mts";

test("[AC-2] [Issue #513] 真实受理后启动前与复验返回之间失效均拒绝，旧设备只接无关任务", async t => {
  const devices = new Map<string, RemoteDevice>();
  const handoff = createRemoteHandoff({ load: () => [...devices.values()], save(id, device) { devices.set(id, device); return true; } },
    { load: (): RemoteJob[] => [], save: () => true }, 1000);
  const enrollment = handoff.addDevice("启动测试设备", "owner");
  assert.equal(enrollment.status, 201);
  const { id, key } = enrollment.bundle;
  const device = { ...first, id, modelStart: true as const };
  const pool = createCodeWorkerPool(database().checkpoint, new Set([id]));
  const server = createServer((request, response) => { void handleCodeWorkerRequest(request, response, pool, handoff); });
  server.listen(0, "127.0.0.1");
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const send = (path: string, body: object) => fetch(`http://127.0.0.1:${address.port}/v1/code-workers/${id}/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  let current = true, reserved = false, confirmations = 0;
  let blockReview: Promise<void> | undefined;
  let enteredReview: (() => void) | undefined;
  const guard = { version: contentDigest("evidence-v1"), reserve() {
    if (!current) throw new IssueVerificationUncertain("needs-reconciliation");
    reserved = true;
  }, confirm() { confirmations++; } };
  const execution = assert.rejects(pool.execute(work, stop.signal, 10000, () => {}, async () => {
    enteredReview?.();
    await blockReview;
  }, undefined, undefined, false, guard), IssueVerificationUncertain);
  const response = await send("wait", { ...device, version: workerProtocolVersion });
  const offer = readCodeOffer((await response.json()).offer);
  assert.ok(offer);
  assert.equal(offer.startVersion, guard.version);
  const receipt = { id: offer.id, digest: offer.digest, at: 100, phase: "accepted" };
  assert.equal((await send("receipt", { instance: device.instance, receipt })).status, 200);
  const fields = { ...receipt, process: randomUUID(), version: guard.version, round: 1 };
  const intent = { ...fields, phase: "start-request", request: modelStartRequest(id, device.instance, fields) };
  current = false;
  assert.equal((await send("receipt", { instance: device.instance, receipt: intent })).status, 403);
  assert.equal(reserved, false);
  current = true;
  let release!: () => void;
  blockReview = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { enteredReview = resolve; });
  const pending = send("receipt", { instance: device.instance, receipt: intent });
  await entered;
  current = false;
  release();
  assert.equal((await pending).status, 403);
  assert.equal(reserved, false);
  current = true;
  blockReview = undefined;
  assert.equal((await send("receipt", { instance: device.instance, receipt: intent })).status, 200);
  assert.equal(reserved, true);
  // 占位先提交时，补证方必须看到未决事实，不能当作新版本已经生效。
  assert.equal(pool.attemptsForIssue(work.repo, work.issue)[0]?.modelStarts?.[0]?.thread, undefined);
  const confirmed = { ...intent, phase: "start-confirmed", thread: "http-start" };
  assert.equal((await send("receipt", { instance: device.instance, receipt: confirmed })).status, 200);
  assert.equal(confirmations, 1);
  assert.equal((await send("receipt", { instance: device.instance,
    receipt: { ...receipt, at: 101, phase: "started", thread: "http-start" } })).status, 200);
  pool.close();
  await execution;
  const oldPool = createCodeWorkerPool(database().checkpoint, new Set([id]), readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_WAIT_MS: "100" }));
  t.after(oldPool.close);
  const legacy = { ...first, id };
  const poll = oldPool.poll(legacy, stop.signal);
  await assert.rejects(oldPool.execute(work, stop.signal, 1000, () => {}, revalidate,
    undefined, undefined, true, guard), { name: "Error", message: "当前没有可接收工单的设备空位。" });
  const ordinary = oldPool.execute({ ...work, issue: 11 }, stop.signal, 1000, () => {}, revalidate);
  const ordinaryStopped = assert.rejects(ordinary, IssueVerificationUncertain);
  const delivered = await poll;
  assert.ok(delivered.status === 200 && delivered.offer);
  assert.equal(delivered.offer.startVersion, undefined);
  oldPool.close();
  await ordinaryStopped;
});

test("[AC-3] [Issue #517] explicit device and review limits expand while defaults and lower budgets remain effective", async () => {
  const { codeEditFileBytes, qualitySourceMaxFiles, qualitySourceInputBytes, qualitySourceFileBytes } =
    await import("../../src/config/runtime.mts");
  const defaults = readCodeWorkerConfig({});
  assert.equal(defaults.maxFiles, 16);
  assert.equal(qualitySourceMaxFiles({}), 20);
  assert.equal(qualitySourceInputBytes({}), 327680);
  assert.equal(qualitySourceFileBytes({}), 131072);
  assert.equal(codeEditFileBytes({ SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: "1048576" }), 1048576);
  const expanded = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_MAX_FILES: "32" });
  assert.equal(expanded.maxFiles, 32);
  for (const count of [16, 17, 32, 33]) {
    const files = Array.from({ length: count }, (_, index) => ({ path: `src/file-${index}.mts`, sha256: contentDigest("original") }));
    assert.equal(validCodeWork({ ...work, files }, defaults), count <= 16);
    assert.equal(validCodeWork({ ...work, files }, expanded), count <= 32);
  }
  assert.throws(() => readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_MAX_FILES: "33" }));
  assert.equal(qualitySourceMaxFiles({ SOULFLOW_QUALITY_SOURCE_MAX_FILES: "64" }), 64);
  assert.throws(() => qualitySourceMaxFiles({ SOULFLOW_QUALITY_SOURCE_MAX_FILES: "65" }));
  assert.equal(readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_MAX_FILES: "4" }).maxFiles, 4);
  assert.equal(qualitySourceMaxFiles({ SOULFLOW_QUALITY_SOURCE_MAX_FILES: "1" }), 1);
  assert.equal(qualitySourceInputBytes({ SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES: "1048576" }), 1048576);
  assert.equal(qualitySourceFileBytes({ SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: "1048576" }), 1048576);
  assert.equal(qualitySourceInputBytes({ SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES: "1" }), 1);
  assert.equal(qualitySourceFileBytes({ SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: "1" }), 1);
});

test("设备受理前回读工单归属，改派或读取失败时不保存受理", async t => {
  const devices = new Map<string, RemoteDevice>();
  const handoff = createRemoteHandoff({ load: () => [...devices.values()], save(id, device) { devices.set(id, device); return true; } },
    { load: (): RemoteJob[] => [], save: () => true }, 1000);
  const enrolled = handoff.addDevice("测试设备", "owner");
  assert.equal(enrolled.status, 201);
  const { id, key } = enrolled.bundle;
  const { checkpoint, audit } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([id]), readCodeWorkerConfig(), Date.now, event => { audit.push(event); });
  const server = createServer((request, response) => { void handleCodeWorkerRequest(request, response, pool, handoff); });
  server.listen(0, "127.0.0.1");
  t.after(() => { pool.close(); server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1/code-workers/${id}`;
  const send = (path: string, body: object) => fetch(`${endpoint}/${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  let assignment = "owner";
  let reads = 0;
  let starts = 0;
  const stop = new AbortController();
  t.after(() => stop.abort());
  const execution = pool.execute(work, stop.signal, 5000, () => { starts++; }, async () => {
    reads++;
    if (assignment === "unavailable") throw Error("工单读取失败");
    if (assignment !== "owner") throw new IssueVerificationUncertain("needs-reconciliation");
  });
  const stopped = assert.rejects(execution, IssueVerificationUncertain);
  const waiting = await send("wait", { ...first, version: workerProtocolVersion });
  assert.equal(waiting.status, 200);
  const offer = readCodeOffer((await waiting.json()).offer, pool.config);
  assert.ok(offer);
  assert.equal(reads, 1);
  const accepted = { instance: first.instance, receipt: { id: offer.id, digest: offer.digest, at: 100, phase: "accepted" } };
  assignment = "other";
  assert.equal((await send("receipt", accepted)).status, 403);
  assert.equal(reads, 2);
  assignment = "unavailable";
  assert.equal((await send("receipt", accepted)).status, 503);
  assert.equal(reads, 3);
  assert.equal(checkpoint.load()[0]?.state, "offered");
  assert.equal(audit.filter(event => (event.details as { action?: string } | undefined)?.action === "acceptance-assignment-denied").length, 1);
  assert.equal(starts, 0);
  assignment = "owner";
  assert.equal((await send("receipt", accepted)).status, 200);
  assert.equal(checkpoint.load()[0]?.state, "accepted");
  stop.abort();
  await stopped;
});

test("AC-3 设备自检只核对已许可的凭据，保留新设备与现有设备的正常实例", async t => {
  const devices = new Map<string, RemoteDevice>();
  const handoff = createRemoteHandoff({ load: () => [...devices.values()], save(id, device) { devices.set(id, device); return true; } },
    { load: (): RemoteJob[] => [], save: () => true }, 1000);
  const enrolled = handoff.addDevice("已许可设备", "owner");
  assert.equal(enrolled.status, 201);
  if (enrolled.status !== 201) return;
  const { id, key } = enrolled.bundle;
  const allowed = new Set<string>();
  const config = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_WAIT_MS: "100" });
  const pool = createCodeWorkerPool(database().checkpoint, allowed, config);
  t.after(pool.close);
  const server = createServer((req, res) => { void handleCodeWorkerRequest(req, res, pool, handoff); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `http://127.0.0.1:${address.port}/v1/code-workers/${id}`;
  const auth = { Authorization: `Bearer ${key}` };
  assert.equal((await fetch(`${endpoint}/check`, { headers: auth })).status, 403);
  allowed.add(id);
  assert.equal((await fetch(`${endpoint}/check`)).status, 401);
  assert.equal((await fetch(`${endpoint}/check`, { headers: { ...auth, Origin: endpoint } })).status, 415);
  assert.equal((await fetch(`${endpoint}/check`, { headers: auth })).status, 200);
  assert.equal(devices.get(id)?.instance, undefined);

  const instance = randomUUID();
  const wait = () => fetch(`${endpoint}/wait`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ version: workerProtocolVersion, instance, repo, slots: 1, ready: false }) });
  assert.equal((await wait()).status, 200);
  assert.equal(devices.get(id)?.instance, instance);
  assert.equal((await fetch(`${endpoint}/check`, { headers: auth })).status, 200);
  assert.equal(devices.get(id)?.instance, instance);
  assert.equal((await wait()).status, 200);
});

test("AC-3 连续探测超时各自回收进程，登录恢复后才返回就绪", async () => {
  const hungProbe = "process.on('SIGTERM', () => {}); process.stdin.resume();";
  const loginProbe = (type: string) => `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
    if (msg.id === 2) console.log(JSON.stringify({ id: 2, result: { account: { type: ${JSON.stringify(type)} } } }));
  });`;
  const children: ChildProcessByStdio<Writable, Readable, null>[] = [];
  const probe = (code: string, ms: number) => probeCodeDeviceLogin(AbortSignal.timeout(ms), () => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "ignore"] });
    children.push(child);
    return child;
  });
  for (let index = 0; index < 2; index++) {
    assert.equal(await probe(hungProbe, 100), false);
    assert.equal(children[index]?.signalCode, "SIGKILL");
  }
  assert.equal(await probe(loginProbe("apiKey"), 2000), false);
  assert.equal(await probe(loginProbe("chatgpt"), 2000), true);
  assert.ok(children.every(child => child.exitCode !== null || child.signalCode !== null));
});

test("设备登录探测失败时保持未就绪", async t => {
  await t.test("预取消", async () => {
    const stop = new AbortController();
    stop.abort();
    let starts = 0;
    const ready = await probeCodeDeviceLogin(stop.signal, () => {
      starts++;
      throw new Error("预取消后仍尝试启动探测进程");
    });
    assert.equal(ready, false);
    assert.equal(starts, 0);
  });

  const testProtocolFailure = (name: string, code: string, expectedOutput: string) => t.test(name, async subtest => {
    const stop = new AbortController();
    let child: ChildProcessByStdio<Writable, Readable, null> | undefined;
    let closed = false;
    let output = "";
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => {
        stop.abort();
        reject(new Error("设备登录探测触发兜底超时"));
      }, 5000);
    });

    try {
      const ready = await Promise.race([probeCodeDeviceLogin(stop.signal, () => {
        const fixture = spawn(process.execPath, ["-e", code], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
        child = fixture;
        fixture.once("close", () => { closed = true; });
        subtest.after(async () => {
          if (closed) return;
          if (fixture.exitCode === null && fixture.signalCode === null) fixture.kill("SIGKILL");
          fixture.stdin.destroy();
          fixture.stdout.destroy();
          if (!closed) await once(fixture, "close", { signal: AbortSignal.timeout(2000) });
        });
        fixture.stdout.setEncoding("utf8");
        fixture.stdout.on("data", (chunk: string) => { output += chunk; });
        return fixture;
      }), deadline]);

      assert.ok(child, "应启动管道夹具");
      const observed = { ready, closed, exitCode: child.exitCode, signalCode: child.signalCode, aborted: stop.signal.aborted, output };
      assert.equal(observed.aborted, false, "探测应在兜底取消前完成");
      assert.equal(observed.output, expectedOutput, "夹具应发出预期的协议响应");
      assert.equal(observed.ready, false);
      assert.equal(observed.closed, true, "探测返回时应已收到 close");
      assert.ok(observed.exitCode !== null || observed.signalCode !== null, "探测返回时应已有进程退出状态");
    } finally {
      clearTimeout(timeout);
    }
  });

  await testProtocolFailure("损坏 JSON", String.raw`
    setInterval(() => {}, 60_000);
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.method === "initialize") process.stdout.write("{broken\n");
    });
  `, "{broken\n");

  await testProtocolFailure("account/read 错误", String.raw`
    setInterval(() => {}, 60_000);
    const reply = message => process.stdout.write(JSON.stringify(message) + "\n");
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.method === "initialize") reply({ id: request.id, result: {} });
      if (request.method === "account/read") {
        reply({ id: request.id, error: { code: -32000, message: "synthetic account/read error" } });
      }
    });
  `, [
    JSON.stringify({ id: 1, result: {} }),
    JSON.stringify({ id: 2, error: { code: -32000, message: "synthetic account/read error" } }),
    "",
  ].join("\n"));
});

test("AC-3 同一设备未就绪或满载时无新任务，恢复空位后继续接单", async t => {
  const config = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_WAIT_MS: "100" });
  const { checkpoint, audit } = database();
  const pool = createCodeWorkerPool(checkpoint, new Set([first.id]), config);
  const stop = new AbortController();
  t.after(() => { stop.abort(); pool.close(); });
  const waiting = pool.execute(work, stop.signal, 2000, () => {}, revalidate);
  assert.deepEqual(await pool.poll({ ...first, ready: false }, stop.signal), { status: 200, offer: null });
  assert.equal(checkpoint.load().length, 0);
  const offered = await pool.poll(first, stop.signal);
  assert.ok(offered.status === 200 && offered.offer);

  const next = pool.execute({ ...work, issue: 11 }, stop.signal, 2000, () => {}, revalidate);
  const complete = (offer: CodeOffer) => {
    const base = { id: offer.id, digest: offer.digest, at: 100 };
    assert.equal(pool.receipt(first, { ...base, phase: "accepted" }), 200);
    assert.equal(pool.receipt(first, { ...base, phase: "started", thread: `thread-${offer.work.issue}` }), 200);
    assert.equal(pool.receipt(first, { ...base, phase: "tested", output: "完成", patch: contentDigest("完成") }), 200);
  };
  assert.deepEqual(await pool.poll({ ...first, ready: false }, stop.signal), { status: 200, offer: null });
  assert.equal(checkpoint.load().length, 1);
  complete(offered.offer);
  await waiting;
  const resumed = await pool.poll(first, stop.signal);
  assert.ok(resumed.status === 200 && resumed.offer);
  assert.equal(resumed.offer.work.issue, 11);
  complete(resumed.offer);
  await next;
  assert.equal(audit.filter(event => (event.details as { action?: string })?.action === "offered").length, 2);
});
