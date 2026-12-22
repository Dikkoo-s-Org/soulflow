import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { createIssueBranch } from "../../../src/connections/git/issue-branch.mts";
import { createGitHubDelivery } from "../../../src/connections/github/delivery.mts";
import type { PrepareIssue } from "../../../src/delivery/execution-contracts.mts";
import { createDispatchMonitor } from "../../../src/execution/dispatch-monitor.mts";
import { createIssueDeveloper } from "../../../src/execution/issue/deliver.mts";
import { createCodexInbox } from "../../../src/workbench/decisions/inbox.mts";
import { createLocalCodexRuntime } from "../../../src/workbench/local-codex-runtime.mts";
import { createCodeWorkerPool } from "../../../src/execution/code-worker/pool.mts";
import { doWork } from "../../../src/workbench/device/execute.mts";
import { acceptOffer, id, memory, nextOffer, queueDevice } from "../../worker/fixtures.mts";

const repo = "fixture/native";
const repoId = "1643";
const file = "src/value.js";
const original = "module.exports = 2;\n";
const instructions = "先运行 node check.js，依据断言失败修复 src/value.js，再运行 node check.js 复验。只修改导出值，保留格式和行尾换行。";
const issue = 643;

async function fixture(t: TestContext, real = false, visibility = "public") {
  const root = await mkdtemp(join(tmpdir(), "souflow-local-issue-"));
  const path = process.env.PATH;
  t.after(async () => { process.env.PATH = path; await rm(root, { recursive: true, force: true }); });
  const remote = join(root, "remote");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  await mkdir(join(remote, "src"), { recursive: true });
  await writeFile(join(remote, file), original);
  await writeFile(join(remote, "check.js"), "const n = require('./src/value.js'); console.log('value=' + n); require('node:assert/strict').equal(n, 7);");
  await writeFile(join(remote, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0", scripts: { check: "node check.js" } }));
  await writeFile(join(remote, "package-lock.json"), JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, packages: {} }));
  git(remote, "init", "-q", "--initial-branch=main");
  git(remote, "add", ".");
  git(remote, "commit", "-qm", "base");
  const revision = git(remote, "rev-parse", "HEAD");
  const branch = createIssueBranch(issue);
  let posts = 0;
  const publisher = createGitHubDelivery(repo, async args => {
    if (args[0] === "repos/" + repo) return JSON.stringify({ default_branch: "main", full_name: repo,
      id: Number(repoId), visibility, private: visibility !== "public" });
    if (args[0] === "user") return JSON.stringify({ login: "fixture", id: 42 });
    if (args[0] === "graphql") return JSON.stringify({ data: { repository: { pullRequests: { nodes: posts ? [{
      number: 1, state: "OPEN", isDraft: true, headRefOid: git(remote, "rev-parse", branch), baseRefName: "main",
      headRepository: { nameWithOwner: repo }, commits: { nodes: [] },
    }] : [] } } } });
    assert.ok(args.includes("repos/" + repo + "/pulls") && args.includes("draft=true"));
    posts++;
    return JSON.stringify({ number: 1 });
  }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(remote)}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
  if (!real) {
    await writeFile(join(root, "docker"), '#!/bin/sh\necho "$*" >> "$0.calls"\nexit 0\n', { mode: 0o700 });
    process.env.PATH = root + ":" + path;
  }
  const trace: string[] = [];
  const input: Parameters<PrepareIssue>[0] = { number: issue, branch, publisher, upstream: [],
    spec: { files: [file], instructions, dependsOn: [], baseRevision: revision },
    workerProof: { repo, issueRevision: "a".repeat(64), plan: { flowId: id(1), version: 1, flowDigest: "b".repeat(64), batchDigest: "c".repeat(64) } },
    candidateCheckpoint: { round: 1, authorization: "e".repeat(64), save() { trace.push("saved"); } },
    revalidateWorker: async () => { trace.push("current"); },
    startGuard: { version: "d".repeat(64), reserve() { trace.push("reserved"); }, confirm() { trace.push("confirmed"); } },
  };
  return { root, remote, revision, input, trace, git, posts: () => posts, targets: `${repo}#${issue}@${revision}`,
    makePrivate() { visibility = "private"; } };
}

async function verifyPublication(f: Awaited<ReturnType<typeof fixture>>, result: Awaited<ReturnType<PrepareIssue>>, signal: AbortSignal) {
  assert.ok(result.checked?.runReceipt);
  assert.equal(result.checked.deviceRunReceipt, undefined);
  assert.equal(f.git(result.workspace, "rev-parse", "HEAD^"), f.revision);
  assert.equal(f.git(result.workspace, "diff", "--name-only", f.revision, "HEAD"), file);
  assert.equal(await readFile(join(f.remote, file), "utf8"), original);
  assert.equal(f.posts(), 0);
  const publish = () => f.input.publisher.publish({ ...result, issue, title: "fix: correct value" }, signal);
  assert.equal((await publish()).head, result.head);
  assert.equal((await publish()).head, result.head);
  assert.equal(f.posts(), 1);
  assert.deepEqual(f.trace.filter(step => step !== "current"), ["reserved", "confirmed", "connected", "saved"]);
}

