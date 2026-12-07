import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { codeEditFileHardLimit, legacyCodeEditFileBytes, } from "../../src/config/runtime.mts";
import { applyLocalCodeChanges, readEditableFile, replayLocalCodePatch } from "../../src/execution/local-code-changes.mts";
import { exec, guide } from "./fixtures.mts";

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
