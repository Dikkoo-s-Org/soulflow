import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sharesResearchTerm, rankResearchPaths } from "../../src/knowledge/retrieval.mts";
import { qualitySourceInputBytes } from "../../src/config/runtime.mts";
import { createPlanningExperience, planningUseOutcomes, researchExperienceInput } from "../../src/workbench/frozen-planning-sources.mts";
import type { PlanningPermission, PlanningUseEvent } from "../../src/knowledge/entries.mts";

test("[AC-3] [Issue #533] 采用结果绑定实际发送的提交、路径、源码行与计划结论", () => {
  const revision = "a".repeat(40);
  const path = "src/public.mts";
  const sent = [{ path, revision, source: "export const evidence = true;\n" }];
  const plan = "先核对固定源码。\n实现前检查 evidence。";
  const adoption = { path, revision, decision: "adopted", planLine: 2, sourceLine: 1,
    excerpt: "export const evidence = true;", conclusion: "实现前检查 evidence。" };
  const read = (claim: unknown) => planningUseOutcomes(sent, plan, JSON.stringify(claim));
  assert.deepEqual(read([adoption]), [{ path, revision, state: "adopted", planLine: 2, sourceLine: 1 }]);
  assert.deepEqual(read([{ path, revision, decision: "discarded", reason: "conflicting" }]),
    [{ path, revision, state: "discarded", reason: "conflicting" }]);
  assert.equal(read([{ ...adoption, path: "src/other.mts" }])[0]?.reason, "unmatched-receipt");
  assert.equal(read([{ ...adoption, revision: "b".repeat(40) }])[0]?.reason, "unmatched-receipt");
  assert.equal(read([{ ...adoption, sourceLine: 2 }])[0]?.reason, "invalid-evidence");
  assert.equal(read([{ ...adoption, planLine: 1 }])[0]?.reason, "invalid-evidence");
  const quotes = { ...adoption, planLine: undefined, sourceLine: undefined };
  assert.deepEqual(read([quotes]), read([adoption]));
  assert.equal(planningUseOutcomes(sent, plan + "\n" + adoption.conclusion, JSON.stringify([quotes]))[0]?.state, "unknown");
  assert.equal(planningUseOutcomes(sent, undefined, JSON.stringify([quotes]))[0]?.state, "unknown");
  assert.equal(read([adoption, adoption])[0]?.reason, "invalid-evidence");
  assert.equal(read([])[0]?.reason, "not-referenced");
  assert.equal(planningUseOutcomes(sent, plan)[0]?.reason, "missing-receipt");
});

test("[AC-2] [Issue #533] 规划补充交接在当前许可检查之后，失效、取消和拒绝交接均不记为已发送", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "planning-source-"));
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
  const grant: PlanningPermission = { id: "fixture", version: 2, generation: 1, action: "authorize", path, revision, repositoryId: "17" };
  const scope = { flowId: "flow", attemptId: "attempt", artifactId: "plan", artifactVersion: 2, phase: "开发文档" };
  let active: PlanningPermission[] = [grant];
  let identity = 17;
  const events: PlanningUseEvent[] = [];
  const packets: string[] = [];
  let locked = false;
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => new URL(String(url)).pathname === `/repos/${repo}`
    ? Response.json({ private: false, visibility: "public", id: identity, full_name: repo, default_branch: "trunk" })
    : Response.json({ object: { type: "commit", sha: revision } }));
  const store: Parameters<typeof createPlanningExperience>[1] = {
    repo, planningAvailable: async () => true, recommendPlanningPaths: async () => [grant],
    async recordPlanningUsage(_, rows) { events.push(...rows); },
    async sendPlanning(_, __, send) {
      locked = true;
      try { events.push(...await send(() => active)); }
      finally { locked = false; }
    },
  };
  async function run(accept = true, cancel = new AbortController().signal, commit = revision, base?: string, repository = repo) {
    events.length = 0;
    packets.length = 0;
    const attempt = createPlanningExperience(workspace, store, { prompt: `核对 ${path}`, project: {
      plan: { status: "unconfigured" }, github: { status: "read", repo: repository }, repository: { revision: commit, commits: [] },
    } }, scope);
    await attempt.load(base, cancel, packet => {
      assert.equal(locked, true);
      if (accept) packets.push(packet);
      return accept;
    });
    await attempt.finish();
  }
  await run();
  assert.deepEqual(packets.map(packet => JSON.parse(packet)), [{ kind: "authorized-planning-sources", revision, files: { [path]: source } }]);
  assert.deepEqual(events.map(row => row.state), ["matched", "sent", "unknown"]);
  await run(false);
  assert.deepEqual(events.map(row => row.state), ["matched", "skipped"]);
  assert.equal(events[1]?.reason, "handoff-unavailable");
  active = [{ ...grant, generation: 2 }];
  await run();
  assert.equal(events[1]?.reason, "permission-changed");
  assert.deepEqual(packets, []);
  active = [];
  await run();
  assert.equal(events[1]?.reason, "permission-changed");
  assert.deepEqual(packets, []);
  active = [grant];
  await run(true, undefined, revision, undefined, "fixture/other");
  assert.equal(events[0]?.reason, "project-mismatch");
  await run(true, undefined, revision, "x".repeat(qualitySourceInputBytes()));
  assert.equal(events[1]?.reason, "budget");
  await run(true, undefined, "b".repeat(40));
  assert.equal(events[1]?.reason, "public-identity-unverified");
  // 等待锁时仓库发生更换，锁外核验得到的旧身份已经不可用。
  const transaction = store.sendPlanning;
  store.sendPlanning = (...args) => { identity++; return transaction(...args); };
  await run();
  assert.equal(events[1]?.reason, "public-identity-unverified");
  assert.deepEqual(packets, []);
  await run(true, AbortSignal.abort());
  assert.equal(events[0]?.reason, "timeout-or-cancelled");
  assert.deepEqual(packets, []);
  store.recommendPlanningPaths = async () => { throw Error("读取失败"); };
  await run();
  assert.equal(events[0]?.reason, "lookup-failed");
  store.recordPlanningUsage = async () => { throw Error("存储失败"); };
  await run();
  assert.deepEqual(packets, []);
});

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
