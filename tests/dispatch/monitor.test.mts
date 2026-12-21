import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openActivityStore } from "../../src/audit/store.mts";
import { createDispatchMonitor, dispatchOverview } from "../../src/execution/dispatch-monitor.mts";

test("概览按状态与时间合并本机和远端工单，保留最新完成的工单", () => {
  const local = [{ id: "old-local", status: "ready" as const, finishedAt: 1 },
    { id: "new-local", status: "ready" as const, finishedAt: 9 }];
  const remote = Array.from({ length: 8 }, (_, index) => ({ id: `remote-${index}`, status: "ready" as const, finishedAt: 10 - index }));
  const pending = { id: "waiting", status: "running" as const, queuedAt: 0 };
  assert.deepEqual(dispatchOverview(local, [pending, ...remote]).map(job => job.id),
    ["waiting", "remote-0", "new-local", "remote-1", "remote-2", "remote-3"]);
});

test("AC-4：派发看板显示本地工单的等待原因并优先显示批次拦截", async () => {
  const { stageFor, stageLabel } = await import(
    new URL("../../src/workbench/public/monitor/stages.mjs", import.meta.url).href
  );
  const queued = { status: "queued", waitingOn: [] };
  const withDependencies = { ...queued, waitingOn: ["前置工单"] };
  const cases = [
    ["待执行授权", { ...queued, waitingReason: "approval" }, "queued", "待执行授权"],
    ["未授权且有依赖", { ...withDependencies, waitingReason: "approval" }, "dependencies", "待执行授权"],
    ["等待前置", { ...withDependencies, waitingReason: "dependencies" }, "dependencies", "等待前置"],
    ["排队中", { ...queued, waitingReason: "queue" }, "queued", "排队中"],
    ["旧排队回执", queued, "queued", "排队中"],
    ["旧依赖回执", withDependencies, "dependencies", "等待前置"],
    ["排队阶段收到未知原因", { ...queued, waitingReason: "constructor" }, "queued", "排队中"],
    ["依赖阶段收到未知原因", { ...withDependencies, waitingReason: "future-reason" }, "dependencies", "等待前置"],
    ["批次拦截", { status: "blocked", waitingOn: [], blockedByBatch: true }, "blocked", "批次拦截 · 未派发"],
    ["批次拦截优先于授权提示", { ...withDependencies, blockedByBatch: true, waitingReason: "approval" }, "dependencies", "批次拦截 · 未派发"],
    ["产物就绪时忽略等待原因", { status: "ready", waitingReason: "approval" }, "ready", "产物就绪"],
  ] as const;

  for (const [description, job, expectedStage, expectedLabel] of cases) {
    const stage = stageFor(job);
    assert.equal(stage, expectedStage, `${description}的阶段`);
    assert.equal(stageLabel(stage, job), expectedLabel, `${description}的文案`);
  }

  const running = { status: "running", waitingReason: "queue" };
  const stage = stageFor(running, { status: "completed" });
  assert.equal(stage, "finalizing");
  assert.equal(stageLabel(stage, running), "正在整理产物");
});

function monitoredWrites() {
  type Store = NonNullable<Parameters<typeof createDispatchMonitor>[2]>;
  const writes: Parameters<Store["save"]>[1][] = [];
  let attempts = 0;
  let fail = false;
  const monitor = createDispatchMonitor("本机", Date.now, {
    load: () => [],
    save(_, value) {
      attempts++;
      if (fail) { fail = false; return false; }
      writes.push(value);
      return true;
    },
  });
  const session = monitor.begin({ title: "调度", task: "测试" });
  return { monitor, session, writes, attempts: () => attempts, failNext() { fail = true; } };
}

