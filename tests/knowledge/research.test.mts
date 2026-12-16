import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sharesResearchTerm, rankResearchPaths } from "../../src/knowledge/retrieval.mts";
import { researchExperienceInput } from "../../src/workbench/frozen-planning-sources.mts";

test("[AC-3] [Issue #497] 无关的回执、无命中和模型不可用不提供材料", async t => {
  const question = "交付回执能否用于提炼待审经验？";
  assert.equal(sharesResearchTerm(question, "交付回执说明设备负载"), false);
  assert.equal(sharesResearchTerm(question, "核对提炼待审经验的资格"), true);
  assert.equal(sharesResearchTerm(question, "交付回执和交付回执"), false);
  const original = process.env.SOULFLOW_TRIAL_ENCODER;
  t.after(() => {
    if (original === undefined) delete process.env.SOULFLOW_TRIAL_ENCODER;
    else process.env.SOULFLOW_TRIAL_ENCODER = original;
  });
  process.env.SOULFLOW_TRIAL_ENCODER = join(tmpdir(), "missing-knowledge-model");
  const signal = new AbortController().signal;
  let queries = 0;
  const compare = async () => { queries++; return 1; };
  assert.deepEqual(await rankResearchPaths(question, signal, async () => [], compare), []);
  assert.deepEqual(await rankResearchPaths(question, signal, async () => [{
    id: "entry", version: 3, body: question, revision: "a".repeat(40), repositoryId: "17", path: "src/a.mts",
  }], compare), []);
  assert.equal(queries, 0);
});

test("[AC-2] [AC-3] [Issue #497] 发送前核对仓库、冻结提交和撤销，不向 GitHub 查询私有路径", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "research-source-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
  const repo = "fixture/project";
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
  const path = "AGENTS.md";
  const source = "Check issue delivery before review.\n";
  writeFileSync(join(workspace, path), source);
  git("add", path);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "public");
  const revision = git("rev-parse", "HEAD");
  const permission = { id: "entry", version: 3, path, revision, repositoryId: "17" };
  let active = true;
  let switched = false;
  let switchedWhileWaiting = false;
  let revoke = false;
  let identity = 17;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => {
    const address = new URL(String(url));
    requests.push(address.pathname + address.search);
    if (address.pathname === `/repos/${repo}`) return Response.json({
      private: false, visibility: "public", id: identity, full_name: repo, default_branch: "trunk",
    });
    if (revoke) active = false;
    if (switched) git("remote", "set-url", "origin", "https://github.com/fixture/other.git");
    return Response.json({ object: { type: "commit", sha: revision } });
  });
  const store: Parameters<typeof researchExperienceInput>[1] = {
    repo, recommendResearchPaths: async () => [permission],
    async sendCurrent(_, send) {
      if (switchedWhileWaiting) git("remote", "set-url", "origin", "https://github.com/fixture/other.git");
      await send(() => active ? [permission] : []);
    },
  };
  async function collect(repository = repo, commit = revision) {
    const packets: string[] = [];
    await researchExperienceInput(workspace, store, {
      prompt: "Check issue delivery before review", project: { plan: { status: "unconfigured" },
        github: { status: "read", repo: repository }, repository: { revision: commit, commits: [] } },
    }, undefined, new AbortController().signal, packet => packets.push(packet));
    return packets.map(packet => JSON.parse(packet));
  }
  assert.deepEqual(await collect("fixture/other"), []);
  assert.deepEqual(await collect(repo, "b".repeat(40)), []);
  assert.deepEqual(requests, []);
  assert.deepEqual(await collect(), [{ kind: "authorized-research-sources", revision, files: { [path]: source } }]);
  assert.deepEqual(requests, [`/repos/${repo}`, `/repos/${repo}/git/ref/heads/trunk`]);
  identity++;
  assert.deepEqual(await collect(), []);
  identity--;
  revoke = true;
  assert.deepEqual(await collect(), []);
  assert.equal(active, false);
  active = true;
  revoke = false;
  switchedWhileWaiting = true;
  assert.deepEqual(await collect(), []);
  git("remote", "set-url", "origin", `https://github.com/${repo}.git`);
  switchedWhileWaiting = false;
  switched = true;
  assert.deepEqual(await collect(), []);
});
