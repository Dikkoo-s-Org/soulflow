import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertNewFileAvailable } from "../../src/execution/create-file-path.mts";
import { applyCheckedCodeChanges, prepareCodeProposal } from "../../src/execution/local-code-changes.mts";

test("拒绝未批准新增和路径穿越，执行前再次拒绝被占用的路径", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-create-patch-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const approved = "config/samples/manifest.json";
  const sources = new Map();
  const scope = new Set([approved]);
  const apply = (path: string) => prepareCodeProposal(workspace, sources,
    async () => JSON.stringify({ report: "", edits: [{ path, before: "", after: '{"ok":true}\n' }] }), undefined, scope);
  await assert.rejects(apply("../manifest.json"), { reason: "scope" });
  await assert.rejects(apply("docs/unapproved.md"), { reason: "scope" });
  const patch = await apply(approved);
  await mkdir(join(workspace, "config", "samples"), { recursive: true });
  await writeFile(join(workspace, approved), "occupied");
  await assert.rejects(applyCheckedCodeChanges(workspace, workspace, sources, patch), /已被占用/);
  assert.equal(await readFile(join(workspace, approved), "utf8"), "occupied");
});

test("新建目标拒绝链接和非目录父级，保留原有对象", { skip: process.platform === "win32" }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-create-path-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await mkdir(join(workspace, "real"));
  await symlink("real", join(workspace, "linked-parent"));
  await symlink("missing.txt", join(workspace, "dangling.txt"));
  await writeFile(join(workspace, "ordinary"), "original");
  await assert.rejects(assertNewFileAvailable(workspace, "linked-parent/new.txt"), /父级不是普通目录/);
  await assert.rejects(assertNewFileAvailable(workspace, "ordinary/new.txt"), /父级不是普通目录/);
  await assert.rejects(assertNewFileAvailable(workspace, "dangling.txt"), /已被占用/);
  assert.equal(await readlink(join(workspace, "linked-parent")), "real");
  assert.equal(await readlink(join(workspace, "dangling.txt")), "missing.txt");
  assert.equal(await readFile(join(workspace, "ordinary"), "utf8"), "original");
});