test("[Issue #585] [AC-1] 相同模型和账号只保存一次，字段变化独立落盘且保留快照隔离", () => {
  const { monitor, session, writes, attempts } = monitoredWrites();
  for (let i = 0; i < 5; i++) {
    session.model("first");
    session.account("one");
  }
  assert.equal(attempts(), 3);
  assert.deepEqual(writes.map(w => [w.active[0]?.model, w.active[0]?.accountRef]),
    [[undefined, undefined], ["first", undefined], ["first", "one"]]);
  const before = monitor.snapshot().hosts[0]?.active[0];
  assert.ok(before);
  before.model = "外部修改";
  assert.equal(monitor.snapshot().hosts[0]?.active[0]?.model, "first");
  session.model("密码：示例甲");
  session.account("密码：示例乙");
  assert.equal(attempts(), 5);
  assert.equal(writes[3]?.active[0]?.accountRef, "one");
  assert.doesNotMatch(JSON.stringify(writes), /示例[甲乙]/);
  assert.equal(writes[2]?.active[0]?.model, "first");
  assert.equal(before.accountRef, "one");
  session.finish("completed");
  const finished = monitor.snapshot().hosts[0]?.recent;
  session.model("late");
  session.account("late");
  assert.equal(attempts(), 6);
  assert.deepEqual(monitor.snapshot().hosts[0]?.recent, finished);
});

test("[Issue #585] [AC-2] 同值回调和快照可重试保存失败，结束后的回调不重试", () => {
  for (const field of ["model", "account"] as const) {
    const { session, monitor, attempts, writes, failNext } = monitoredWrites();
    const key = field === "model" ? "model" : "accountRef";
    failNext();
    session[field]("first");
    assert.equal(writes.length, 1);
    session[field]("first");
    session[field]("first");
    assert.equal(attempts(), 3);
    assert.equal(writes[1]?.active[0]?.[key], "first");
    failNext();
    session[field]("second");
    monitor.snapshot();
    monitor.snapshot();
    assert.equal(attempts(), 5);
    assert.equal(writes[2]?.active[0]?.[key], "second");
    failNext();
    session.finish("completed");
    session[field]("late");
    assert.equal(attempts(), 6);
    monitor.snapshot();
    assert.equal(attempts(), 7);
    assert.deepEqual(writes[3]?.active, []);
    assert.equal(writes[3]?.recent[0]?.status, "completed");
    assert.equal(writes[3]?.recent[0]?.[key], "second");
  }
});

test("保存的调度快照不随连接和结束而变化", () => {
  const monitor = createDispatchMonitor("本机");
  const session = monitor.begin({ title: "工单", task: "核对快照" });
  const before = monitor.snapshot().hosts[0]?.active[0];
  session.connected("fixture-thread");
  const connected = monitor.snapshot().hosts[0]?.active[0];
  session.finish("completed");
  const finished = monitor.snapshot().hosts[0]?.recent[0];

  assert.equal(before?.status, "connecting");
  assert.equal(before?.threadId, undefined);
  assert.equal(connected?.status, "running");
  assert.equal(connected?.threadId, "fixture-thread");
  assert.equal(finished?.status, "completed");
});

test("修改快照内的活动和历史记录不会改写监视器状态", () => {
  const monitor = createDispatchMonitor("本机");
  const session = monitor.begin({ title: "原工单", task: "核对快照" });
  const active = monitor.snapshot().hosts[0]?.active[0];
  assert.ok(active);
  active.title = "调用方修改";
  assert.equal(monitor.snapshot().hosts[0]?.active[0]?.title, "原工单");

  session.finish("completed");
  const recent = monitor.snapshot().hosts[0]?.recent[0];
  assert.ok(recent);
  recent.status = "failed";
  assert.equal(monitor.snapshot().hosts[0]?.recent[0]?.status, "completed");
});

