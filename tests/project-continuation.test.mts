import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { PlanningReference } from "../src/connections/issue-tracker.mts";
import { freezePlanningSources, frozenPlanningInput } from "../src/workbench/frozen-planning-sources.mts";
import { createConversationFlows, makePhasePrompt, phases } from "../src/planning/conversation/flow.mts";
import { readRelatedIssues, snapshotIssueCandidates } from "../src/planning/project-context.mts";
import { createWorkbenchProjectContext } from "../src/workbench/project-sources.mts";
import { createCodexInbox } from "../src/workbench/decisions/inbox.mts";

test("先读明确前置和已关闭的关联工单，保持候选边界与来源版本", async () => {
  const issue = (number: number, body: string, state = "OPEN", assignees: string[] = []) => ({
    number, title: `工单 ${number}`, state, assignees, body, pulls: [], url: `https://github.com/a/b/issues/${number}`,
  });
  const candidates = [issue(67, "依赖 #64\n- 依赖：#66\n相关 #72\n见 PR #77 与 [#88](https://github.com/elsewhere/other/issues/88)")];
  const committedPlan = "已有试用 https://github.com/a/b/issues/72。还需核对 #90。";
  const observed: number[] = [];
  let closedBody = "关闭前交付说明";
  const tracker = { repo: "a/b", async read(number: number) {
    observed.push(number);
    if (number === 90) throw Error("未能读取");
    return issue(number, number === 64 ? closedBody : `来源 ${number}`, number === 64 || number === 66 ? "CLOSED" : "OPEN", number === 72 ? ["member"] : []);
  } };
  const related = await readRelatedIssues(tracker, candidates, committedPlan);
  assert.deepEqual(observed, [64, 66, 72, 90]);
  assert.deepEqual(related.issues.map(row => [row.number, row.status]), [[64, "read"], [66, "read"], [72, "read"], [90, "unavailable"]]);
  observed.length = 0;
  await readRelatedIssues({ ...tracker, remoteRepo: "organization/renamed" }, [],
    "依赖：https://github.com/a/b/issues/64、https://github.com/organization/renamed/issues/66、https://github.com/other/repo/issues/68");
  assert.deepEqual(observed, [64, 66]);
  observed.length = 0;
  await readRelatedIssues(tracker, [issue(67, "> 依赖 #43\n> 关联 Issue #42\n> 原交付 PR #44\n\n前置工单：#64")]);
  assert.deepEqual(observed, [64, 43, 42]);
  const [closed, , assigned] = related.issues;
  assert.ok(closed?.status === "read" && assigned?.status === "read");
  assert.equal(closed.state, "CLOSED");
  assert.equal(assigned.assigned, true);
  assert.match(closed.source.revision ?? "", /^[a-f0-9]{64}$/);
  assert.deepEqual(snapshotIssueCandidates(candidates).map(row => row.number), [67]);
  assert.equal(related.omissions, undefined);
  closedBody = "修订后的交付说明";
  const [updated] = (await readRelatedIssues(tracker, [], "依赖 #64")).issues;
  assert.ok(updated?.status === "read");
  assert.notEqual(updated.source.revision, closed.source.revision);
  assert.equal(closed.source.body, "关闭前交付说明");
  const many = await readRelatedIssues(tracker, [], Array.from({ length: 10 }, (_, index) => `关联 #${index + 101}`).join("\n"));
  assert.equal(many.issues.length, 8);
  assert.deepEqual(many.omissions, { count: 2, examples: [109, 110] });
});

test("续推规划能读取冻结的 Issue 正文与截断信号，正文在传入前脱敏", async () => {
  const issues = [{ number: 47, title: "设备直连", body: "范围：真实心跳与回执。\n密码: example-password\n" + "续".repeat(3100),
    state: "OPEN" as const, url: "https://github.com/a/b/issues/47", assignees: [], pulls: [] }];
  const candidates = snapshotIssueCandidates(issues);
  const prompts: string[] = [];
  const service = createConversationFlows(async (flow, phase, targets) => {
    prompts.push(makePhasePrompt(flow, phase, targets));
    return phase.fields.map(field => `示例 ${field}`);
  }, 1, undefined, async () => ({ evidence: {
    plan: { status: "read" }, github: { status: "read" }, issueCandidates: candidates,
  } }));
  service.begin("继续推进 souflow 首版开发");
  await service.settled();
  assert.equal(prompts.length, phases.length);
  for (const prompt of prompts) {
    assert.match(prompt, /真实心跳与回执/);
    assert.match(prompt, /"truncated":true/);
    assert.doesNotMatch(prompt, /example-password/);
  }
});

