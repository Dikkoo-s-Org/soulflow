import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openActivityStore } from "../src/audit/activity-store.mts";
import { readActivity } from "../src/audit/browser-activity.mts";
import type { BusinessEvent } from "../src/workbench/business-events.mts";

async function isolatedAuditFile(t: TestContext, now: () => number) {
  const dir = await mkdtemp(join(tmpdir(), "souflow-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "audit.sqlite");
  return function withStore<T>(run: (store: ReturnType<typeof openActivityStore>) => T): T {
    const store = openActivityStore(file, now);
    try {
      return run(store);
    } finally {
      store.close();
    }
  };
}

test("#190 完整历史和近期报告读取同一份重开的隔离库", async t => {
  const reportAt = Date.UTC(2025, 0, 10, 12);
  let clock = reportAt;
  const withStore = await isolatedAuditFile(t, () => clock);
  const target = "fixture-target";
  const other = "fixture-other";
  const expected = Array.from({ length: 62 }, (_, index) => {
    const number = index + 1;
    const event: BusinessEvent = number % 2 === 1
      ? { kind: "phase.started", ...(number === 1 ? {} : { details: { phaseOrdinal: number, requestVersion: 1, targetVersion: 1 } }) }
      : { kind: "phase.completed", details: { artifacts: [{ kind: "research", id: "合成记录", version: number, upstream: [] }] } };
    return {
      id: number, version: 1,
      at: number <= 2 ? reportAt - 2 * 86_400_000 : reportAt - 1000,
      event,
      flowId: target,
      attemptId: number % 2 === 1 ? `attempt-${number}` : null,
      subject: number % 2 === 0 ? `subject-${number}` : null,
    } as const;
  });

  withStore(store => {
    for (const event of expected) {
      clock = event.at;
      assert.equal(store.record({
        ...event.event, flowId: target,
        ...(event.attemptId === null ? {} : { attemptId: event.attemptId }),
        ...(event.subject === null ? {} : { subject: event.subject }),
      }), true);
    }
    clock = reportAt;
    for (let number = 1; number <= 61; number++) {
      assert.equal(store.record({ kind: "request.submitted", flowId: other, details: { text: String(number) } }), true);
    }
  });

  const { history, missing, recent } = withStore(store => ({
    history: store.readFlowHistory(target), missing: store.readFlowHistory("fixture-unused"),
    recent: store.report(1).recent,
  }));
  await t.test("AC-1 重开后按写入顺序读回目标流程的全部八个字段", () => {
    assert.deepEqual(history, expected.map(({ event, ...row }) => ({ ...row, kind: event.kind, details: event.details ?? null })));
    assert.deepEqual(missing, []);
  });
  await t.test("AC-2 重开后近期报告只含第二个流程的第 61 至 2 条事件", () => {
    assert.deepEqual(recent.map(({ flowId, details }) => ({ flowId, details })),
      Array.from({ length: 60 }, (_, index) => ({ flowId: other, details: { text: String(61 - index) } })));
  });
});

test("AC-3 详情查询按种类和对象匹配并倒序返回", async t => {
  const withStore = await isolatedAuditFile(t, () => 1000);
  withStore(store => {
    for (const [index, subject] of ["Sample", "sample", "Sample"].entries()) {
      assert.equal(store.record({ kind: "request.submitted", subject, details: { text: String(index + 1) } }), true);
    }
    assert.equal(store.record({ kind: "phase.completed", subject: "Sample", details: { artifacts: [] } }), true);
    assert.deepEqual([...store.readBusinessDetails("request.submitted", "Sample")], [{ text: "3" }, { text: "1" }]);
    assert.deepEqual([...store.readBusinessDetails("request.submitted", "Sample", true)], [{ text: "3" }, { text: "2" }, { text: "1" }]);
  });
});

test("AC-4 随附事件序列化失败后重开仍只见首版检查点和首次事件", async t => {
  const withStore = await isolatedAuditFile(t, () => 1000);
  const flowId = "fixture-checkpoint-flow";
  const area = "fixture-checkpoints";
  withStore(store => {
    const checkpoint = store.checkpoint<{ revision: number }>(area);
    const first = checkpoint.save("sample", { revision: 1 }, {
      kind: "phase.started", flowId, details: { phaseOrdinal: 0, requestVersion: 1, targetVersion: 1 },
    });
    let attempted = false;
    const details = { artifacts: [], toJSON() { attempted = true; throw new Error("合成详情序列化失败"); } };
    const second = checkpoint.save("sample", { revision: 2 }, { kind: "phase.completed", flowId, details });
    assert.equal(attempted, true);
    assert.deepEqual([first, second], [true, false]);
  });
  withStore(store => {
    assert.deepEqual(store.checkpoint<{ revision: number }>(area).load(), [{ revision: 1 }]);
    assert.deepEqual(store.readFlowHistory(flowId), [{
      id: 1, version: 1, at: 1000, kind: "phase.started", flowId,
      attemptId: null, subject: null, details: { phaseOrdinal: 0, requestVersion: 1, targetVersion: 1 },
    }]);
  });
});

test("counts retries once and measures repeats and returns within a tab", () => {
  const audit = openActivityStore(":memory:", () => 100_000);
  const session = randomUUID();
  function record(input: object) {
    const event = readActivity({ id: randomUUID(), session, ...input });
    assert.ok(event);
    assert.ok(audit.recordActivity(event));
    return event;
  }
  try {
    const subject = randomUUID();
    const click = { kind: "ui.click", view: "decisions", control: "open-card", subject };
    const first = record({ ...click, elapsed: 100 });
    assert.ok(audit.recordActivity(first));
    record({ ...click, elapsed: 800 });
    record({ ...click, elapsed: 900, subject: randomUUID() });
    record({ ...click, elapsed: 1000, session: randomUUID() });
    record({ ...click, elapsed: 3500 });
    for (const [view, destination, elapsed] of [["home", "audit", 100], ["audit", "home", 800], ["home", "audit", 7000], ["audit", "home", 40000]]) {
      record({ kind: "ui.navigate", view, destination, elapsed });
    }
    record({ ...click, elapsed: 41_000 });
    record({ kind: "ui.navigate", view: "decisions", destination: "home", elapsed: 41_100 });
    record({ kind: "ui.navigate", view: "home", destination: "decisions", elapsed: 41_200 });
    record({ ...click, elapsed: 41_300 });
    const report = audit.report(1);
    assert.equal(report.totals["ui.click"], 7);
    assert.deepEqual({ ...report.clicks[0] }, { control: "open-card", count: 7, repeated: 1 });
    assert.deepEqual({ ...report.transitions[0] }, { first: "audit", second: "home", count: 4, reversals: 2 });
    assert.equal(report.interactions.length, 13);
  } finally {
    audit.close();
  }
});

test("uses configured audit windows including the exact boundary", () => {
  const thresholds = { repeatClickMs: 600, quickReturnMs: 1500, insightMinCount: 1 };
  const audit = openActivityStore(":memory:", () => 100_000, thresholds);
  const session = randomUUID();
  const click = { kind: "ui.click", view: "home", control: "open-home" };
  try {
    for (const input of [
      { ...click, elapsed: 0 }, { ...click, elapsed: 600 }, { ...click, elapsed: 1201 },
      { kind: "ui.navigate", view: "home", destination: "audit", elapsed: 2000 },
      { kind: "ui.navigate", view: "audit", destination: "home", elapsed: 3500 },
      { kind: "ui.navigate", view: "home", destination: "audit", elapsed: 5001 },
    ]) {
      const event = readActivity({ id: randomUUID(), session, ...input });
      assert.ok(event);
      assert.ok(audit.recordActivity(event));
    }
    const report = audit.report(1);
    assert.deepEqual(report.thresholds, thresholds);
    assert.deepEqual({ ...report.clicks[0] }, { control: "open-home", count: 3, repeated: 1 });
    assert.deepEqual({ ...report.transitions[0] }, { first: "audit", second: "home", count: 3, reversals: 1 });
  } finally {
    audit.close();
  }
});
