import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codeEditFileHardLimit, legacyCodeEditFileBytes, } from "../../src/config/runtime.mts";
import { applyLocalCodeChanges, readEditableFile, replayLocalCodePatch } from "../../src/execution/local-code-changes.mts";
import { exec, guide } from "./fixtures.mts";

test("[AC-3] [Issue #517] qualitySources reads every explicitly budgeted frozen file and exposes missing or lower-budget results", async t => {
  const { qualitySources } = await import("../../src/connections/git/sources.mts");
  const dir = await mkdtemp(join(tmpdir(), "souflow-517-frozen-sources-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prior = process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES;
  process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES = "64";
  t.after(() => {
    if (prior === undefined) delete process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES;
    else process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES = prior;
  });
  const paths = Array.from({ length: 44 }, (_, index) => `src/source-${index}.mts`);
  const expected = Object.fromEntries(paths.map((path, index) => [path, `export const frozen = ${index};\n`]));
  await mkdir(join(dir, "src"));
  await Promise.all(paths.map(path => writeFile(join(dir, path), expected[path] as string)));
  const git = (...args: string[]) => exec("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args]);
  await git("init", "-q");
  await git("add", "src");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "freeze");
  const revision = (await git("rev-parse", "HEAD")).stdout.trim();
  await Promise.all(paths.map(path => writeFile(join(dir, path), "export const workspaceOnly = true;\n")));
  const signal = new AbortController().signal;
  const read = (requested: string[], budget = 1048576) => qualitySources(dir, revision, requested, signal, budget, 1048576);
  const complete = await read(paths);
  assert.equal(paths.length, 44);
  assert.equal(Object.keys(complete).length, 44);
  assert.deepEqual(complete, expected);
  const missing = "src/missing.mts";
  const incomplete = await read([...paths.slice(0, -1), missing]);
  assert.equal(Object.keys(incomplete).length, 43);
  assert.equal(Object.hasOwn(incomplete, missing), false);
  const bytes = Object.values(expected).reduce((sum, content) => sum + Buffer.byteLength(content), 0);
  assert.deepEqual(await read(paths, bytes), expected);
  assert.ok(Object.keys(await read(paths, bytes - 1)).length < 44);
  process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES = "20";
  assert.equal(Object.keys(await read(paths)).length, 20);
});

test("[AC-3] [Issue #517] 合成固定版本的 32 加 12 文件经交付入口完整读取，缺失或低预算阻止复核", async t => {
  const { qualitySources } = await import("../../src/connections/git/sources.mts");
  const { planConversationDelivery, MissingBatchSources } = await import("../../src/planning/conversation/delivery-loop.mts");
  const { createConversationDelivery } = await import("../../src/workbench/conversation/delivery.mts");
  const { currentDevelopmentPlan } = await import("../../src/planning/conversation/flow.mts");
  const { readGitHubSelection } = await import("../../src/planning/github-selection.mts");
  const { readyQualityFlow, passingQualityReview } = await import("../fixtures/planning-quality.mts");
  const { makeIssue, up } = await import("../conversation/fixtures/batch.mts");
  const dir = await mkdtemp(join(tmpdir(), "souflow-517-delivery-sources-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const prior = process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES;
  process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES = "64";
  t.after(() => {
    if (prior === undefined) delete process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES;
    else process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES = prior;
  });
  const edits = Array.from({ length: 32 }, (_, index) => `src/edit-${index}.mts`);
  const sources = Array.from({ length: 12 }, (_, index) => `src/read-${index}.mts`);
  const requested = [...edits, ...sources];
  const expected = Object.fromEntries(requested.map((path, index) => [path, `export const frozen = ${index};\n`]));
  await mkdir(join(dir, "src"));
  await Promise.all(requested.map(path => writeFile(join(dir, path), expected[path] as string)));
  const git = (...args: string[]) => exec("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args]);
  await git("init", "-q");
  await git("add", "src");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "freeze");
  const revision = (await git("rev-parse", "HEAD")).stdout.trim();
  await Promise.all(requested.map(path => writeFile(join(dir, path), "export const workspaceOnly = true;\n")));
  const flow = await readyQualityFlow();
  flow.project = { repository: { revision, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const plan = currentDevelopmentPlan(flow);
  assert.ok(plan);
  const issue = makeIssue(1);
  const selection = readGitHubSelection(JSON.stringify({ issues: [{ ...up, files: edits, sourcePaths: sources }] }),
    [issue], new Set(edits), ["AC-1"], new Set(requested));
  const totalBytes = Object.values(expected).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  const signal = new AbortController().signal;
  for (const scenario of ["complete", "missing", "bytes", "files"] as const) {
    const saved: { status: string }[] = [];
    let reviews = 0;
    let reads = 0;
    let received: Record<string, string> = {};
    process.env.SOULFLOW_QUALITY_SOURCE_MAX_FILES = scenario === "files" ? "20" : "64";
    const proposal = { id: `capacity-517-${scenario}`, flowId: flow.id, actor: "member", planId: plan.id,
      version: plan.version, base: revision, items: [], status: "selecting" as const, createdAt: 1 };
    const execution = planConversationDelivery({
      proposal, flow, snapshot: structuredClone(flow), planText: "冻结计划", reuse: false,
      suggest: async () => [issue], select: async () => selection,
      review: async packet => {
        reviews++;
        assert.equal(scenario, "complete");
        assert.deepEqual(received, expected);
        return passingQualityReview(packet, signal);
      },
      readSources: async (base, paths, cancellation) => {
        reads++;
        assert.equal(base, revision);
        assert.equal(cancellation, signal);
        assert.deepEqual(paths, requested);
        const actualPaths = scenario === "missing" ? [...paths.slice(0, -1), "src/missing.mts"] : paths;
        received = await qualitySources(dir, base, actualPaths, cancellation,
          scenario === "bytes" ? totalBytes - 1 : totalBytes, 1048576);
        return received;
      },
      planned: undefined, signal,
      publicationValidator: () => () => assert.fail("现有选单不应发布新工单"),
      save: value => { saved.push({ status: value.status }); return true; }, track() {},
    });
    if (scenario === "complete") {
      await execution;
      assert.equal(Object.keys(received).length, 44);
      assert.deepEqual(received, expected);
      assert.equal(reviews, 1);
      assert.equal(saved.at(-1)?.status, "pending");
    } else {
      await assert.rejects(execution, MissingBatchSources);
      assert.ok(requested.some(path => !Object.hasOwn(received, path)));
      assert.equal(reviews, 0);
      assert.ok(saved.every(value => value.status !== "pending" && value.status !== "submitted"));
    }
    assert.equal(reads, 1);

    const stored = new Map<string, import("../../src/workbench/conversation/delivery.mts").IssueProposal>();
    const effects = { claims: 0, reviews: 0, reads: 0 };
    type Proposal = import("../../src/workbench/conversation/delivery.mts").IssueProposal;
    let finish: (proposal: Proposal) => void = () => {};
    const terminal = new Promise<Proposal>(resolve => { finish = resolve; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const service = createConversationDelivery({
      permits: () => true,
      suggest: async () => [issue],
      claimApproved: async () => {
        effects.claims++;
        assert.fail("准备及缺失源码处理不得认领工单");
      },
    }, {
      load: () => [...stored.values()],
      save(id, value) {
        const snapshot = structuredClone(value);
        stored.set(id, snapshot);
        if (snapshot.status !== "selecting" && snapshot.status !== "reviewing") finish(snapshot);
        return true;
      },
    }, async () => selection, async packet => {
      effects.reviews++;
      assert.equal(scenario, "complete");
      return passingQualityReview(packet, signal);
    }, async (base, paths, cancellation) => {
      effects.reads++;
      assert.equal(base, revision);
      assert.deepEqual(paths, requested);
      const actualPaths = scenario === "missing" ? [...paths.slice(0, -1), "src/missing.mts"] : paths;
      return qualitySources(dir, base, actualPaths, cancellation,
        scenario === "bytes" ? totalBytes - 1 : totalBytes, 1048576);
    });
    try {
      assert.equal(service.begin(flow, "冻结计划"), true);
      const latest = await Promise.race([
        terminal,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${scenario}：交付入口未在60秒内保存终态；当前状态为 ${[...stored.values()].at(-1)?.status ?? "未保存"}`)), 60_000);
        }),
      ]);
      assert.equal(latest.status, scenario === "complete" ? "pending" : "uncertain", latest.error);
      assert.deepEqual(effects, { claims: 0, reviews: scenario === "complete" ? 1 : 0, reads: 1 });
      if (scenario !== "complete") assert.equal(latest.failureReason, "missing-batch-sources");
    } finally {
      clearTimeout(timer);
      await service.close();
    }
    assert.equal(effects.claims, 0);
  }
});

test("the process reads local .env and inherited settings take precedence", async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-dispatch-env-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const local = {
    SOULFLOW_DISPATCH_TICKET_OUTPUT_MAX_BYTES: "1428",
    SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES: "230000",
    SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: "131072",
    SOULFLOW_QUALITY_SOURCE_MAX_FILES: "18",
    SOULFLOW_QUALITY_SOURCE_GIT_TIMEOUT_MS: "6500",
  };
  await writeFile(join(dir, ".env"), Object.entries(local).map(([key, value]) => `${key}=${value}\n`).join(""));
  const runtime = new URL("../../src/config/runtime.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { loadLocalEnv, dispatchTicketOutputBytes, qualitySourceInputBytes, qualitySourceFileBytes, qualitySourceMaxFiles,
      qualitySourceGitTimeoutMs } from ${JSON.stringify(runtime)};
    loadLocalEnv();
    const readers = [dispatchTicketOutputBytes, qualitySourceInputBytes, qualitySourceFileBytes, qualitySourceMaxFiles, qualitySourceGitTimeoutMs];
    process.stdout.write(JSON.stringify({ configured: readers.map(read => read()), defaults: readers.map(read => read({})) }));
  `];
  const env = { ...process.env };
  for (const key of Object.keys(local)) delete env[key];
  const defaults = [524288, 327680, 131072, 20, 10000];
  assert.deepEqual(JSON.parse((await exec(process.execPath, args, { cwd: dir, env })).stdout),
    { configured: [1428, 230000, 131072, 18, 6500], defaults });
  assert.deepEqual(JSON.parse((await exec(process.execPath, args, {
    cwd: dir, env: { ...env, SOULFLOW_DISPATCH_TICKET_OUTPUT_MAX_BYTES: "2856", SOULFLOW_QUALITY_SOURCE_INPUT_MAX_BYTES: "280000",
      SOULFLOW_QUALITY_SOURCE_FILE_MAX_BYTES: "98304", SOULFLOW_QUALITY_SOURCE_MAX_FILES: "16", SOULFLOW_QUALITY_SOURCE_GIT_TIMEOUT_MS: "3000" },
  })).stdout), { configured: [2856, 280000, 98304, 16, 3000], defaults });
  await assert.rejects(exec(process.execPath, args, {
    cwd: dir, env: { ...env, SOULFLOW_QUALITY_SOURCE_MAX_FILES: "0" },
  }), /SOULFLOW_QUALITY_SOURCE_MAX_FILES/);
});

test("编辑器按配置修改和复验大文件，补丁体积仍按实际差异计算", async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-edit-file-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = "src/source.mts";
  const content = `${"// 大文件的原有内容\n".repeat(24_000)}export const status = 1;\n`;
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, path), content);
  const git = (...args: string[]) => exec("git", ["-C", dir, "-c", "core.hooksPath=/dev/null", ...args]);
  await git("init", "-q");
  await git("add", path);
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const head = (await git("rev-parse", "HEAD")).stdout.trim();
  const module = new URL("../../src/execution/local-code-changes.mts", import.meta.url).href;
  const evidence = new URL("../../src/execution/candidate/snapshot.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { applyLocalCodeChanges, readEditableFile } from ${JSON.stringify(module)};
    import { readCandidateSnapshot } from ${JSON.stringify(evidence)};
    const path = ${JSON.stringify(path)};
    const file = await readEditableFile(process.cwd(), path);
    const applied = await applyLocalCodeChanges(process.cwd(), process.cwd(), new Map([[path, file]]),
      [{ path, before: "export const status = 1;", after: "export const status = 2;" }]);
    const candidate = await readCandidateSnapshot(process.cwd(), ${JSON.stringify(head)}, [path], new AbortController().signal);
    if (candidate.files.length !== 1 || applied.changes[0]?.after !== candidate.files[0].after) throw Error("大文件改动未被正确复验");
    process.stdout.write(String(Buffer.byteLength(file.content)));
  `];
  const enabled = { ...process.env, SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(Buffer.byteLength(content)) };
  assert.equal((await exec(process.execPath, args, { cwd: dir, env: enabled })).stdout, String(Buffer.byteLength(content)));
  await assert.rejects(exec(process.execPath, args, { cwd: dir,
    env: { ...enabled, SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(legacyCodeEditFileBytes) } }), /普通文本文件/);
  await assert.rejects(exec(process.execPath, args, { cwd: dir,
    env: { ...enabled, SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(codeEditFileHardLimit + 1) } }), /SOULFLOW_CODE_EDIT_FILE_MAX_BYTES/);
});

test("放宽单文件上限后仍限制同一任务读取的源码总量", async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-edit-group-limit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const content = "a".repeat(codeEditFileHardLimit / 2 + 1);
  await Promise.all(["first.mts", "second.mts"].map(path => writeFile(join(dir, path), content)));
  const module = new URL("../../src/execution/local-code-changes.mts", import.meta.url).href;
  const args = ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { readEditableFiles } from ${JSON.stringify(module)};
    await readEditableFiles(process.cwd(), ["first.mts", "second.mts"]);
  `];
  await assert.rejects(exec(process.execPath, args, { cwd: dir, env: { ...process.env,
    SOULFLOW_CODE_EDIT_FILE_MAX_BYTES: String(codeEditFileHardLimit) } }), /文件合计超过源码传输容量/);
});

test("code edits validate every path and anchor before changing a snapshot and emit an applicable patch", async t => {
  const target = await mkdtemp(join(tmpdir(), "souflow-code-edits-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  const workspace = join(target, "source");
  const destination = join(target, "integration");
  await mkdir(join(workspace, "docs"), { recursive: true });
  await mkdir(join(destination, "docs"), { recursive: true });
  await writeFile(join(workspace, guide), "before\nrepeated repeated\n");
  await writeFile(join(destination, guide), "before\nrepeated repeated\n");
  await symlink(join(destination, guide), join(workspace, "docs", "linked.md"));
  await assert.rejects(readEditableFile(workspace, "docs/linked.md"), /普通文本/);
  const original = await readEditableFile(workspace, guide);
  const files = new Map([[guide, original]]);
  const edit = { path: guide, before: "before", after: "after" };
  await assert.rejects(applyLocalCodeChanges(target, workspace, files, [edit, { ...edit, path: "../unapproved.md" }]), /未获批准/);
  await assert.rejects(applyLocalCodeChanges(target, workspace, files, [{ ...edit, after: "[已隐藏凭据]" }]), /已脱敏内容/);
  await assert.rejects(applyLocalCodeChanges(target, workspace, files, [{ ...edit, before: "repeated" }]), /唯一匹配/);
  assert.equal(await readFile(join(workspace, guide), "utf8"), original.content);
  const result = await applyLocalCodeChanges(target, workspace, files, [edit]);
  assert.deepEqual(result.files, [guide]);
  await exec("git", ["-C", destination, "apply", "--check", "-p2", result.patchPath]);
  await exec("git", ["-C", destination, "apply", "-p2", result.patchPath]);
  assert.equal(await readFile(join(workspace, guide), "utf8"), "after\nrepeated repeated\n");
  assert.equal(await readFile(join(destination, guide), "utf8"), "after\nrepeated repeated\n");
});

test("replays a verified patch across umask differences and rejects executable-mode changes", async t => {
  const target = await mkdtemp(join(tmpdir(), "souflow-code-mode-"));
  t.after(() => rm(target, { recursive: true, force: true }));
  const source = join(target, "source");
  const successor = join(target, "successor");
  for (const workspace of [source, successor]) {
    await mkdir(join(workspace, "docs"), { recursive: true });
    await writeFile(join(workspace, guide), "before\n");
    await chmod(join(workspace, guide), 0o664);
  }
  const files = new Map([[guide, await readEditableFile(source, guide)]]);
  const patch = await applyLocalCodeChanges(target, source, files, [{ path: guide, before: "before", after: "after" }]);
  await chmod(join(successor, guide), 0o755);
  await assert.rejects(replayLocalCodePatch(successor, patch.patchPath, patch), /补丁文件版本不匹配/);
  await chmod(join(successor, guide), 0o664);
  await replayLocalCodePatch(successor, patch.patchPath, patch);
  assert.equal(await readFile(join(successor, guide), "utf8"), "after\n");
});