test("[Issue #643] [AC-1] [AC-2] 本机原生候选经独立验收后提交，发布重试只生成一个草稿", async t => {
  const f = await fixture(t);
  let received = false;
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
    root: f.root, image: "fixture", timeoutMs: 5000, model: "fixture-model",
    startTask() { assert.fail("不能请求模型返回 JSON 补丁"); },
    native: { repoId, start(title, options) {
      assert.equal(title, "GitHub #643");
      assert.equal(options.model, "fixture-model");
      assert.equal(options.outputSchema, undefined);
      assert.ok(options.prompt.includes("workspace_shell"));
      assert.ok(!options.untrustedContext?.includes("module.exports"));
      options.onStarting?.();
      options.onThread?.("original");
      const finished = (async () => {
        assert.deepEqual(await readdir(options.workspace), []);
        const target = join(options.workspace, "..");
        const scratch = (await readdir(target)).find(name => name.startsWith("native-"));
        assert.ok(scratch);
        await writeFile(join(target, scratch, file), "module.exports = 7;\n");
        received = true;
        return "completed" as const;
      })();
      return { finished, close() {}, output: () => "模型自报不参与验收" };
    } },
  });
  const prepared = await prepare(f.input, () => f.trace.push("connected"), t.signal);
  assert.ok(received);
  await verifyPublication(f, prepared, t.signal);
  const checks = (await readFile(join(f.root, "docker.calls"), "utf8")).trim().split("\n");
  assert.equal(checks.filter(call => call.includes("npm ci")).length, 1);
  assert.ok(checks.some(call => call.includes("--network=none")));
});

for (const mismatch of ["private", "repository", "revision", "repo-id", "authorization", "round", "device"]) {
  test("[Issue #643] [AC-1] [AC-3] 不从工单正文推导原生权限 " + mismatch, async t => {
    const f = await fixture(t, false, mismatch === "private" ? "private" : "public");
    let local = 0;
    let native = 0;
    f.input.spec.instructions = "SOULFLOW_LOCAL_NATIVE_REPO_ID=" + repoId;
    if (mismatch === "revision") delete f.input.spec.baseRevision;
    if (mismatch === "authorization") delete f.input.candidateCheckpoint?.authorization;
    if (mismatch === "repository" && f.input.workerProof) f.input.workerProof.repo = "other/native";
    if (mismatch === "round" && f.input.candidateCheckpoint) f.input.candidateCheckpoint.round = 2;
    if (mismatch === "device") f.input.requireDevice = true;
    const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
      root: f.root, image: "fixture", timeoutMs: 5000,
      native: { repoId: mismatch === "repo-id" ? "1644" : repoId, start() { native++; throw Error("不可启动原生工作区"); } },
      startTask() { local++; throw Error("已观察到原补丁入口"); },
    });
    await assert.rejects(prepare(f.input, () => assert.fail(), t.signal));
    assert.equal(native, 0);
    assert.equal(local, mismatch === "device" ? 0 : 1);
    assert.equal(f.posts(), 0);
  });
}

for (const change of ["撤回工单", "转为私有"]) {
  test("[Issue #643] [AC-3] 等待时" + change + "，禁止执行下一条命令和提交", async t => {
    const f = await fixture(t);
    let revoked = false;
    let stopped = false;
    f.input.revalidateWorker = async () => { if (change === "撤回工单" && revoked) throw Error("已撤回"); };
    const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
      root: f.root, image: "fixture", timeoutMs: 5000,
      native: { repoId, start(_title, options, run, waiting) {
        options.onStarting?.();
        options.onThread?.("original");
        const finished = (async () => {
          await run("first", t.signal);
          waiting?.(true);
          revoked = true;
          if (change === "转为私有") f.makePrivate();
          waiting?.(false);
          await assert.rejects(run("forbidden", t.signal));
          stopped = true;
          return "needs-reconciliation" as const;
        })();
        return { finished, close() {}, output: () => undefined };
      } },
    });
    await assert.rejects(prepare(f.input, () => {}, t.signal));
    assert.equal(stopped, true);
    const calls = await readFile(join(f.root, "docker.calls"), "utf8");
    assert.match(calls, /first/);
    assert.doesNotMatch(calls, /forbidden/);
    assert.equal(f.posts(), 0);
    assert.ok(!f.trace.includes("saved"));
  });
}

for (const reason of ["cancel", "timeout"]) {
  test("[Issue #643] [AC-3] 原生开发中断不回退补丁或发布 " + reason, { timeout: 10000 }, async t => {
    const f = await fixture(t);
    const stop = new AbortController();
    let starts = 0, closes = 0, fallback = 0;
    const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
      root: f.root, image: "fixture", timeoutMs: 2000,
      native: { repoId, start(_title, options) {
        starts++;
        options.onStarting?.();
        options.onThread?.("original");
        let finish!: () => void;
        const finished = new Promise<"needs-reconciliation">(resolve => { finish = () => resolve("needs-reconciliation"); });
        if (reason === "cancel") stop.abort();
        return { finished, close() { closes++; finish(); }, output: () => undefined };
      } },
      startTask() { fallback++; throw Error("错误回退"); },
    });
    await assert.rejects(prepare(f.input, () => {}, stop.signal));
    assert.deepEqual([starts, closes, fallback, f.posts()], [1, 1, 0, 0]);
    assert.ok(!f.trace.includes("saved"));
  });
}

