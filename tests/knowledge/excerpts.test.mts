import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openKnowledge } from "../../src/knowledge/store.mts";
import { selectExcerpt } from "../../src/knowledge/retrieval.mts";

const goal = "排查设备开发反馈延迟";
const first = "设备开发反馈延迟时检查编译结果。";
const second = "设备开发反馈延迟时核对来源。";
const database = process.env.SOULFLOW_TEST_KNOWLEDGE_DATABASE;

test("[AC-1] [Issue #633] 只给相关的完整短句，跳过敏感、过长和弱匹配内容", () => {
  const choose = (...texts: string[]) => selectExcerpt(goal, texts.map((body, index) => ({
    body, title: "排查记录", id: String(index), version: 2,
  })));
  assert.equal(choose("设备开发。", "个人日历。", first.slice(0, -1) + "甲".repeat(600),
    `${first}\npassword=fixture`), undefined);
  assert.deepEqual(choose("设备开发反馈。", `无关内容。${first}下一件事。`), {
    id: "1", version: 2, text: first,
  });
  assert.equal(selectExcerpt("工作台的个人记忆隔离", [
    { id: "wrong", version: 2, title: "工作台文档流程", body: "工作台的个人文档只需一份。" },
    { id: "right", version: 2, title: "区分个人记忆和项目经验", body: "本轮禁用个人记忆。" },
  ])?.id, "right");
});

test("[AC-2] [Issue #633] 本仓批准、修订、撤回与本机授权均在交接时复验", {
  skip: !database && "需提供已初始化的隔离 PostgreSQL 项目经验库",
}, async t => {
  assert.ok(database);
  const repo = `fixture/${randomUUID()}`;
  const workspace = await mkdtemp(join(tmpdir(), "souflow-excerpts-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args]);
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${repo}`);
  const store = openKnowledge(database, repo, () => []);
  t.after(async () => { await store.close(); await rm(workspace, { recursive: true }); });
  const id = randomUUID();
  const key = "souflow.knowledgeExcerptRepo";
  const content = { title: "不发送标题", category: "隔离", body: `${first}不发送尾句。` };
  const sent: string[] = [];
  const read = async (expected?: string, signal = new AbortController().signal) => {
    await store.sendExcerpt(workspace, goal, signal, text => sent.push(text));
    assert.deepEqual(sent.splice(0), expected ? [expected] : []);
  };
  await store.change({ action: "create", id, content, version: 0, reason: "不发送理由" });
  git("config", "--local", key, repo);
  await read();
  await store.change({ action: "approve", id, version: 1 });
  await read(first);
  await read(undefined, AbortSignal.abort());
  git("config", "--local", "--add", key, repo);
  await read();
  git("config", "--local", "--unset-all", key);
  git("config", "--local", "souflow.knowledgeReviewRepo", repo);
  await read();
  git("config", "--local", key, repo);
  git("remote", "set-url", "origin", "https://github.com/fixture/other");
  await read();
  git("remote", "set-url", "origin", `https://github.com/${repo}`);
  await store.change({ action: "revise", id, content: { ...content, body: second }, version: 2, reason: "换版" });
  await read();
  await store.change({ action: "approve", id, version: 3 });
  await read(second);
  await store.change({ action: "withdraw", id, version: 4 });
  await read();
});
