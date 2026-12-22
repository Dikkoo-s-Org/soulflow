import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { chmod, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startCodexReadOnlyTask } from "../../../src/execution/codex/attempt.mts";
import {
  contentDigest, readCodeReceipt, workerProtocolVersion, type CodeReceipt,
} from "../../../src/execution/code-worker/protocol.mts";
import { createDispatchMonitor } from "../../../src/execution/dispatch-monitor.mts";
import { createIssueDeveloper, IssueDeliveryFailed } from "../../../src/execution/issue/deliver.mts";
import { createLocalDispatch, type Run } from "../../../src/local-dispatch/batch.mts";
import type { Flow } from "../../../src/planning/conversation/state.mts";
import { codeResultSchema, type PatchIssue } from "../../../src/execution/local-code-changes.mts";
import { path, patchWorkspace } from "./fixtures.mts";

// 只替代外部 App Server 和容器命令，仍走生产适配器、Git 签出及设备 HTTPS 协议。
const ingressAppServer = String.raw`
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync, readdirSync, statSync } from "node:fs";
const config = JSON.parse(readFileSync(process.argv[2], "utf8"));
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const respond = result => send({ id: request.id, result });
  switch (request.method) {
    case "initialize": respond({}); break;
    case "account/read": respond({ account: { type: "chatgpt" }, userId: "fixture" }); break;
    case "config/read": respond({ config: {} }); break;
    case "thread/start": respond({ thread: { id: "fixture-thread" }, model: "fixture" }); break;
    case "turn/start": {
      const prior = readFileSync(config.capture, "utf8").trim().split("\n").filter(Boolean);
      const snapshot = { content: readFileSync(config.path, "utf8"), mode: statSync(config.path).mode & 0o777,
        source: readdirSync("src").sort(), archive: readdirSync("..").sort() };
      assert.deepEqual(snapshot, config.snapshot, "提案返回前源码、权限和归档必须仍与冻结版本一致");
      const diagnostic = request.params.input.some(item => item.type === "text"
        && item.text.includes(JSON.stringify({ code: "edit-count", count: 129 })));
      const excerpt = JSON.stringify(request.params.additionalContext ?? {}).includes("FIXTURE_EXCERPT_633");
      appendFileSync(config.capture, JSON.stringify({ schema: request.params.outputSchema, snapshot, diagnostic, excerpt }) + "\n");
      const count = prior.length ? config.secondCount : 129;
      const edits = Array.from({ length: count }, (_, index) => ({ path: config.path,
        before: "export const x" + index + " = " + index + ";", after: "export const x" + index + " = 41;" }));
      respond({ turn: { id: "fixture-turn" } });
      send({ method: "item/completed", params: { threadId: "fixture-thread", turnId: "fixture-turn",
        item: { type: "agentMessage", phase: "final_answer", text: JSON.stringify({ report: "fixture", edits }) } } });
      send({ method: "turn/completed", params: { threadId: "fixture-thread", turn: { id: "fixture-turn", status: "completed" } } });
      break;
    }
  }
}
`;

const ingressDocker = String.raw`
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [log, ...args] = process.argv.slice(2);
if (args[0] === "rm") process.exit(0);
assert.equal(args[0], "run");
assert.ok(args.includes("fixture-image"));
const mount = args.find(arg => arg.startsWith("type=bind,source=") && arg.includes(",target=/workspace"));
assert.ok(mount);
const workspace = mount.slice("type=bind,source=".length).split(",target=")[0];
const checking = args.includes("--network=none");
if (checking) assert.ok(mount.endsWith(",readonly"));
else assert.deepEqual(args.slice(-3), ["npm", "ci", "--ignore-scripts"]);
assert.equal(readFileSync(join(workspace, "src/demo.mts"), "utf8").split("\n")[0],
  checking ? "export const x0 = 41;" : "export const x0 = 0;");
appendFileSync(log, (checking ? "check" : "install") + "\n");
`;

