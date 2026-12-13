import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { createGitHubDeliveryReviewer } from "../../../src/workbench/issue/pull-review.mts";
import {
  loadTrustedVerifications, readTrustedVerificationConfigs,
} from "../../../src/workbench/trusted-verification.mts";
import { sha, scope, fixture, mockReview } from "./fixtures.mts";

test("维护者验收包精确绑定版本、材料、Git 集成祖先与有效期", async t => {
  const f = await fixture(t), config = await f.write();
  const trusted = loadTrustedVerifications(readTrustedVerificationConfigs(JSON.stringify(config)), f.root, () => f.now);
  const current = trusted.observe("a/b", f.claim, scope);
  assert.equal(current?.evidence?.length, 2);
  assert.equal(current?.verification?.integration, f.integration);
  assert.doesNotMatch(JSON.stringify(current), /BINARY_IMAGE_FIXTURE|RAW_FILE_FIXTURE|manifest\.json/);
  assert.throws(() => readTrustedVerificationConfigs(JSON.stringify({ ...config, path: "manifest.json" })), /第 1 项无效/);
  assert.throws(() => loadTrustedVerifications({ ...config, sha256: sha("wrong") }, f.root), /第 1 项无效/);
  assert.equal(trusted.observe("elsewhere/repo", f.claim, scope), undefined);
  for (const changed of [
    { ...f.claim, pull: { ...f.claim.pull, number: 9, head: f.head, state: "OPEN", url: "fixture" } },
    { ...f.claim, pull: { ...f.claim.pull, head: f.integration, number: 8, state: "OPEN", url: "fixture" } },
    { ...f.claim, approval: { ...f.claim.approval, flowId: "flow", planId: "plan", issueRevision: sha("changed"), version: 1 } },
    { ...f.claim, approval: { ...f.claim.approval, flowId: "flow", planId: "plan", issueRevision: f.bundle.issueRevision, version: 2 } },
  ]) assert.equal(trusted.observe("a/b", changed, scope)?.evidence, undefined);
  assert.equal(trusted.observe("a/b", f.claim, { ...scope, criteria: scope.criteria.map(c => ({ ...c, expected: "changed" })) })?.evidence, undefined);
  assert.equal(loadTrustedVerifications(config, f.root, () => Date.parse(f.bundle.expiresAt)).observe("a/b", f.claim, scope)?.evidence, undefined);
  await writeFile(join(f.root, "evidence/observations.txt"), "tampered");
  assert.equal(trusted.observe("a/b", f.claim, scope)?.evidence, undefined);
  assert.throws(() => loadTrustedVerifications(config, f.root, () => f.now), /第 1 项无效/);
  await writeFile(join(f.root, "evidence/observations.txt"), "RAW_FILE_FIXTURE_NEVER_SENT");
  await rm(join(f.root, "evidence/fixture.png"));
  await symlink(join(f.root, "evidence/observations.txt"), join(f.root, "evidence/fixture.png"));
  assert.equal(trusted.observe("a/b", f.claim, scope)?.evidence, undefined);
  await rm(join(f.root, "evidence/fixture.png"));
  await writeFile(join(f.root, "evidence/fixture.png"), "BINARY_IMAGE_FIXTURE_NEVER_SENT");
  const unrelated = f.git("commit-tree", f.git("rev-parse", "HEAD^{tree}"), "-m", "unrelated fixture");
  const unrelatedConfig = await f.write({ ...f.bundle, integration: unrelated });
  assert.throws(() => loadTrustedVerifications(unrelatedConfig, f.root), /第 1 项无效/);
});

test("同一工作台的两份验收包逐单匹配和复核，材料变动只使对应工单失效", async t => {
  const a = await fixture(t), b = await fixture(t, 17);
  a.git("fetch", "-q", b.root, b.integration);
  const configA = await a.write(), configB = await b.write({ ...b.bundle, repo: "A/B", expiresAt: "2026-11-30T09:00:00.000Z" });
  let now = a.now;
  const both = loadTrustedVerifications(readTrustedVerificationConfigs(JSON.stringify([configA, configB])), a.root, () => now);
  const signal = new AbortController().signal;
  const evaluate = createGitHubDeliveryReviewer(a.root, () => scope, async (axis, packet, signal) => {
    const selected = packet.key.issue === a.claim.number ? a : b;
    const config = selected === a ? configA : configB;
    const proofs = packet.evidence.filter(entry => entry.id.startsWith("verification:run:"));
    assert.equal(proofs.length, scope.criteria.length);
    assert.equal(packet.key.verification?.digest, config.sha256);
    assert.ok(proofs.every(proof => proof.id.startsWith(`verification:run:${config.sha256}:`)
      && proof.text.includes(`夹具观测 ${selected.claim.number}：`)));
    assert.ok(!JSON.stringify(packet).includes(selected.root));
    return mockReview(axis, packet, signal);
  }, { repo: "a/b", bundle: both });
  const verify = (f: typeof a) => evaluate(f.claim, f.tracker, f.tracker.delivery, signal);
  const beforeB = both.observe("A/b", b.claim, scope, true);
  assert.equal((await verify(a))?.status, "pass");
  assert.equal((await verify(b))?.status, "pass");
  assert.equal(both.observe("elsewhere/repo", b.claim, scope), undefined);
  assert.equal(both.observe("a/b", { ...b.claim, number: 777 }, scope), undefined);
  assert.ok(b.claim.approval);
  const wrongApproval = { ...b.claim, approval: { ...b.claim.approval, issueRevision: a.bundle.issueRevision } };
  assert.match(both.observe("a/b", wrongApproval, scope)?.version ?? "", /^inactive:/);
  now = Date.parse(a.bundle.expiresAt);
  assert.match(both.observe("A/B", a.claim, scope)?.version ?? "", /^inactive:/);
  assert.deepEqual(both.observe("a/b", b.claim, scope, true), beforeB);
  now = a.now;
  await writeFile(join(a.root, "evidence/observations.txt"), "材料变化");
  assert.match(both.observe("a/b", a.claim, scope, true)?.version ?? "", /^inactive:/);
  assert.deepEqual(both.observe("a/b", b.claim, scope, true), beforeB);
  assert.throws(() => loadTrustedVerifications([configB, configA], a.root), /第 2 项无效/);
});

