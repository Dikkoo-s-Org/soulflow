import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { DeliveryTracker, IssueDetail } from "../../../src/connections/issue-tracker.mts";
import type { createGitHubSelector } from "../../../src/planning/github-selection.mts";
import { snapshotIssueCandidates } from "../../../src/planning/project-context.mts";
import { createConversationDelivery, type IssueProposal } from "../../../src/workbench/conversation/delivery.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { passingQualityReview, readyQualityFlow } from "../../fixtures/planning-quality.mts";
import { makeIssue, up } from "../fixtures/batch.mts";

export async function existingIssueBatch(t: TestContext, count: number, required = count) {
  const repo = await mkdtemp(join(tmpdir(), "souflow-existing-batch-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const issues = Array.from({ length: count }, (_, index) => makeIssue(index + 1,
    index < required ? `交付并验证结果 ${index + 1}。` : "后续维护事项，无本轮验收。"));
  const rows = issues.map(({ number }) => {
    const criterion = `AC-${number}`;
    return { ...up, number, files: [`src/batch-${number}.mts`], sourcePaths: [], criteria: [criterion],
      validation: [{ criterion, procedure: `打开结果 ${number}`, expected: `显示结果 ${number}` }] };
  });
  await mkdir(join(repo, "src"));
  for (const { number, files: [path] } of rows) {
    assert.ok(path);
    await writeFile(join(repo, path), `export const result = ${number};\n`);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", "src");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const flow = await readyQualityFlow("推进既有工单交付");
  flow.project = { repository: { revision: git("rev-parse", "HEAD"), commits: [] },
    plan: { status: "read" }, github: { status: "read", repo: "a/b" }, issueCandidates: snapshotIssueCandidates(issues) };
  const acceptance = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
    ?.sections.find(section => section.title === "验收条件");
  assert.ok(acceptance);
  acceptance.text += Array.from({ length: required - 1 }, (_, index) => `\n用户能核对结果 ${index + 2}`).join("");
  return { repo, flow, issues, rows };
}

export function existingBatchDelivery(select: ReturnType<typeof createGitHubSelector>, issues: readonly IssueDetail[]) {
  let claims = 0;
  let assignments = 0;
  let starts = 0;
  let reviews = 0;
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => [...issues],
    async read(number) {
      const issue = issues.find(item => item.number === number);
      assert.ok(issue);
      return structuredClone(issue);
    },
    async assign() { assignments++; assert.fail("授权前不得指派"); },
    delivery: { checkout: async () => assert.fail("授权前不得准备工作区"), find: async () => undefined,
      publish: async () => assert.fail("授权前不得发布") },
  };
  const github = createIssueDispatch(tracker, { load: (): Claim[] => [], save: () => true },
    async () => assert.fail("不得启动核验"), () => true, 1, new Map([["member", tracker]]), {
      specs: new Map(), conversation: true, pollMs: 60_000,
      async prepare() { starts++; assert.fail("授权前不得开工"); },
    });
  let finish: (proposal: IssueProposal) => void = () => {};
  const settled = new Promise<IssueProposal>(resolve => { finish = resolve; });
  const service = createConversationDelivery({
    permits: actor => github.permits(actor), suggest: () => github.suggest(),
    claimApproved: (...args) => { claims++; return github.claimApproved(...args); },
  }, { load: () => [], save(_id, proposal) {
    if (proposal.status !== "selecting" && proposal.status !== "reviewing") finish(proposal);
    return true;
  } }, select, async (packet, signal) => {
    reviews++;
    return passingQualityReview(packet, signal);
  }, async (_revision, paths) => Object.fromEntries(paths.map(path => [path, `固定源码 ${path}`])));
  return { service, settled, counts: () => ({ claims, assignments, starts, reviews }), async close() {
    await service.close();
    await github.close();
  } };
}

export function assertVisibleIssues(request: { prompt: string; untrustedContext: string }, numbers: number[]) {
  const context = JSON.parse(request.untrustedContext) as { issues: { number: number }[] };
  assert.deepEqual(context.issues.map(issue => issue.number), numbers);
  const listed = numbers.map(number => `#${number}`).join("、") || "无";
  assert.ok(request.prompt.includes(`本轮可选 GitHub Issue（${numbers.length} 张）：${listed}。`));
}