test("冻结混合 GitHub 引用时保留真实类型，PR 不占用 Issue 候选", async () => {
  const issue = (number: number) => ({ number, title: `工单 ${number}`, state: "CLOSED" as const,
    assignees: [], body: `工单依据 ${number}`, pulls: [], url: `https://github.com/a/b/issues/${number}` });
  const candidates = [{ ...issue(67), body: "依赖 #64\n相关 #60、#61、#62、#75、#76、#55\n[他仓 PR](https://github.com/other/repo/pull/15)" }];
  const texts = "已验 PR #42 与 [旧 PR](https://github.com/a/b/pull/80)。相关 #47、#43、#44、#78、#66、#99。";
  const observed: number[][] = [];
  let head = "a".repeat(40);
  const tracker = { repo: "a/b", read: async () => assert.fail("混合引用应使用连接层类型查询"),
    async readPlanningReferences(numbers: readonly number[]) {
      observed.push([...numbers]);
      const rows = new Map<number, PlanningReference>();
      for (const number of numbers) {
        if ([60, 61, 62, 75, 76, 42, 78, 80].includes(number)) {
          rows.set(number, { number, kind: "pull", title: "旧 PR", body: "真实交付正文\n密码: example-password",
            state: "MERGED", head, mergeCommit: "b".repeat(40) });
        } else if (number !== 99) rows.set(number, { ...issue(number), kind: "issue", assigned: false });
      }
      return rows;
    },
  };
  const result = await readRelatedIssues(tracker, candidates, texts);
  assert.equal(observed.length, 1);
  assert.equal(observed[0]?.[0], 64);
  assert.equal(observed[0]?.length, 15);
  assert.ok(!observed[0]?.includes(15) && !observed[0]?.includes(67));
  assert.equal(result.issues.find(row => row.number === 55)?.status, "read");
  assert.equal(result.issues.find(row => row.number === 99)?.status, "unavailable");
  assert.equal(result.issues.some(row => row.number === 60), false);
  const pr = result.pullRequests.find(row => row.number === 60);
  assert.ok(pr);
  assert.equal(pr.mergeCommit, "b".repeat(40));
  assert.match(pr.source.body ?? "", /真实交付正文/);
  assert.doesNotMatch(pr.source.body ?? "", /example-password/);
  assert.deepEqual(snapshotIssueCandidates(candidates).map(item => item.number), [67]);
  assert.equal(result.omissions, undefined);
  head = "c".repeat(40);
  const reread = await readRelatedIssues(tracker, candidates, texts);
  assert.notEqual(reread.pullRequests.find(row => row.number === 60)?.source.revision, pr.source.revision);
});

const exec = promisify(execFile);

test("规划只接收固定提交的只读正文，编辑工作区与旧版本恢复均有边界", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-frozen-planning-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  await git("init", "-q");
  await mkdir(join(repo, "src", "other"), { recursive: true });
  await writeFile(join(repo, "src/entry.mts"), "export const visible = 'approved-source';\n密码: example-password\n");
  await writeFile(join(repo, "src/route.mts"), "export const route = 'a';\n");
  await writeFile(join(repo, "src/other/route.mts"), "export const route = 'b';\n");
  await writeFile(join(repo, "src/.local.mts"), "do not use");
  await symlink("entry.mts", join(repo, "src/linked.mts"));
  await git("add", "src");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial");
  const revision = await git("rev-parse", "HEAD");
  const planningSources = await freezePlanningSources(repo, revision,
    ["entry.mts 和 route.mts", "src/missing.mts\nsrc/linked.mts\nsrc/.local.mts\nsrc/route.mts"], 3);
  assert.ok(planningSources);
  assert.deepEqual(planningSources.files.map(item => [item.path, item.status]),
    [["src/entry.mts", "read"], ["src/missing.mts", "unavailable"], ["src/linked.mts", "unavailable"]]);
  assert.equal(planningSources.omitted, 1);
  await writeFile(join(repo, "src/entry.mts"), "export const visible = 'new-head';");
  await git("add", "src/entry.mts");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "new");
  await writeFile(join(repo, "src/entry.mts"), "export const visible = 'dirty-workspace';");
  const evidence = { repository: { revision, commits: [] }, plan: { status: "read" as const },
    github: { status: "read" as const }, planningSources };
  const input = await frozenPlanningInput(repo, evidence);
  assert.match(input ?? "", /approved-source/);
  assert.doesNotMatch(input ?? "", /new-head|dirty-workspace|example-password/);
  const sent: (string | undefined)[] = [];
  const inbox = createCodexInbox(repo, { limit: 1, answerMaxLength: 100, startAttempt(options) {
    sent.push(options.untrustedContext);
    assert.doesNotMatch(options.prompt, /approved-source/);
    return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, "样例"]))) };
  } });
  const service = createConversationFlows(inbox.runPhase, 1, undefined, async () => ({ evidence }));
  service.begin("更新 entry.mts");
  await service.settled();
  assert.equal(service.list()[0]?.status, "ready");
  assert.deepEqual(sent, Array(phases.length).fill(input));
  assert.doesNotMatch(JSON.stringify(service.list()), /approved-source|example-password/);
  const invalid = structuredClone(evidence);
  const file = invalid.planningSources.files[0];
  assert.ok(file?.status === "read");
  file.sha256 = "0".repeat(64);
  await assert.rejects(frozenPlanningInput(repo, invalid), /固定规划源码资料已不可读/);
  const { planningSources: _unused, ...legacy } = evidence;
  assert.equal(await frozenPlanningInput(repo, legacy), undefined);
});

