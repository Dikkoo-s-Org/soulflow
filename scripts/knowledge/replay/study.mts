import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { sha256Hex } from "../../../src/integrity/sha256.mts";
import type { Flow } from "../../../src/planning/conversation/state.mts";
import { replay } from "./approval.mts";
import { baseline, groups, prompt, samples } from "../fixtures/approval.mts";
import { codexTaskTimeoutMs } from "../../../src/config/runtime.mts";

const folder = process.env.SOULFLOW_TRIAL_ENCODER;
const model = process.env.SOULFLOW_CODEX_PLANNING_MODEL;
assert.ok(folder && model, "需要明确提供本地模型目录和调研模型");
const output = mkdtempSync(join(tmpdir(), "souflow-study-"));
console.log(output);
function save(name: string, value: unknown) {
  writeFileSync(join(output, name), JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
}

// 只取指定提交，排除本机未跟踪的项目笔记、工作台数据和后续答案。
const workspace = join(output, "baseline");
execFileSync("git", ["init", "-q", workspace]);
execFileSync("git", ["-C", workspace, "fetch", "-q", "--depth=1", process.cwd(), baseline]);
execFileSync("git", ["-C", workspace, "checkout", "-q", "--detach", baseline]);
const report = await replay(folder);
save("retrieval.json", report);
const audit = join(output, "study.sqlite");
const server = createWorkbenchServer(undefined, [workspace], audit, {
  project: { planPath: "CONTRIBUTING.md" }, limits: { codex: groups.length, demo: 1 },
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://${address.address}:${address.port}`;
  const answers = [];
  const mapping = [];
  for (const [index, sample] of samples.entries()) {
    const record = report.records.find(row => row.key === sample.key);
    assert.ok(record);
    // 每题四组同时提交，轮换提交顺序。未命中时不给提示，干扰组也取真实检索的首项。
    const batch = await Promise.all([...groups.slice(index), ...groups.slice(0, index)].map(async group => {
      const hint = record.results[group][0]?.path ?? null;
      const input = prompt(sample.question, hint);
      const response = await fetch(`${origin}/api/workflows`, { method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ prompt: input }) });
      assert.equal(response.status, 200);
      const id: string = (await response.json()).flowId;
      assert.ok(id);
      return { id, group, code: randomUUID(), length: input.length };
    }));
    assert.equal(new Set(batch.map(row => row.length)).size, 1);
    assert.equal(new Set(batch.map(row => row.id)).size, groups.length);
    save(`${sample.key}-batch.json`, batch);
    console.log(sample.key, "submitted", batch.length);
    const timeout = AbortSignal.timeout(codexTaskTimeoutMs() * groups.length);
    for (;;) {
      await delay(1000, undefined, { signal: timeout });
      const response = await fetch(`${origin}/api/decisions`, { signal: timeout });
      const { flows }: { flows: Flow[] } = await response.json();
      const rows = batch.map(task => flows.find(row => row.id === task.id));
      if (rows.some(row => row?.status === "running" || row?.status === "queued")) continue;
      for (const task of batch) {
        const row = rows.find(item => item?.id === task.id);
        assert.equal(row?.status, "ready");
        assert.equal(row.project?.repository?.revision, baseline);
        const artifacts = row.outputs.flatMap(item => item.artifacts);
        assert.deepEqual(artifacts.map(item => item.kind), ["research"]);
        const sections = artifacts[0]?.sections;
        assert.ok(sections?.length);
        answers.push({ code: task.code, key: sample.key, question: sample.question, sections });
        mapping.push({ ...task, key: sample.key, hash: sha256Hex(JSON.stringify(sections)), files: row.project.planningSources?.files });
      }
      console.log(sample.key, "ready");
      break;
    }
  }
  const db = new DatabaseSync(audit, { readOnly: true });
  try {
    const events = db.prepare("SELECT kind, attempt_id, recorded_at, details FROM activity_events WHERE flow_id = ? ORDER BY seq");
    const metrics = mapping.map(task => {
      const rows = events.all(task.id);
      const models = rows.filter(row => row.kind === "model.started");
      assert.deepEqual(models.map(row => JSON.parse(String(row.details)).model), [model]);
      const starts = rows.filter(row => row.kind === "attempt.started");
      const ends = rows.filter(row => row.kind === "attempt.finished");
      assert.equal(starts.length, 1);
      assert.equal(ends.length, 1);
      assert.equal(JSON.parse(String(ends[0]?.details)).outcome, "completed");
      assert.ok(starts[0]?.attempt_id);
      assert.equal(starts[0].attempt_id, ends[0]?.attempt_id);
      return { ...task, model, start: Number(starts[0]?.recorded_at), end: Number(ends[0]?.recorded_at) };
    });
    for (const sample of samples) {
      const batch = metrics.filter(row => row.key === sample.key);
      assert.equal(batch.length, groups.length);
      assert.ok(batch.every(row => row.end >= row.start));
      assert.ok(batch.some(a => batch.some(b => a !== b && a.start < b.end && b.start < a.end)), "未观察到并发调研");
    }
    save("key.json", metrics);
    save("blind.json", answers.sort((a, b) => a.code.localeCompare(b.code)));
  } finally { db.close(); }
} finally {
  const done = once(server, "workbenchClosed");
  server.close();
  await done;
}