function fixtureGit(workspace: string, ...args: string[]) {
  return execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function ingressFixture(t: TestContext, secondCount: number) {
  const root = await patchWorkspace(t), repo = join(root, "repo"), bin = join(root, "bin");
  const original = `${Array.from({ length: 129 }, (_, index) => `export const x${index} = ${index};`).join("\n")}\n`;
  await mkdir(join(repo, "src"), { recursive: true });
  await mkdir(bin);
  await writeFile(join(repo, path), original);
  await chmod(join(repo, path), 0o755);
  fixtureGit(repo, "init", "-q");
  fixtureGit(repo, "add", path);
  fixtureGit(repo, "commit", "-qm", "fixture");
  const revision = fixtureGit(repo, "rev-parse", "HEAD");
  const capture = join(root, "requests.jsonl"), dockerLog = join(root, "docker.log"), config = join(root, "app.json");
  const snapshot = { content: original, mode: 0o755, source: ["demo.mts"], archive: ["source"] };
  await writeFile(capture, "");
  await writeFile(dockerLog, "");
  await writeFile(config, JSON.stringify({ capture, secondCount, path, snapshot }));
  // 本地生成的命令路径按 shell 参数逐项引用，避免临时目录名称影响执行。
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  for (const [name, script, argument] of [["codex", ingressAppServer, config], ["docker", ingressDocker, dockerLog]]) {
    assert.ok(name && script && argument);
    const file = join(root, `${name}.mjs`);
    await writeFile(file, script);
    await writeFile(join(bin, name), `#!/bin/sh\nexec ${[process.execPath, file, argument].map(quote).join(" ")} "$@"\n`, { mode: 0o755 });
  }
  const start: typeof startCodexReadOnlyTask = options => startCodexReadOnlyTask({ ...options,
    command: [process.execPath, join(root, "codex.mjs"), config] });
  async function verifyRequests(count: number, firstExcerpt = false) {
    const records = (await readFile(capture, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.equal(records.length, count);
    for (const [index, record] of records.entries()) {
      assert.deepEqual(record.schema, codeResultSchema);
      assert.deepEqual(record.snapshot, snapshot);
      assert.equal(record.excerpt, firstExcerpt && index === 0);
      assert.equal(record.diagnostic, index === 1, "仅第二次生成携带 edit-count=129 纠正通知");
    }
  }
  async function verifyUnwritten(workspace: string) {
    assert.equal(await readFile(join(workspace, path), "utf8"), original);
    assert.equal((await stat(join(workspace, path))).mode & 0o777, 0o755);
    assert.deepEqual(await readdir(dirname(workspace)), ["source"]);
  }
  return { root, repo, bin, revision, original, dockerLog, start, verifyRequests, verifyUnwritten };
}

for (const secondCount of [1, 129]) test(`[AC-2] [Issue #517] 主机实际请求与 129→${secondCount} 的单次纠正`, { timeout: 20_000 }, async t => {
  const fixture = await ingressFixture(t, secondCount);
  const priorPath = process.env.PATH;
  process.env.PATH = `${fixture.bin}:${priorPath ?? ""}`;
  t.after(() => { if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath; });
  const notices: PatchIssue[] = [];
  let workspace = "";
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
    root: join(fixture.root, "host"), image: "fixture-image", timeoutMs: 10_000, startTask: fixture.start,
  });
  const prepared = prepare({ number: 1, branch: "fixture", upstream: [], repairing: issue => notices.push(issue),
    spec: { instructions: "验证数量边界", files: [path], dependsOn: [] }, publisher: {
      async checkout(target) { workspace = target; fixtureGit(fixture.repo, "clone", "-q", fixture.repo, target);
        return { base: "main", author: "Fixture", email: "fixture@example.invalid" }; },
      find: async () => undefined, publish: async () => assert.fail("夹具不得发布"),
    } }, () => {}, AbortSignal.timeout(15_000));
  if (secondCount === 1) {
    const candidate = await prepared;
    assert.equal(candidate.checked?.head, candidate.head);
    assert.equal(await readFile(join(workspace, path), "utf8"), fixture.original.replace("x0 = 0", "x0 = 41"));
    assert.equal(await readFile(fixture.dockerLog, "utf8"), "install\ncheck\n");
  } else {
    await assert.rejects(prepared, error => error instanceof IssueDeliveryFailed && error.failure.stage === "patch"
      && JSON.stringify(error.failure.patchDiagnostics) === JSON.stringify([
        { code: "edit-count", count: 129, attempt: 1 }, { code: "edit-count", count: 129, attempt: 2 }]));
    await fixture.verifyUnwritten(workspace);
    assert.equal(await readFile(fixture.dockerLog, "utf8"), "");
  }
  assert.deepEqual(notices, [{ code: "edit-count", count: 129 }]);
  await fixture.verifyRequests(2);
});

test("[AC-2] [Issue #517] 普通本地任务发送共享结构且 129 项只生成一次并直接拒绝", { timeout: 15_000 }, async t => {
  const fixture = await ingressFixture(t, 129);
  const plan = { id: "flow/plan", version: 1 };
  const flow: Flow = { id: "flow", title: "fixture", prompt: "fixture", status: "ready",
    source: { id: "request", version: 1, kind: "request", upstream: [] }, outputs: [{ title: "fixture", artifacts: [
      { id: "requirements", version: 1, kind: "requirements", upstream: [], sections: [{ title: "验收条件", text: "AC-1 数量" }] },
      { ...plan, kind: "development-plan", upstream: [], sections: [{ title: "开发计划", text: "fixture" }] },
    ] }] };
  let live: Run = { id: "run", flowId: flow.id, plan, revision: fixture.revision, kind: "code", status: "ready", jobs: [
    { id: "T1", title: "fixture", instructions: "验证结构", criteria: ["AC-1"], dependsOn: [], sources: [], editPaths: [path], status: "queued" },
  ] };
  const dispatch = createLocalDispatch(fixture.repo, 1, { execute: fixture.start, artifactRoot: join(fixture.root, "local"),
    store: { load: () => [structuredClone(live)], save(_id, run) { live = structuredClone(run); return true; } } });
  try {
    assert.equal(dispatch.start(flow, live.id), 200);
    for (let step = 0; step < 200 && live.status !== "failed"; step++) await delay(25);
    assert.equal(live.status, "failed");
    assert.equal(live.jobs[0]?.status, "failed");
    assert.equal(live.jobs[0]?.artifact, undefined);
    assert.ok(live.directory);
    await fixture.verifyUnwritten(join(live.directory, "T1", "source"));
    await fixture.verifyRequests(1);
  } finally { await dispatch.close(); }
});

for (const scenario of ["host-interrupted", "tested", "excerpt-withdrawn", "patch-failed", "rejected-evidence", "rejected-failure-evidence", "rejected-terminal"] as const) test(
  `[AC-2] [Issue #517] 设备 CLI 合成协议领单和 129 项纠正回执 · ${scenario}`, { timeout: 25_000 }, async t => {
  const secondCount = scenario === "patch-failed" || scenario === "rejected-failure-evidence" ? 129 : 1;
  const fixture = await ingressFixture(t, secondCount);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "key.pem", "-out", "cert.pem",
    "-days", "1", "-subj", "/CN=souflow-test", "-addext", "subjectAltName=IP:127.0.0.1"],
  { cwd: fixture.root, stdio: "ignore", timeout: 5000 });
  const certificate = await readFile(join(fixture.root, "cert.pem"), "utf8");
  const device = randomUUID(), token = randomBytes(32).toString("hex"), digest = contentDigest("fixture plan");
  const work = { repo: "fixture/schema", issue: 1, revision: fixture.revision, issueRevision: digest,
    plan: { flowId: randomUUID(), version: 1, flowDigest: digest, batchDigest: digest }, upstream: [],
    files: [{ path, sha256: contentDigest(fixture.original), bytes: Buffer.byteLength(fixture.original) }], context: "{}", instructions: "验证结构" };
  const offer = { version: workerProtocolVersion, id: randomUUID(), work, digest: contentDigest(JSON.stringify(work)) };
  const receipts: CodeReceipt[] = [];
  let offered = false, terminalReceipt: CodeReceipt | undefined;
  let finish!: (receipt: CodeReceipt) => void, fail!: (error: unknown) => void;
  const completion = new Promise<CodeReceipt>((resolve, reject) => { finish = resolve; fail = reject; });
  const excerpts = scenario === "excerpt-withdrawn";
  const rounds: number[] = [];
  const server = createServer({ cert: certificate, key: await readFile(join(fixture.root, "key.pem")) }, async (req, res) => {
    try {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("Content-Type", "application/json");
      if (req.url === `/v1/code-workers/${device}/wait`) {
        const ready = !offered && message.ready;
        if (offered && message.ready && terminalReceipt) finish(terminalReceipt);
        if (ready) offered = true; else await delay(30);
        if (ready && excerpts) res.setHeader("Souflow-Excerpt", "1");
        res.end(JSON.stringify({ offer: ready ? offer : null }));
      } else if (excerpts && req.url === `/v1/code-workers/${device}/excerpt`) {
        assert.equal(message.id, offer.id);
        assert.equal(message.digest, offer.digest);
        rounds.push(message.round);
        res.end(JSON.stringify(message.round === 1 ? { excerpt: "FIXTURE_EXCERPT_633" } : {}));
      } else {
        assert.equal(req.url, `/v1/code-workers/${device}/receipt`);
        const receipt = readCodeReceipt(message.receipt);
        assert.ok(receipt);
        assert.equal(receipt.id, offer.id);
        assert.equal(receipt.digest, offer.digest);
        receipts.push(receipt);
        if (scenario === "host-interrupted") {
          terminalReceipt = receipt;
          res.statusCode = 410;
          res.end("{}");
          return;
        }
        if ((receipt.phase === "tested" && (scenario === "rejected-terminal"
          || scenario === "rejected-evidence" && receipt.patchDiagnostics))
          || (receipt.phase === "failed" && scenario === "rejected-failure-evidence" && receipt.patchDiagnostics)) {
          res.statusCode = 422;
          res.end("{}");
          return;
        }
        if (receipt.phase === "tested" || receipt.phase === "failed" || receipt.phase === "interrupted") terminalReceipt = receipt;
        res.end("{}");
      }
    } catch (error) { res.statusCode = 400; res.end("{}"); fail(error); }
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const config = join(fixture.root, "device.json"), workerRoot = join(fixture.root, "worker");
  await writeFile(config, JSON.stringify({ id: device, key: token, certificate, endpoint: `https://127.0.0.1:${address.port}` }), { mode: 0o600 });
  const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../../../src/workbench/code-device.mts", import.meta.url)), config], {
    cwd: fixture.root, stdio: ["ignore", "pipe", "pipe"], env: {
      PATH: `${fixture.bin}:/usr/bin:/bin`, GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.${pathToFileURL(fixture.repo).href}.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${work.repo}.git`,
      SOULFLOW_CODE_WORKER_ROOT: workerRoot, SOULFLOW_CODE_WORKER_REPO: work.repo, SOULFLOW_GITHUB_CHECK_IMAGE: "fixture-image",
      SOULFLOW_CODE_WORKER_RETRY_MS: "100", SOULFLOW_GITHUB_DELIVERY_TIMEOUT_MS: "10000", SOULFLOW_CODEX_EXECUTION_MODEL: "fixture",
    },
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  try {
    const terminal = await Promise.race([completion,
      exited.then(() => { throw Error(`设备提前退出：${stderr}`); }),
      delay(15_000, undefined, { ref: false }).then(() => { throw Error(`设备未回执：${stderr}`); })]);
    if (scenario === "host-interrupted") {
      // 只有再次 ready 才能完成等待，证明 410 已释放执行位且未进入实现。
      assert.deepEqual(receipts.map(receipt => receipt.phase), ["accepted"]);
      await fixture.verifyRequests(0);
      return;
    }
    const terminalPhases = scenario === "rejected-terminal" ? ["tested", "tested", "interrupted"]
      : scenario === "rejected-evidence" ? ["tested", "tested"]
      : scenario === "rejected-failure-evidence" ? ["failed", "failed"] : [secondCount === 1 ? "tested" : "failed"];
    assert.deepEqual(receipts.map(receipt => receipt.phase), ["accepted", "started", ...terminalPhases]);
    if (scenario.startsWith("rejected-")) {
      const original = receipts[2];
      const simplified = receipts[3];
      assert.ok((original?.phase === "tested" || original?.phase === "failed") && simplified?.phase === original.phase);
      if (original.phase === "tested" && simplified.phase === "tested") {
        assert.equal(simplified.output, original.output);
        assert.equal(simplified.patch, original.patch);
      }
      if (original.phase === "failed" && simplified.phase === "failed") assert.equal(simplified.failureStage, original.failureStage);
      assert.equal(simplified.at, original.at);
      assert.deepEqual(simplified.tokenTurns, original.tokenTurns);
      assert.equal(simplified.patchDiagnostics, undefined);
      assert.match(stderr, /HTTP 422/);
      if (terminal.phase === "interrupted") assert.deepEqual(terminal.tokenTurns, original.tokenTurns);
    } else {
      assert.ok(terminal.phase === "tested" || terminal.phase === "failed");
      assert.deepEqual(terminal.patchDiagnostics, secondCount === 1 ? [{ code: "edit-count", count: 129, attempt: 1 }]
        : [{ code: "edit-count", count: 129, attempt: 1 }, { code: "edit-count", count: 129, attempt: 2 }]);
    }
    if (terminal.phase === "tested") assert.ok(terminal.patch);
    if (terminal.phase === "failed") assert.equal(terminal.failureStage, "patch");
    assert.equal(await readFile(fixture.dockerLog, "utf8"), secondCount === 1 ? "install\ncheck\n" : "");
    assert.equal((await readdir(workerRoot)).some(name => name.startsWith("issue-")), false);
    assert.equal(await readFile(join(fixture.repo, path), "utf8"), fixture.original);
    assert.deepEqual(rounds, excerpts ? [1, 2] : []);
    await fixture.verifyRequests(2, excerpts);
  } finally {
    child.kill("SIGTERM");
    try { await exited; }
    finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});
