import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { nextEntry, parseCommand, projectDraft, isCurrent, type Entry } from "../../src/knowledge/entries.mts";

const id = randomUUID();
const content = { title: "提交核对", category: "交付", body: "提交变化后重新复核。" };

test("[AC-1] [Issue #533] 规划许可要求独立确认与许可版本，且不产生经验修订", () => {
  const reference = { revision: "a".repeat(40), path: "src/knowledge/entries.mts" };
  const input = { action: "authorize-planning", id, version: 2, generation: 0, confirmed: true, ...reference };
  const command = parseCommand(input);
  assert.deepEqual(command, { action: "authorize-planning", id, version: 2, generation: 0, reference });
  assert.ok(command);
  const entry: Entry = { id, ...content, source: "试用", status: "approved", author: "owner", reason: "本人批准", version: 2, at: new Date() };
  assert.equal(nextEntry(command, entry), undefined);
  for (const change of [{ confirmed: false }, { generation: undefined }, { generation: -1 }, { version: 0 },
    { revision: "main" }, { path: "src/../private.mts" }, { action: "authorize" }, { repositoryId: "claimed-id" }]) {
    assert.equal(parseCommand({ ...input, ...change }), undefined);
  }
  assert.deepEqual(parseCommand({ action: "revoke-planning", id, version: 2, generation: 1 }),
    { action: "revoke-planning", id, version: 2, generation: 1 });
  assert.equal(parseCommand({ action: "revoke-planning", id, version: 2 }), undefined);
});

test("[AC-1] [Issue #497] 调研引用需要明确同意，并与已批准的确切版本绑定", () => {
  const reference = { revision: "b".repeat(40), path: "src/knowledge/entries.mts" };
  const input = { action: "authorize", id, version: 2, confirmed: true, ...reference };
  const command = parseCommand(input);
  assert.deepEqual(command, { action: "authorize", id, version: 2, reference });
  for (const invalid of [{ confirmed: false }, { confirmed: undefined }, { path: "src/../private.mts" },
    { path: "/src/knowledge/entries.mts" }, { revision: "main" }, { repositoryId: "claimed-id" }]) {
    assert.equal(parseCommand({ ...input, ...invalid }), undefined);
  }
  assert.ok(command);
  const pending: Entry = { id, ...content, author: "owner", status: "pending", source: "试用", reason: "试用", version: 2, at: new Date() };
  assert.equal(nextEntry(command, pending), undefined);
  assert.equal(nextEntry(command, { ...pending, status: "approved", version: 3 }), undefined);
  const approved: Entry = { ...pending, status: "approved" };
  assert.equal(nextEntry(command, approved)?.status, "approved");
  const revoke = parseCommand({ action: "revoke", id, version: 2 });
  assert.ok(revoke);
  assert.equal(nextEntry(revoke, approved)?.status, "approved");
  assert.equal(nextEntry(revoke, pending), undefined);
});

test("[AC-1] [Issue #490] 自动整理保留来源与摘要，仅为待审，失效回执不能复用", () => {
  const source = { repo: "sample/app", issue: 5, pull: 6, head: "b".repeat(40), packetId: "e".repeat(64),
    summary: "验证复核范围", criteria: [{ criterion: "AC-1", summary: "核对当前头" }] };
  const draft = projectDraft(source);
  assert.equal(draft.status, "pending");
  assert.equal(draft.source, `Issue #5 · PR #6 · ${source.head}`);
  assert.equal(draft.id, source.packetId);
  assert.equal(draft.body, "验证复核范围\nAC-1 · 核对当前头");
  const long = projectDraft({ ...source, summary: "字".repeat(5979) + "📚".repeat(12) });
  assert.ok(long.body.length <= 6000 && !/[\uD800-\uDFFF]/u.test(long.body));
  assert.match(long.body, /请核对原回执/);
  assert.equal(isCurrent(draft.id, new Set([source.packetId])), true);
  assert.equal(isCurrent(draft.id, new Set()), false);
});

test("[AC-2] [Issue #490] 审核绑定版本，退回、撤回与编辑均不能直接生效", () => {
  const first = nextEntry({ id, action: "create", version: 0, content, reason: "试用" });
  assert.ok(first);
  const pending: Entry = { ...first, version: 1, at: new Date() };
  assert.equal(pending.status, "pending");
  assert.equal(nextEntry({ id, action: "approve", version: 2 }, pending), undefined);
  assert.equal(nextEntry({ id, action: "withdraw", version: 1 }, pending), undefined);
  const rejected = nextEntry({ id, action: "reject", version: 1 }, pending);
  assert.equal(rejected?.status, "rejected");
  const approved = nextEntry({ id, action: "approve", version: 1 }, pending);
  assert.equal(approved?.status, "approved");
  assert.equal(approved.source, "试用");
  const active = { ...approved, at: new Date(), version: 2 };
  const revoked = nextEntry({ id, action: "withdraw", version: 2 }, active);
  assert.equal(revoked?.status, "withdrawn");
  assert.equal(nextEntry({ id, action: "approve", version: 3 }, { ...revoked, at: new Date(), version: 3 }), undefined);
  assert.equal(nextEntry({ id, action: "revise", version: 2, content, reason: "补充" }, active)?.status, "pending");
});

test("[AC-2] [Issue #490] 不接受混入批准、覆盖来源、伪造回执编号或空正文的请求", () => {
  const command = { action: "create", id, version: 0, content, reason: "试用" };
  assert.deepEqual(parseCommand(command), command);
  for (const diff of [{ status: "approved" }, { id: "a".repeat(64) }, { reason: " " }, { version: -1 },
    { source: "伪造" }, { content: { ...content, body: " " } }, { content: { ...content, body: "\ud800" } }]) {
    assert.equal(parseCommand({ ...command, ...diff }), undefined);
  }
  assert.equal(parseCommand({ action: "approve", id, version: 1, content }), undefined);
});