test("continuing a project binds every stage to the same committed plan, with unavailable sources explicit", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-project-context-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  await git("init", "-q");
  await mkdir(join(repo, "docs"));
  await mkdir(join(repo, "document"));
  const originalPlan = "\uFEFF已跟踪的首版计划\n";
  // 隔离检查不一定带有仓库历史。把本轮实际计划原样写入夹具，交给工作台的 Git 读取入口判定。
  const selfPlan = "docs/requirements-workflow.md";
  const planBytes = await readFile(new URL(`../${selfPlan}`, import.meta.url));
  await writeFile(join(repo, selfPlan), planBytes);
  const plans = [
    ["docs/plan.md", originalPlan],
    ["document/development_standards.md", "跨仓开发规范\n"],
    ["README.md", "根目录的阶段计划\n"],
    ["document/开发 规范.v2.MD", "补充开发规范\n"],
  ] as const;
  for (const [planPath, text] of plans) {
    await writeFile(join(repo, planPath), text);
  }
  await symlink("plan.md", join(repo, "docs/link.md"));
  await git("add", "docs", "document", "README.md");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "Track first-release plan");
  await git("remote", "add", "origin", "https://github.com/example/other.git");
  const revision = await git("rev-parse", "HEAD");
  const digest = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
  await t.test("[AC-1] [AC-2] [Issue #475] 自开发计划可从固定提交完整读取并绑定原文摘要", async () => {
    await writeFile(join(repo, selfPlan), "未提交的计划");
    const { evidence, planText } = await createWorkbenchProjectContext(repo, { planPath: selfPlan })();
    assert.equal(evidence.repository?.revision, revision);
    assert.equal(evidence.plan.status, "read", "工作台无法读取自开发计划，请核对文件大小、编码和路径");
    assert.equal(evidence.plan.sha256, digest(planBytes));
    assert.ok(planText?.trim());
    assert.equal(planText, planBytes.toString("utf8"));
  });
  for (const [planPath, committedText] of plans) {
    await writeFile(join(repo, planPath), "本机未提交的改动");
    const { evidence, planText } = await createWorkbenchProjectContext(repo, { planPath })();
    assert.equal(evidence.repository?.revision, revision, planPath);
    assert.equal(planText, committedText, planPath);
    assert.deepEqual(evidence.plan, { status: "read", path: planPath, sha256: digest(committedText) });
  }
  const reader = createWorkbenchProjectContext(repo, { planPath: "docs/plan.md", githubRepo: "example/project" });
  let captures = 0;
  const prompts: string[] = [];
  const flows = createConversationFlows(async (flow, phase, targets, planText) => {
    prompts.push(makePhasePrompt(flow, phase, targets, planText));
    return phase.fields.map(field => `说明 ${field}`);
  }, 1, undefined, () => {
    captures++;
    return reader();
  });
  const flow = flows.begin("继续推进 souflow 开发");
  assert.ok(flow);
  await flows.settled();
  assert.equal(flow.status, "ready");
  assert.equal(captures, 1);
  const readPlan = async (commit: string) => (await exec("git", ["-C", repo, "show", `${commit}:docs/plan.md`], { encoding: "buffer" })).stdout;
  assert.deepEqual(await readPlan(revision), Buffer.from(originalPlan));
  assert.deepEqual(flow.project?.plan, {
    status: "read", path: "docs/plan.md", sha256: digest(await readPlan(revision)),
  });
  assert.notEqual(flow.project?.plan.sha256, digest(originalPlan.trim()));
  assert.equal(flow.project?.repository?.revision, revision);
  assert.equal(flow.project?.repository?.commits[0]?.subject, "Track first-release plan");
  assert.equal(flow.project?.github.status, "unavailable");
  assert.equal(prompts.length, phases.length);
  for (const prompt of prompts) {
    assert.match(prompt, /已跟踪的首版计划/);
    assert.ok(prompt.includes(revision));
    assert.doesNotMatch(prompt, /本机未提交的改动/);
  }
  assert.doesNotMatch(JSON.stringify(flow), /已跟踪的首版计划/);
  const linked = await createWorkbenchProjectContext(repo, { planPath: "docs/link.md" })();
  assert.deepEqual(linked.evidence.plan, { status: "unavailable", path: "docs/link.md" });
  assert.equal(linked.planText, undefined);
  const invalidPaths = [
    "", "/docs/plan.md", "C:/docs/plan.md", "docs\\plan.md", "docs//plan.md", "docs/plan.md/",
    "docs/./plan.md", "docs/../README.md", ".hidden/plan.md", "document/.hidden/plan.md", "docs/.plan.md",
    "docs/plan.txt", "docs/plan\0.md", "docs/*.md", ":(glob)docs/plan.md",
  ];
  for (const planPath of invalidPaths) {
    assert.throws(() => createWorkbenchProjectContext(repo, { planPath }), /相对 Markdown 路径/, JSON.stringify(planPath));
  }

  await t.test("只读取匹配 origin 的 PR，异常响应保留已冻结的本地计划", async () => {
    await git("remote", "set-url", "origin", "https://github.com/example/project.git");
    const bin = join(repo, "fixture-bin");
    await mkdir(bin);
    await writeFile(join(bin, "gh"), `#!/usr/bin/env node
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
assert.deepEqual(process.argv.slice(2), ["pr", "list", "--repo", "github.com/example/project", "--state", "all", "--limit", "8", "--json", "number,state,title"]);
assert.equal(process.env.GH_PROMPT_DISABLED, "1");
process.stdout.write(readFileSync("fixture-pulls.json"));
`, { mode: 0o700 });
    const originalPath = process.env.PATH;
    process.env.PATH = [bin, originalPath].filter(Boolean).join(delimiter);
    const pulls = join(repo, "fixture-pulls.json");
    try {
      await writeFile(pulls, JSON.stringify([{ number: 31, state: "MERGED", title: "已合并\n的改动" }]));
      assert.deepEqual((await reader()).evidence.github, {
        status: "read", repo: "example/project",
        pullRequests: [{ number: 31, state: "MERGED", title: "已合并 的改动", url: "https://github.com/example/project/pull/31" }],
      });
      await writeFile(pulls, JSON.stringify([{ number: 31, state: "UNKNOWN", title: "无法识别" }]));
      const fallback = await reader();
      assert.equal(fallback.evidence.github.status, "unavailable");
      assert.equal(fallback.evidence.repository?.revision, revision);
      assert.equal(fallback.planText, originalPlan);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  const gitPlanReader = createWorkbenchProjectContext(repo, { planPath: "docs/plan.md" });
  const revisedPlan = "二版阶段计划\n密码: example-password\n";
  await writeFile(join(repo, "docs/plan.md"), revisedPlan);
  await git("add", "docs/plan.md");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "Track revised plan");
  const second = await gitPlanReader();
  const revisedRevision = await git("rev-parse", "HEAD");
  assert.equal(second.evidence.repository?.revision, revisedRevision);
  assert.equal(second.evidence.plan.sha256, digest(await readPlan(revisedRevision)));
  assert.notEqual(second.evidence.plan.sha256, flow.project?.plan.sha256);
  assert.equal(flow.project?.plan.sha256, digest(originalPlan));
  assert.doesNotMatch(second.planText ?? "", /example-password/);
  assert.notEqual(second.evidence.plan.sha256, digest(second.planText ?? ""));

  const unreadablePlans = [
    ["docs/plan.md", Buffer.from([0xff, 0x0a])],
    ["document/nul.md", "计划\0正文"],
    ["document/long.md", "长".repeat(16001)],
  ] as const;
  for (const [planPath, content] of unreadablePlans) {
    await writeFile(join(repo, planPath), content);
    await git("add", planPath);
  }
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-m", "Track unreadable plan fixtures");
  for (const [planPath] of unreadablePlans) {
    const unreadable = await createWorkbenchProjectContext(repo, { planPath })();
    assert.deepEqual(unreadable.evidence.plan, { status: "unavailable", path: planPath });
    assert.equal(unreadable.planText, undefined, planPath);
  }
});
