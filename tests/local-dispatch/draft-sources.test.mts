import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalDispatch } from "../../src/local-dispatch/batch.mts";
import { draftSourceReader, evidenceCatalog } from "../../src/local-dispatch/sources.mts";
import { passingQualityReview, readyQualityFlow, validation } from "../fixtures/planning-quality.mts";
import { exec, draft } from "./fixtures.mts";

test("[#616 AC-1、AC-2] 同轮按需读取冻结源码，修稿沿用总预算且读权限不扩大编辑范围", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-source-tool-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = async (...args: string[]) => (await exec("git", ["-C", repo, ...args])).stdout.trim();
  await git("init", "-q");
  await mkdir(join(repo, "src"));
  await mkdir(join(repo, "docs"));
  const entry = "src/feature.mts", other = "src/other.mts", guide = "docs/guide.md";
  await writeFile(join(repo, entry), "frozen");
  await writeFile(join(repo, other), "other");
  await writeFile(join(repo, guide), "guide");
  await writeFile(join(repo, "src/config.mts"), "pin: 0");
  await symlink("feature.mts", join(repo, "src/link.mts"));
  await git("add", ".");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "freeze");
  const revision = await git("rev-parse", "HEAD");
  await writeFile(join(repo, entry), "uncommitted");
  const flow = await readyQualityFlow();
  const catalog = await evidenceCatalog(repo, revision, true);
  const lifetime = new AbortController();
  const signal = new AbortController().signal;
  const readBytes = draftSourceReader(repo, revision, catalog, 3, 10, lifetime.signal)();
  const [first, overflow] = await Promise.all([readBytes(entry, signal), readBytes(other, signal)]);
  assert.equal(JSON.parse(first).source, "frozen");
  assert.match(overflow, /预算/);
  lifetime.abort();
  await assert.rejects(readBytes(guide, signal), { name: "AbortError" });
  flow.project = { repository: { revision, commits: [] }, plan: { status: "read" }, github: { status: "read" } };
  const ticket = { ...draft[0], title: "feat(tasks): 新增成员待办列表",
    instructions: "问题：成员难以找到已确认的待办。\n\n改动：在已有入口展示成员待办。\n\n不做什么：仅调整待办查询与展示。",
    editPaths: [entry], sources: [], validation,
    delivery: { outcome: "用户确认纪要后收到一条待办", priorityReason: "独立交付确认行为", prerequisites: [] } };
  const replies = [{ ...ticket, sources: [guide, other] }, ticket, { ...ticket, editPaths: [guide] },
    { ...ticket, editPaths: [entry, other] }, ticket];
  const reads: string[] = [], prompts: string[] = [];
  const dispatch = createLocalDispatch(repo, 1, { qualityReviewer: passingQualityReview, sourceInputMaxBytes: 16,
    split({ readDraftSource, prompt }) {
      assert.ok(readDraftSource);
      assert.match(prompt, /read_source/);
      prompts.push(prompt);
      const response = replies.shift();
      const finished = (async () => {
        const read = (path: string) => readDraftSource(path, new AbortController().signal);
        if (replies.length === 4) {
          await assert.rejects(readDraftSource(entry, AbortSignal.abort()), { name: "AbortError" });
          for (const path of ["../src/feature.mts", "src/link.mts", "src/.private.mts", "src/missing.mts", entry, entry, guide]) {
            reads.push(await read(path));
          }
        } else if (replies.length === 3) reads.push(await read(other), await read(entry));
        return "completed" as const;
      })();
      return { finished, close() {}, answerQuestions: () => false,
        output: () => JSON.stringify({ tickets: [response], batchAcceptance: [] }) };
    },
  });
  t.after(dispatch.close);
  const plan = () => dispatch.planGitHub(flow, "trial", undefined, undefined, { reviewFiles: 2, deviceFiles: 1 });
  assert.deepEqual((await plan()).tickets[0]?.paths, [entry]);
  assert.match(prompts[1] ?? "", /共 3 个，超出每张工单的源码复核上限 2/);
  assert.equal(reads.length, 9);
  assert.equal(reads[8], reads[4]);
  assert.ok(prompts[1]?.includes(JSON.stringify({ tickets: [{ ...ticket, sources: [guide, other] }], batchAcceptance: [] })));
  for (const result of reads.slice(0, 4)) assert.match(result, /未读取/);
  const [frozen, duplicate, reference, exhausted] = reads.slice(4);
  assert.ok(frozen && duplicate && reference && exhausted);
  assert.deepEqual(JSON.parse(frozen), { revision, path: entry, source: "frozen" });
  assert.match(duplicate, /已读取/);
  assert.equal(JSON.parse(reference).source, "guide");
  assert.match(exhausted, /预算/);
  await assert.rejects(plan(), /编辑文件/);
  assert.deepEqual((await plan()).tickets[0]?.paths, [entry]);
  assert.equal(replies.length, 0);
  assert.match(prompts.at(-1) ?? "", /超过设备上限 1/);
  replies.push({ ...ticket, editPaths: ["src/config.mts"] }, ticket);
  assert.deepEqual((await plan()).tickets[0]?.paths, [entry]);
  assert.match(prompts.at(-1) ?? "", /脱敏/);
  await assert.rejects(evidenceCatalog(repo, await git("rev-parse", "HEAD^{tree}"), true), /固定提交/);
});
