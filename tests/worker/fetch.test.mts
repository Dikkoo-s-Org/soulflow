import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { contentDigest } from "../../src/execution/code-worker/protocol.mts";
import { doWork } from "../../src/workbench/device/execute.mts";
import { id } from "./fixtures.mts";

// 只在进程边界注入传输故障。成功路径由本地 Git 按真实提交浅拉取，禁止联网。
const shim = `#!/bin/sh
case " $* " in
  *" fetch "*)
    printf '%s\\n' "$*" >> "$FETCH_TRACE"
    if [ -n "$FETCH_ERROR" ] && { [ "$FETCH_ALWAYS" = yes ] || [ "$(wc -l < "$FETCH_TRACE")" -eq 1 ]; }; then
      echo "$FETCH_ERROR" >&2
      exit 128
    fi ;;
esac
PATH="$ORIGINAL_PATH" exec git "$@"
`;

test("[AC-2] [Issue #577] 设备只在原工单取源码时恢复短暂故障", async t => {
  const root = await mkdtemp(join(tmpdir(), "souflow-fetch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = await mkdtemp(join(root, "repo-"));
  const bin = await mkdtemp(join(root, "bin-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8" }).trim();
  const path = "main.mts", text = "export const ready = true;\n";
  await writeFile(join(repo, path), text);
  git("init", "-q", "--template=");
  git("add", path);
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const revision = git("rev-parse", "HEAD");
  await writeFile(join(bin, "git"), shim, { mode: 0o700 });
  const trace = join(root, "calls");
  const unavailable = "fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 503";
  const env = { PATH: bin + ":" + process.env.PATH, ORIGINAL_PATH: process.env.PATH ?? "", FETCH_TRACE: trace,
    FETCH_ERROR: "", FETCH_ALWAYS: "", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${pathToFileURL(repo).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/a/b.git", GIT_ALLOW_PROTOCOL: "file", SOULFLOW_CODE_WORKER_RETRY_MS: "100" };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, env);

  for (const example of [
    { name: "正常拉取", error: "", count: 1, start: true },
    { name: "临时服务不可用", error: unavailable, count: 2, start: true },
    { name: "持续断流", error: "error: RPC failed; curl 56 Recv failure: Connection reset by peer", count: 2, always: true },
    { name: "拒绝访问", error: unavailable.replace("503", "403"), count: 1 },
    { name: "未知故障", error: "fatal: not our ref", count: 1 },
    { name: "等待时取消", error: unavailable, count: 1, cancel: true },
    { name: "恢复后摘要不符", error: unavailable, count: 2, stale: true },
    { name: "恢复后许可失效", error: unavailable, count: 2, denied: true },
  ]) await t.test(example.name, async () => {
    await writeFile(trace, "");
    process.env.FETCH_ERROR = example.error;
    process.env.FETCH_ALWAYS = example.always ? "yes" : "no";
    const stop = new AbortController();
    const events: string[] = [];
    const offer = { id: id(1), version: 1, digest: contentDigest("offer"), startVersion: contentDigest("guard"),
      work: { repo: "a/b", issue: 577, revision, upstream: [], issueRevision: contentDigest("issue"),
        plan: { flowId: id(2), version: 1, flowDigest: contentDigest("flow"), batchDigest: contentDigest("batch") },
        files: [{ path, sha256: contentDigest(example.stale ? "wrong" : text) }], instructions: "fixture", context: "{}" } };
    const failure = doWork(offer, root, "unused", 5000, stop.signal, async () => assert.fail("不应发布"),
      () => {}, { diagnostics: [], attempt: 1, applying: false }, () => () => {}, () => {
        events.push("start");
        throw Error("止于模型入口");
      }, async round => {
        events.push("permit-" + round);
        if (example.denied) throw Error("许可失效");
        return async () => {};
      });
    const done = assert.rejects(failure, example.start ? /止于模型入口/ : example.stale ? /文件与工单不同/
      : example.denied ? /许可失效/ : example.cancel ? /abort/i : /Command failed/);
    if (example.cancel) {
      for (let i = 0; i < 100 && !await readFile(trace, "utf8"); i++) await sleep(5);
      stop.abort();
    }
    await done;
    const calls = (await readFile(trace, "utf8")).trim().split("\n");
    assert.equal(calls.length, example.count);
    assert.equal(new Set(calls).size, 1);
    assert.ok(calls[0]?.endsWith("https://github.com/a/b.git " + revision));
    assert.deepEqual(events, example.start ? ["permit-1", "start"] : example.denied ? ["permit-1"] : []);
    assert.equal((await readdir(root)).some(name => name.startsWith("issue-")), false);
  });
});
