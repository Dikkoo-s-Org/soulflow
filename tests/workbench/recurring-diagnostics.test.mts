import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { readRecurringDiagnostics } from "../../src/workbench/issue/recurring-diagnostics.mts";

const path = "tests/private.test.mts";
const first = `${path}:8:1 TS2345`;
const other = `${path}:9:1 TS18048`;
const repo = "Owner/Project";

function failure(issue: number, diagnostics?: string[], incomplete = false) {
  return {
    id: randomUUID(), repo, issue, revision: "a".repeat(40), issueRevision: "b".repeat(64),
    state: "failed", files: [{ path }], receipt: { failureStage: "tests", patch: "private",
      isolation: { step: "quality", outcome: "exit", exitCode: 1, diagnostics,
        ...(incomplete ? { diagnosticsIncomplete: true } : {}) } },
  };
}

function database(t: TestContext, rows: ReturnType<typeof failure>[], version = 1) {
  const dir = mkdtempSync(join(tmpdir(), "diagnostics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "audit.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE workbench_checkpoints(area TEXT, id TEXT, version INTEGER, payload TEXT, PRIMARY KEY(area, id))");
    const insert = db.prepare("INSERT INTO workbench_checkpoints VALUES (?, ?, ?, ?)");
    for (const row of rows) insert.run("remote-code", row.id, version, JSON.stringify(row));
    const unrelated = failure(91, [first]);
    insert.run("flows", unrelated.id, 1, JSON.stringify(unrelated));
  } finally { db.close(); }
  return file;
}

test("跨原单计数，保留各次版本与混合诊断，输出不含路径或补丁", t => {
  const retry = { ...failure(9, [first, other]), revision: "c".repeat(40), issueRevision: "d".repeat(64) };
  const file = database(t, [
    failure(9, [first, `${path}:17:1 TS2345`]), retry,
    { ...failure(2, [first]), repo: repo.toLowerCase() },
    { ...failure(5, [first]), repo: "Owner/Else" }, failure(7, [first], true),
  ]);
  const before = readFileSync(file);
  const result = readRecurringDiagnostics(file, repo);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(result.attempts, 4);
  assert.equal(result.issues, 3);
  assert.equal(result.incomplete, 1);
  assert.deepEqual(result.candidates, [{ code: "TS2345", issues: [2, 9], attempts: 3, locations: 4 }]);
  assert.deepEqual(result.evidence.find(row => row.id === retry.id), {
    issue: 9, id: retry.id, revision: retry.revision, issueRevision: retry.issueRevision,
    codes: ["TS18048", "TS2345"], incomplete: false,
  });
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("同单重试、截断与无法定位的失败不补足第二张工单，设备通过也不作交付判断", t => {
  const file = database(t, [
    failure(1, [first]), failure(1, [first]), failure(2, [first], true),
    failure(3), failure(4, ["tests/other.test.mts:1:1 TS2345", first]),
    failure(5, [first, "private"]), { ...failure(6, [first]), state: "tested" },
    { ...failure(7, [first]), revision: "private" },
    { ...failure(8, [first]), receipt: { ...failure(8, [first]).receipt, failureStage: "patch" } },
  ]);
  const report = readRecurringDiagnostics(file, repo);
  assert.deepEqual(report.candidates, []);
  assert.equal(report.failed, 8);
  assert.equal(report.incomplete, 1);
  assert.equal(report.unlocated, 5);
  assert.deepEqual(report.evidence.map(row => row.issue).sort(), [1, 1, 2]);
  assert.doesNotMatch(JSON.stringify(report), /private/);
});

test("查重按一对端点计一次，拒绝用仓库通配或无效数据库查询", t => {
  const path = "src/example.mts";
  const line = `${path}:2-11 JSCPD:NEW ${path}:21-30`;
  const file = database(t, [1, 2].map(issue => ({ ...failure(issue, [line]), files: [{ path }] })));
  assert.deepEqual(readRecurringDiagnostics(file, repo).candidates,
    [{ code: "JSCPD:NEW", issues: [1, 2], attempts: 2, locations: 2 }]);
  assert.throws(() => readRecurringDiagnostics(file, "Owner/*"));
  assert.throws(() => readRecurringDiagnostics(`${file}.missing`, repo));
});

test("主机评审证据不得冒充设备失败，未知检查点版本停止统计", t => {
  const device = failure(1, [first]);
  const review = failure(2, [first]);
  Object.assign(review.receipt.isolation, { reviewCheckout: {
    head: "c".repeat(40), base: "main", tree: "d".repeat(40),
  } });
  const report = readRecurringDiagnostics(database(t, [device, review]), repo);
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(report.evidence.map(row => row.id), [device.id]);
  const incompatible = database(t, [device, failure(2, [first])], 2);
  assert.throws(() => readRecurringDiagnostics(incompatible, repo), /版本/);
});

test("命令只输出当前仓的 JSON，仓库无记录时不能解读为零复发", t => {
  const file = database(t, [failure(1, [first]), failure(2, [first])]);
  const run = (name: string) => spawnSync(process.execPath,
    ["--experimental-strip-types", "scripts/recurring-diagnostics.mjs", file, name], { encoding: "utf8" });
  const found = run(repo);
  assert.equal(found.status, 0);
  assert.deepEqual(JSON.parse(found.stdout), readRecurringDiagnostics(file, repo));
  const missing = run("Other/Project");
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.ok(!missing.stderr.includes(file));
});
