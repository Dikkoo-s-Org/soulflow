import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const script = fileURLToPath(new URL("../../../scripts/check-module-layout.mjs", import.meta.url));

test("浅检出的 PR 为新增或改名的代码提示已有目录或同前缀文件组", t => {
  const folder = mkdtempSync(join(tmpdir(), "souflow-module-layout-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const repository = join(folder, "repo");
  const checkout = join(folder, "checkout");
  mkdirSync(repository);

  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: repository, encoding: "utf8" });
  function write(file: string, content = "export {};\n") {
    const target = join(repository, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  git("init", "-q", "--template=", "--initial-branch=main");
  write("src/planning/conversation/events.mts");
  write("src/planning/conversation-replay/flow.mts");
  write("src/planning/conversation-existing.mts");
  write("src/planning/conversation-removed.mts");
  write("src/planning/legacy.mts", "export const legacy = true;\n");
  write("src/planning/policy-cache.mts");
  write("src/planning/policy-schema.mts");
  write("src/planning/stale-a.mts");
  write("src/planning/stale-b.mts");
  write("src/planning/stale-c.mts");
  write("docs/conversation/notes.md");
  git("add", ".");
  git("commit", "-qm", "start");

  git("switch", "-qc", "feature");
  write("src/planning/conversation-replay-log.mts");
  write("src/planning/conversation-含 空格%和\n换行.mts");
  renameSync(join(repository, "src/planning/legacy.mts"), join(repository, "src/planning/conversation-checkpoint.mts"));
  rmSync(join(repository, "src/planning/conversation-removed.mts"));
  write("src/planning/conversation-existing.mts", "export const changed = true;\n");
  write("src/planning/conversation/selection.mts");
  write("src/workbench/conversation-render.mts");
  write("src/planning/policy-query.mts");
  write("src/planning/stale-a.mts", "export const changed = true;\n");
  write("src/planning/work-item-checkpoint.mts");
  write("src/planning/work-item-events.mts");
  write("src/planning/work-item-publication.mts");
  write("src/planning/work-status.mts");
  write("src/workbench/work-item-controller.mts");
  write("src/planning/view-render.css");
  write("src/planning/view-render.html");
  write("src/planning/view-setup.mjs");
  write("src/planning/session/checkpoint.mts");
  write("src/planning/session/events.mts");
  write("src/planning/session/proposal.mts");
  write("docs/conversation-helper.mts");
  write("src/planning/conversation-guide.md");
  git("add", ".");
  git("commit", "-qm", "feature");

  git("switch", "-q", "main");
  write("src/planning/conversation-main-only.mts");
  write("src/planning/sync-apply.mts");
  write("src/planning/sync-fetch.mts");
  write("src/planning/sync-verify.mts");
  git("add", ".");
  git("commit", "-qm", "main change");
  git("merge", "-q", "--no-ff", "-m", "PR merge", "feature");
  git("clone", "-q", "--depth", "2", pathToFileURL(repository).href, checkout);

  const options = {
    cwd: checkout,
    encoding: "utf8" as const,
    env: { ...process.env, GITHUB_ACTIONS: "true" },
  };
  const report = JSON.parse(execFileSync(process.execPath, [script, "HEAD^1", "--json"], options));
  assert.equal(report.mode, "pull-request");
  assert.deepEqual(report.findings.map((finding: { file: string }) => finding.file), [
    "src/planning/conversation-checkpoint.mts", "src/planning/conversation-existing.mts",
    "src/planning/conversation-replay-log.mts", "src/planning/conversation-含 空格%和\n换行.mts",
    "src/planning/policy-cache.mts", "src/planning/policy-query.mts", "src/planning/policy-schema.mts",
    "src/planning/stale-a.mts", "src/planning/work-item-checkpoint.mts",
    "src/planning/work-item-events.mts", "src/planning/work-item-publication.mts",
  ]);
  assert.equal(report.findings.find((finding: { file: string }) => finding.file.endsWith("conversation-existing.mts")).status, "existing");
  assert.equal(report.findings.find((finding: { file: string }) => finding.file.endsWith("conversation-checkpoint.mts")).status, "introduced");
  const output = execFileSync(process.execPath, [script, "HEAD^1"], options);
  assert.match(output, /::notice title=模块目录归属::/);
  assert.match(output, /含 空格%25和\\n换行/);
  assert.equal(output.includes("\n换行"), false);
  const unchanged = JSON.parse(execFileSync(process.execPath, [script, "HEAD", "--json"], options));
  assert.equal(unchanged.findings.length, 0);
  assert.equal(unchanged.blindSpots.length, 0);
  const all = JSON.parse(execFileSync(process.execPath, [script, "--all", "--json"], options));
  assert.ok(all.findings.some((finding: { file: string }) => finding.file.endsWith("conversation-main-only.mts")));
  assert.ok(all.findings.some((finding: { file: string }) => finding.file.endsWith("stale-b.mts")));
  assert.equal(Object.values(all.coverage).reduce((sum: number, count) => sum + Number(count), 0) > 0, true);
});