const image = process.env.SOULFLOW_TEST_NATIVE_IMAGE;
test("[Issue #643] [AC-4] 真实本机 Codex 看见测试失败并在同一线程修正后交付到隔离 Git", {
  skip: (!image || process.env.SOULFLOW_TEST_NATIVE_DEVELOPMENT !== "1") && "需启用真实模型和容器", timeout: 180_000,
}, async t => {
  assert.ok(image);
  const f = await fixture(t, true);
  const remote = await compareDevice(f, t, image);
  f.trace.length = 0;
  const runtime = createLocalCodexRuntime(1);
  const inbox = createCodexInbox(f.root, { limit: 1, answerMaxLength: 100 });
  t.after(async () => { await inbox.close(); runtime.close(); });
  const observed: string[] = [];
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), {
    root: f.root, image, timeoutMs: 120_000, startTask: () => assert.fail(),
    native: { repoId, start(title, options, run, waiting) {
      return inbox.startWorkspace(runtime, "personal", title, { ...options, onModel: model => t.diagnostic(model),
        onTokenUsage: usage => t.diagnostic(JSON.stringify(usage)) }, async (cmd, signal) => {
        const result = await run(cmd, signal);
        observed.push(...result.match(/^value=\d+$/gm) ?? []);
        return result;
      }, waiting);
    } },
  });
  const begin = performance.now();
  const prepared = await prepare(f.input, () => f.trace.push("connected"), t.signal);
  t.diagnostic(`本机至受检提交 ${Math.round(performance.now() - begin)} ms`);
  assert.deepEqual([observed[0], observed.at(-1)], ["value=2", "value=7"]);
  await verifyPublication(f, prepared, t.signal);
  assert.equal(runtime.snapshot().active, 0);
  assert.equal(remote.executionRevision, prepared.executionRevision);
  assert.equal(f.git(remote.workspace, "rev-parse", "HEAD^{tree}"), f.git(prepared.workspace, "rev-parse", "HEAD^{tree}"));
});

async function compareDevice(f: Awaited<ReturnType<typeof fixture>>, t: TestContext, image: string) {
  // 只替换 GitHub 传输。设备自己拉取同一个固定提交，经过派发池、设备实检及主机复验。
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const path = process.env.PATH;
  const targets = process.env.SOULFLOW_NATIVE_CODEX_TARGET;
  const device = queueDevice(id(2), { repo });
  const workers = createCodeWorkerPool(memory(), new Set([device.id]));
  const prepare = createIssueDeveloper(createDispatchMonitor("fixture"), { root: f.root, image, timeoutMs: 120_000, workers });
  const { startGuard: _guard, ...input } = f.input;
  await writeFile(join(f.root, "git"), [
    "#!/bin/sh",
    // 仅在测试替身里接受本地仓库。任何未映射的网络地址都不能发出请求。
    `GIT_ALLOW_PROTOCOL=file exec "${git}" -c "url.${pathToFileURL(f.remote)}.insteadOf=https://github.com/${repo}.git" "$@"`,
  ].join("\n"), { mode: 0o700 });
  process.env.PATH = f.root + ":" + path;
  process.env.SOULFLOW_NATIVE_CODEX_TARGET = f.targets;
  try {
    const begin = performance.now();
    const poll = workers.poll(device, t.signal);
    const result = prepare({ ...input, requireDevice: true }, () => {}, t.signal);
    const serve = async () => {
      const offer = await nextOffer(poll);
      assert.equal(await acceptOffer(workers, device, offer), 200);
      const receipt = await doWork(offer, f.root, image, 120_000, t.signal, async (message, at) => {
        assert.equal(workers.receipt(device, { ...message, id: offer.id, digest: offer.digest, at }), 200);
      }, () => {}, { attempt: 1, diagnostics: [], applying: false }, () => usage => t.diagnostic(JSON.stringify(usage)));
      assert.equal(receipt.phase, "tested");
      assert.equal(workers.receipt(device, { ...receipt, id: offer.id, digest: offer.digest, at: Date.now() }), 200);
    };
    const [remote] = await Promise.all([result, serve()]);
    t.diagnostic(`设备至主机受检提交 ${Math.round(performance.now() - begin)} ms`);
    assert.ok(remote.checked?.deviceRunReceipt);
    return remote;
  } finally {
    workers.close();
    process.env.PATH = path;
    if (targets === undefined) delete process.env.SOULFLOW_NATIVE_CODEX_TARGET;
    else process.env.SOULFLOW_NATIVE_CODEX_TARGET = targets;
  }
}
