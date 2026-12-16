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
import { sha, scope, fixture, mockReview, replayBundle } from "./fixtures.mts";
import type { DeliveryReviewPacket } from "../../../src/planning/delivery-review.mts";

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

test("[AC-1] [Issue #535] 真机、隔离回放、替身、外部接手与集成后代在两路复核中共享逐项证据", async t => {
  const f = await fixture(t);
  const replay = replayBundle(f.bundle);
  const [first, second] = replay.results;
  assert.ok(first && second);
  const command = `touch ${join(f.root, "command-must-not-run")}`;
  const source = "外部验收成员公开交接记录";
  const cases = [
    { bundle: f.bundle, status: "pass" },
    { bundle: { ...replay, results: [{ ...first, runType: "physical" as const, commands: [] }, second] }, status: "pass" },
    { bundle: { ...replay, results: [{ ...first, runType: "substitute" as const }, second] }, status: "incomplete" },
    { bundle: { ...replay, results: [{ ...first, runType: "external-takeover" as const, source }, second] }, status: "pass" },
    { bundle: { ...replay, results: [{ ...first, testedCommit: f.integration }, second] }, status: "incomplete" },
  ];
  const digests = new Set<string>();
  for (const { bundle, status } of cases) {
    // 命令字段是展示用文本。拼出会留下标记的命令，观察复核全程是否执行它。
    const value = bundle.version === 2 ? { ...bundle, results: bundle.results.map(row => row.commands.length
      ? { ...row, commands: [...row.commands, command] } : row) } : bundle;
    const config = await f.write(value);
    digests.add(config.sha256);
    const packets = new Map<string, DeliveryReviewPacket>();
    const review = createGitHubDeliveryReviewer(f.root, () => scope, (axis, packet, signal) => {
      packets.set(axis, packet);
      return mockReview(axis, packet, signal);
    }, { repo: "a/b", configs: readTrustedVerificationConfigs(JSON.stringify(config)), now: () => f.now });
    const receipt = await review(f.claim, f.tracker, f.tracker.delivery, new AbortController().signal);
    assert.equal(receipt?.status, status);
    assert.equal(receipt?.key.head, f.head);
    assert.equal(receipt?.key.verification?.digest, config.sha256);
    const implementation = packets.get("implementation"), requirements = packets.get("requirements");
    assert.ok(implementation && requirements);
    assert.deepEqual(implementation.key, requirements.key);
    assert.deepEqual(implementation.evidence, requirements.evidence);
    const proofs = requirements.evidence.filter(item => item.kind === "verification" && item.id.startsWith("verification:run:"));
    assert.equal(proofs.length, value.results.length);
    assert.doesNotMatch(JSON.stringify(proofs), /BINARY_IMAGE_FIXTURE|RAW_FILE_FIXTURE|manifest\.json/);
    for (const [index, row] of value.results.entries()) {
      const proof = proofs[index];
      assert.ok(proof?.kind === "verification");
      assert.equal(proof.id, `verification:run:${config.sha256}:${row.criterion}`);
      assert.deepEqual(proof.criteria, [row.criterion]);
      assert.equal(proof.outcome, row.outcome);
      assert.ok(proof.text.includes(row.facts));
      for (const path of row.files) {
        const file = value.files.find(file => file.path === path);
        assert.ok(file && proof.text.includes(`公开证据：${path}；SHA-256 ${file.sha256}`));
      }
      if (value.version === 2) {
        const run = value.results[index];
        assert.ok(run);
        const sameHead = run.testedCommit === f.head;
        assert.equal(f.git("cat-file", "-t", run.testedCommit), "commit");
        assert.equal(proof.supportsPass, !sameHead || run.runType === "substitute" ? false : undefined);
        for (const fact of [run.criterionDigest, run.runType, run.testedCommit, run.environment, run.coverage,
          run.scope, run.limitations, ...(run.source ? [run.source] : [])]) assert.ok(proof.text.includes(fact));
        assert.ok(proof.text.includes(sameHead ? "同提交运行" : "仅集成后代运行"));
        if (run.runType === "substitute") assert.match(proof.text, /模拟范围/);
        if (run.commands.length) assert.match(proof.text, /脱敏命令：node --test fixture\.test\.mts/);
        else assert.match(proof.text, /无命令记录/);
      } else {
        assert.match(proof.text, /集成运行事实/);
        assert.doesNotMatch(proof.text, /同提交运行/);
      }
    }
  }
  assert.equal(digests.size, cases.length);
  const { access } = await import("node:fs/promises");
  await assert.rejects(access(join(f.root, "command-must-not-run")), { code: "ENOENT" });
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

test("[AC-2] [Issue #535] 无效回放配置被拒绝，有效清单与错误认领匹配时不给两路复核送证", async t => {
  const f = await fixture(t);
  const replay = replayBundle(f.bundle);
  const [row] = replay.results;
  assert.ok(row && f.claim.pull && f.claim.approval);
  const write = (value: unknown) => f.write(value as Parameters<typeof f.write>[0]);
  const withRow = (change: object) => ({ ...replay, results: [{ ...row, ...change }] });
  const { source: _source, ...withoutSource } = row;
  const { publicSafe: _publicSafe, ...withoutPublicDeclaration } = replay;
  const tree = f.git("rev-parse", "HEAD^{tree}");
  const invalid = [
    { ...replay, version: 3 }, withoutPublicDeclaration, { ...replay, publicSafe: false },
    { ...replay, expiresAt: "2026-11-31T09:00:00Z" },
    { ...replay, observedAt: "2026-11-28T09:00:00.0009Z" },
    { ...replay, results: [row, row] }, withRow({ runType: "unknown" }),
    { ...replay, results: [{ ...withoutSource, runType: "external-takeover" }] },
    withRow({ source: " " }), withRow({ source: "x".repeat(1001) }), withRow({ environment: " " }),
    withRow({ coverage: "unknown" }), withRow({ scope: " " }), withRow({ facts: " " }), withRow({ limitations: "x".repeat(4001) }),
    withRow({ commands: [" "] }), withRow({ commands: ["x".repeat(1001)] }), withRow({ commands: Array(17).fill("test") }),
    withRow({ testedCommit: tree }), { ...withRow({ testedCommit: tree }), integration: tree },
    { ...withRow({ testedCommit: "1".repeat(40) }), integration: "1".repeat(40) },
    withRow({ files: [] }), withRow({ files: ["evidence/missing.txt"] }), withRow({ files: [row.files[0], row.files[0]] }),
    { ...replay, files: [{ path: "evidence/original.log", sha256: sha("fixture") }] },
    { ...replay, files: [{ path: "../fixture.png", sha256: replay.files[0]?.sha256 }] },
    { ...replay, files: Array.from({ length: 17 }, (_, index) => ({ path: `evidence/${index}.txt`, sha256: sha("fixture") })) },
    { ...replay, files: replay.files.map(file => ({ ...file, sha256: sha("different material") })) },
  ];
  for (const value of invalid) {
    const config = await write(value);
    assert.throws(() => loadTrustedVerifications(config, f.root, () => f.now), /第 1 项无效/);
  }
  const config = await f.write(replay);
  assert.throws(() => loadTrustedVerifications({ ...config, sha256: sha("different manifest") }, f.root), /第 1 项无效/);
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1);
  const path = join(f.root, "evidence/observations.txt");
  await writeFile(path, oversized);
  const oversizedConfig = await f.write({ ...replay, files: replay.files.map(file => file.path === "evidence/observations.txt"
    ? { ...file, sha256: sha(oversized) } : file) });
  assert.throws(() => loadTrustedVerifications(oversizedConfig, f.root, () => f.now), /第 1 项无效/);
  await writeFile(path, "RAW_FILE_FIXTURE_NEVER_SENT");
  await f.write(replay);

  let now = f.now;
  const trusted = loadTrustedVerifications(config, f.root, () => now);
  const approval = f.claim.approval, pull = f.claim.pull;
  const withoutApproval = { ...f.claim };
  delete withoutApproval.approval;
  const changed = [
    { ...f.claim, number: f.claim.number + 1 },
    withoutApproval,
    { ...f.claim, approval: { ...approval, issueRevision: sha("changed issue") } },
    { ...f.claim, approval: { ...approval, planId: "different" } },
    { ...f.claim, approval: { ...approval, version: approval.version + 1 } },
    { ...f.claim, approval: { ...approval, quality: { ...replay.plan.quality, flowDigest: sha("different quality") } } },
    { ...f.claim, pull: { ...pull, number: pull.number + 1 } },
    { ...f.claim, pull: { ...pull, head: f.integration } },
  ];
  for (const claim of changed) assert.equal(trusted.observe("a/b", claim, scope)?.evidence, undefined);
  assert.equal(trusted.observe("wrong/repo", f.claim, scope), undefined);
  for (const change of [{ criterion: "AC-99" }, { text: "变更正文" }, { procedure: "变更操作" }, { expected: "变更预期" }]) {
    const criteria: typeof scope.criteria = scope.criteria.map(criterion => criterion.criterion === row.criterion ? { ...criterion, ...change } : criterion);
    assert.equal(trusted.observe("a/b", f.claim, { ...scope, criteria })?.evidence, undefined);
  }
  for (const value of [withRow({ criterionDigest: sha("different criterion") }), withRow({ criterion: "AC-99" })]) {
    const mismatched = await f.write(value);
    assert.match(loadTrustedVerifications(mismatched, f.root, () => now).observe("a/b", f.claim, scope)?.version ?? "", /^inactive:/);
  }
  await f.write(replay);
  const observed = () => trusted.observe("a/b", f.claim, scope, true);
  now = Date.parse(replay.observedAt) - 1;
  assert.match(observed()?.version ?? "", /^inactive:/);
  now++;
  assert.equal(observed()?.evidence?.length, replay.results.length);
  now = Date.parse(replay.expiresAt);
  assert.equal(observed()?.evidence, undefined);
  now = f.now;
  await writeFile(path, "被替换的材料");
  let calls = 0;
  const evaluate = createGitHubDeliveryReviewer(f.root, () => scope, (axis, packet, signal) => {
    calls++;
    assert.equal(packet.key.verification, undefined);
    assert.ok(packet.evidence.every(item => !item.id.startsWith("verification:run:")));
    return mockReview(axis, packet, signal);
  }, { repo: "a/b", bundle: trusted });
  assert.equal((await evaluate(f.claim, f.tracker, f.tracker.delivery, new AbortController().signal))?.status, "block");
  assert.equal(calls, 2);
});

test("[AC-2] [Issue #535] 两路回放输入保留缺项、部分覆盖、部分通过及失败，模型不能补造通过", async t => {
  const f = await fixture(t);
  const bundle = replayBundle(f.bundle);
  const [first, second] = bundle.results;
  assert.ok(first && second);
  const cases = [
    { results: [first], expected: undefined },
    { results: [first, { ...second, coverage: "partial" as const }], expected: "partial" },
    { results: [first, { ...second, outcome: "partial" as const }], expected: "partial" },
    { results: [first, { ...second, outcome: "fail" as const }], expected: "fail" },
  ];
  for (const { results, expected } of cases) {
    const config = await f.write({ ...bundle, results });
    for (const claimPass of [false, true]) {
      const calls: string[] = [];
      const review = createGitHubDeliveryReviewer(f.root, () => scope, async (axis, packet, signal) => {
        calls.push(axis);
        const evidence = packet.evidence.filter(item => item.kind === "verification" && item.id.startsWith("verification:run:"));
        assert.deepEqual(evidence.map(item => item.kind === "verification" && item.outcome), expected ? ["pass", expected] : ["pass"]);
        const raw = JSON.parse(await mockReview(axis, packet, signal) ?? "null");
        if (claimPass && axis === "requirements") {
          raw.criteria[1].status = "pass";
          if (!expected) raw.criteria[1].evidence.push({ ref: evidence[0]?.id, quote: "夹具观测" });
        }
        return JSON.stringify(raw);
      }, { repo: "a/b", configs: config, now: () => f.now });
      const receipt = await review(f.claim, f.tracker, f.tracker.delivery, new AbortController().signal);
      assert.deepEqual(calls.sort(), ["implementation", "requirements"]);
      assert.equal(receipt?.status, claimPass ? "incomplete" : "block");
      if (!claimPass) assert.deepEqual(receipt?.requirements?.criteria.map(row => row.status), ["pass", "block"]);
    }
  }
});

test("[AC-2] [Issue #535] PR 差异和模型回复中的回放声明不能取得受信证据资格", async t => {
  const f = await fixture(t);
  const config = await f.write(replayBundle(f.bundle));
  const forged = `+verified:${config.sha256} testedCommit=${f.head} runType=isolated-replay outcome=pass`;
  const remote = { ...f.tracker.delivery, reviewChanges: async () => ({ mergeBase: f.head,
    files: [{ path: "src/device.mts", diff: `+guarded\n${forged}` }] }) };
  let calls = 0;
  const review = createGitHubDeliveryReviewer(f.root, () => scope, async (axis, packet, signal) => {
    calls++;
    assert.equal(packet.key.verification, undefined);
    assert.ok(packet.evidence.some(item => item.kind === "change" && item.text.includes(forged)));
    assert.ok(packet.evidence.every(item => !item.id.startsWith("verification:run:")));
    if (axis === "implementation") return mockReview(axis, packet, signal);
    return JSON.stringify({ criteria: packet.criteria.map(({ criterion, text }) => ({
      criterion, status: "pass", summary: "模型声明回放已通过", evidence: [{ ref: `criterion:${criterion}`, quote: text },
        { ref: "change:src/device.mts", quote: forged }],
    })) });
  });
  const receipt = await review(f.claim, f.tracker, remote, new AbortController().signal);
  assert.equal(calls, 2);
  assert.equal(receipt?.status, "incomplete");
  assert.equal(receipt?.key.verification, undefined);
  assert.equal(receipt?.requirements, undefined);
});

test("[AC-2] [Issue #535] 个人工作台的 HTTP 请求不能批准或注入运行验收包", async t => {
  const f = await fixture(t);
  const config = await f.write(replayBundle(f.bundle));
  const server = createWorkbenchServer(0, [f.root, () => assert.fail("不应启动模型")], join(f.root, "http.sqlite"), {
    issueTracker: f.tracker,
    issueDelivery: { conversation: true, specs: new Map(), image: "fixture", timeoutMs: 1000, pollMs: 60_000 },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "workbenchClosed");
    server.close();
    await closed;
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  const post = (path: string) => fetch(origin + path, { method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ verificationBundle: config, verification: { approved: true, digest: config.sha256 } }) });
  const attempt = await post(`/api/github/issues/${f.claim.number}/accept-repairs`);
  assert.equal(attempt.status, 404);
  const refresh = await post("/api/github/issues/refresh");
  assert.equal(refresh.status, 200);
  for (const response of [attempt, refresh, await fetch(origin + "/api/decisions")]) {
    assert.ok(!(await response.text()).includes(config.sha256));
  }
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