test("监视器重开 SQLite 保留近期完成记录，旧活跃会话只进入中断历史", async () => {
  const directory = await mkdtemp(join(tmpdir(), "souflow-monitor-history-"));
  const database = join(directory, "monitor.sqlite");
  let clock = 1;
  try {
    const before = openActivityStore(database);
    try {
      const monitor = createDispatchMonitor("本机", () => clock++, before.checkpoint("dispatch-monitor"));
      assert.deepEqual(monitor.snapshot().hosts[0]?.recent, []);
      for (let index = 1; index <= 26; index++) {
        monitor.begin({ title: "调度验证", task: `结束会话 ${index}` }).finish("completed");
      }
      const pending = monitor.begin({ title: "调度验证", task: "等待用户" });
      pending.connected("fixture-thread");
      pending.waiting(true);
    } finally {
      before.close();
    }
    for (let restart = 0; restart < 2; restart++) {
      const after = openActivityStore(database);
      try {
        const restored = createDispatchMonitor("本机", () => clock++, after.checkpoint("dispatch-monitor"));
        const host = restored.snapshot().hosts[0];
        assert.deepEqual(host?.active, []);
        assert.equal(host?.recent.length, 24);
        assert.equal(host?.recent[0]?.task, "等待用户");
        assert.equal(host?.recent[0]?.status, "interrupted");
        assert.equal(host?.recent[0]?.threadId, "fixture-thread");
        assert.equal(host?.recent[0]?.finishedAt, undefined);
        assert.equal(host?.recent[1]?.task, "结束会话 26");
        assert.equal(host?.recent[1]?.status, "completed");
        assert.equal(host?.recent[23]?.task, "结束会话 4");
      } finally {
        after.close();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("远端核验工单按目标设备展示，同一工单保留回执进度并在完成后进入近期概览", async () => {
  const { remoteJobStatus, remoteTopologyJobs } = await import(
    new URL("../../src/workbench/public/monitor/remote-workers.mjs", import.meta.url).href
  );
  const target = { id: "device-a", name: "设备 A" };
  const other = { id: "device-b", name: "设备 B", status: "online" };
  const files = ["a", "b", "c"].map(name => ({ path: `docs/${name}.md`, sha256: name.repeat(64), bytes: 12 }));
  const receipts = files.map(({ sha256, bytes }) => ({ sha256, bytes, headings: 1 }));
  const job = { id: "remote-job", deviceId: target.id, deviceName: target.name, revision: "0".repeat(40), files, queuedAt: 1 };
  const queued = { ...job, status: "queued" as const, receipts: [] };
  const claimed = { ...job, status: "running" as const, receipts: [] };
  const partial = { ...claimed, receipts: receipts.slice(0, 1) };
  const finished = { ...job, status: "ready" as const, receipts, finishedAt: 2 };

  const waiting = { id: job.id, status: "queued", linkState: "idle", label: "等待领取", task: "文件核验 · 0/3" };
  const checking = { ...waiting, status: "running", linkState: "running", label: "正在核验" };
  const received = { ...checking, task: "文件核验 · 1/3" };
  const reconnecting = { ...received, status: "interrupted", linkState: "interrupted", label: "等待重连" };
  const pending = { deviceStatus: "pending", current: queued, expected: [waiting] };
  const offline = { deviceStatus: "offline", current: queued, expected: [waiting] };
  const progressing = { deviceStatus: "online", current: partial, expected: [received] };
  const disconnected = { deviceStatus: "offline", current: partial, expected: [reconnecting] };
  const snapshots = [pending, pending, offline, offline,
    { deviceStatus: "online", current: claimed, expected: [checking] },
    progressing, progressing, disconnected, disconnected, progressing,
    { deviceStatus: "online", current: finished, expected: [] },
  ];

  for (const [index, { deviceStatus, current, expected }] of snapshots.entries()) {
    const devices = [{ ...target, status: deviceStatus }, other];
    const jobs = [{ ...current, deviceStatus }];
    const topology = devices.map(device => remoteTopologyJobs(jobs, device.id, device.status === "online"));
    assert.deepEqual(topology, [expected, []], `第 ${index + 1} 份快照的设备 A 和设备 B`);
  }

  const overview = dispatchOverview([], [finished]);
  assert.deepEqual(overview.map(item => [item.id, remoteJobStatus(item)]), [[job.id, "核验通过"]]);
});
