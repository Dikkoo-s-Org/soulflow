import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { freezePlanningSources } from "../../../src/workbench/frozen-planning-sources.mts";

const exec = promisify(execFile);

export async function frozenNavigationFixture(t: TestContext, files: Record<string, string>, paths = Object.keys(files)) {
  const repo = await mkdtemp(join(tmpdir(), "souflow-planning-navigation-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  await git("init", "-q");
  await mkdir(join(repo, "src"));
  await mkdir(join(repo, "tests"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  const commit = async (message: string) => {
    await git("add", "src", "tests");
    await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", message);
  };
  await commit("Freeze navigation fixture");
  const revision = await git("rev-parse", "HEAD");
  const planningSources = await freezePlanningSources(repo, revision, paths, paths.length);
  assert.ok(planningSources);
  const evidence = { repository: { revision, commits: [] }, plan: { status: "read" as const },
    github: { status: "read" as const }, planningSources };
  const original = { kind: "frozen-planning-sources", revision,
    files: Object.fromEntries(paths.map(path => [path, files[path]])) };
  return { repo, git, commit, evidence, original };
}