test("旧对象和等价数组保持一致，CLI 和自定义启动整组拒绝无效配置", async t => {
  const f = await fixture(t), second = await fixture(t, 17);
  f.git("fetch", "-q", second.root, second.integration);
  const config = await f.write(), secondConfig = await second.write();
  const cli = (value: unknown, enabled = true) => spawnSync(process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import { runWorkbenchCli } from ${JSON.stringify(new URL("../../../src/workbench/cli.mts", import.meta.url).href)};
      process.argv.push("--codex");
      await runWorkbenchCli((_delay, _live, _path, options) => {
        assert.equal(process.env.SOULFLOW_GITHUB_VERIFICATION_EVIDENCE, undefined);
        process.stdout.write(JSON.stringify(options.issueDelivery?.verificationBundle ?? null));
        return { listen() {}, close() {} };
      }, "localhost");
    `], { cwd: f.root, encoding: "utf8", env: {
      PATH: process.env.PATH ?? "", SOULFLOW_PROJECT_GITHUB_REPO: "a/b",
      SOULFLOW_PROJECT_PLAN: "AGENTS.md", SOULFLOW_GITHUB_CLAIMS: "1", SOULFLOW_GITHUB_CHECK_IMAGE: "fixture",
      SOULFLOW_GITHUB_ACCOUNTS: '{"personal":"member"}', SOULFLOW_GITHUB_CONVERSATION_DELIVERY: enabled ? "1" : "0",
      ...(value === undefined ? {} : { SOULFLOW_GITHUB_VERIFICATION_EVIDENCE: JSON.stringify(value) }),
    } });
  const start = (value?: Parameters<typeof loadTrustedVerifications>[0]) =>
    createWorkbenchServer(0, [f.root, () => assert.fail("夹具无需启动模型")], join(f.root, "workbench.sqlite"), {
      issueTracker: f.tracker,
      issueDelivery: { conversation: true, specs: new Map(), image: "fixture", timeoutMs: 1000, pollMs: 60_000,
        ...(value === undefined ? {} : { verificationBundle: value }) },
    });
  for (const value of [undefined, config, [config], [config, secondConfig]]) {
    const parsed = cli(value);
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.deepEqual(JSON.parse(parsed.stdout), value ?? null);
    const server = start(value);
    const closed = once(server, "workbenchClosed");
    server.close();
    await closed;
  }
  const observe = (value: typeof config | typeof config[]) => loadTrustedVerifications(value, f.root, () => f.now).observe("a/b", f.claim, scope, true);
  assert.deepEqual(observe([config]), observe(config));
  assert.match(cli(config, false).stderr, /需要启用对话工单交付/);
  for (const value of [null, [], [[config]], [config, { ...config, extra: "private-fixture" }], [{ ...config, path: "relative.json" }, config]]) {
    const invalid = cli(value);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /运行验收包/);
    assert.doesNotMatch(invalid.stderr, /private-fixture|relative\.json/);
  }
  // JS 启动调用者仍可能传入类型声明之外的 JSON 值。
  assert.throws(() => start(null as unknown as Parameters<typeof loadTrustedVerifications>[0]), /第 1 项无效/);
  const different = await second.write({ ...second.bundle, repo: "A/B", issue: f.claim.number });
  assert.throws(() => start([]), /数组不能为空/);
  for (const duplicate of [[config, config], [config, different]]) {
    assert.throws(() => start(duplicate), /第 2 项与第 1 项的工单绑定重复/);
  }
  for (const pair of [[{ ...config, sha256: sha("wrong") }, different], [config, { ...different, path: "relative.json" }]]) {
    assert.throws(() => start(pair), error => error instanceof Error && /项无效/.test(error.message)
      && !error.message.includes(f.root) && !error.message.includes("relative.json"));
  }
});
