import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { CodeWorkerPool, } from "../src/execution/code-worker-pool.mts";
import { contentDigest, type CodeWork } from "../src/execution/code-worker-protocol.mts";
import { deviceWaitBinding } from "../src/delivery/device-wait.mts";
import { queueRepo, workerTimeout, fileFor, fileText, type QueueDevice, queueDevice, nextOffer, acceptOffer, finishOffer, queueFixture } from "./fixtures/worker-receipt-recovery.mts";

async function occupyWorker(workers: CodeWorkerPool, device: QueueDevice, work: CodeWork) {
  const signal = AbortSignal.timeout(workerTimeout);
  const poll = workers.poll(device, signal);
  const result = workers.execute(work, signal, workerTimeout, () => undefined, async () => undefined).catch(() => undefined);
  const offer = await nextOffer(poll);
  assert.equal(await acceptOffer(workers, device, offer), 200);
  return { offer, result };
}

test("AC-1、AC-2 单执行位跳过等待中的 A，重启及回执重放保留 A 的一次派发", async t => {
  for (const numbers of [[2], [1, 2]]) {
    await t.test(numbers.length === 1 ? "仅有 B" : "A 排在 B 前面", async () => {
      const fixture = await queueFixture(numbers);
      const a = queueDevice("a"), b = queueDevice("b");
      const original = fixture.claims.get("1");
      let session = fixture.open();
      try {
        const poll = session.workers.poll(b, AbortSignal.timeout(workerTimeout));
        await session.dispatch.refresh();
        const offer = await nextOffer(poll);
        assert.deepEqual(session.prepares, [2]);
        assert.deepEqual(offer.work, fixture.work(2));
        assert.equal(fixture.attempts.get(offer.id)?.device, b.id);
        assert.equal(fixture.attempts.size, 1);
        assert.deepEqual(fixture.writes, []);
        const saved = fixture.claims.get("1");
        if (original) {
          assert.ok(saved?.deviceWait);
          assert.equal(saved.phase, "waitingDevice");
          assert.deepEqual(saved.deviceWait, { version: 1, binding: deviceWaitBinding(queueRepo, original) });
          await session.dispatch.refresh();
          await session.dispatch.refresh();
          assert.deepEqual(session.prepares, [2]);
          assert.deepEqual(fixture.waiting, [1]);
        }
        assert.equal(await acceptOffer(session.workers, b, offer), 200);
        finishOffer(session.workers, b, offer);
        await setImmediate();
        assert.deepEqual(fixture.writes, [2]);
        if (!original || !saved) return;

        await session.close();
        session = fixture.open();
        await session.dispatch.refresh();
        const restored = fixture.claims.get("1");
        assert.ok(restored);
        assert.equal(restored.phase, "waitingDevice");
        assert.equal(restored.account, original.account);
        assert.equal(restored.claimedBy, original.claimedBy);
        assert.deepEqual(restored.approval, original.approval);
        assert.deepEqual(restored.delivery, original.delivery);
        assert.deepEqual(restored.deviceWait, saved.deviceWait);
        assert.deepEqual(session.prepares, []);

        const laterPoll = session.workers.poll(a, AbortSignal.timeout(workerTimeout));
        await session.dispatch.refresh();
        const laterOffer = await nextOffer(laterPoll);
        assert.deepEqual(laterOffer.work, fixture.work(1));
        assert.deepEqual(session.prepares, [1]);
        assert.equal(fixture.claims.get("1")?.deviceWait?.offered, laterOffer.id);
        const replay = await nextOffer(session.workers.poll(a, AbortSignal.timeout(workerTimeout)));
        assert.deepEqual(replay, laterOffer);
        assert.equal(await acceptOffer(session.workers, a, replay), 200);
        assert.equal(await acceptOffer(session.workers, a, replay), 200);
        const repeat = new AbortController();
        const repeatedPoll = session.workers.poll(a, repeat.signal);
        await session.dispatch.refresh();
        repeat.abort();
        assert.deepEqual(await repeatedPoll, { status: 200, offer: null });

        await session.close();
        session = fixture.open();
        const afterRestart = new AbortController();
        const restartedPoll = session.workers.poll(a, afterRestart.signal);
        await session.dispatch.refresh();
        afterRestart.abort();
        assert.deepEqual(await restartedPoll, { status: 200, offer: null });
        assert.equal(await acceptOffer(session.workers, a, replay), 410);
        assert.deepEqual([...fixture.attempts.values()].filter(row => row.issue === 1).map(row => row.id), [laterOffer.id]);
        assert.deepEqual(fixture.accepted, [offer.id, laterOffer.id]);
        assert.deepEqual(session.prepares, []);
        assert.deepEqual(fixture.writes, [2]);
      } finally { await session.close(); }
    });
  }
});

test("AC-3 预检、最终选机和受理各自核对当前设备资格", async t => {
  for (const scenario of ["not-ready", "wrong-repo", "not-permitted", "full", "slot-taken", "file-too-large", "device-revoked", "issue-reassigned"]) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([1]);
      const a = queueDevice(scenario === "not-permitted" ? "b" : "a", {
        ready: scenario !== "not-ready", repo: scenario === "wrong-repo" ? "a/other" : queueRepo,
        ...(scenario === "file-too-large" ? { editFileBytes: 1 } : {}),
      });
      if (scenario === "full" || scenario === "slot-taken") fixture.grants.set(a.id, new Set([1, 2]));
      let release = () => {};
      const hold = new Promise<void>(resolve => { release = resolve; });
      const session = fixture.open(scenario === "slot-taken" ? { beforeExecute: () => hold } : {});
      const { workers, dispatch, prepares, starts } = session;
      const polling = new AbortController();
      try {
        if (scenario === "slot-taken") {
          const firstPoll = workers.poll(a, polling.signal);
          await dispatch.refresh();
          await setImmediate();
          assert.deepEqual(prepares, [1]);
          polling.abort();
          assert.deepEqual(await firstPoll, { status: 200, offer: null });
        }
        const busy = scenario === "full" || scenario === "slot-taken" ? await occupyWorker(workers, a, fixture.work(2)) : undefined;
        const secondPoll = new AbortController();
        const poll = workers.poll(a, secondPoll.signal);
        try {
          release();
          await dispatch.refresh();
          await setImmediate();
          if (scenario === "device-revoked" || scenario === "issue-reassigned") {
            const offer = await nextOffer(poll);
            if (scenario === "device-revoked") fixture.grants.delete(a.id);
            else {
              const issue = fixture.issues.get(1);
              assert.ok(issue);
              fixture.issues.set(1, { ...issue, assignees: ["other"] });
            }
            assert.equal(await acceptOffer(workers, a, offer), 403);
            assert.equal(fixture.attempts.get(offer.id)?.state, "offered");
            assert.deepEqual(fixture.accepted, []);
            assert.deepEqual(starts, []);
          } else {
            assert.deepEqual(prepares, scenario === "slot-taken" || scenario === "file-too-large" ? [1] : []);
            assert.equal(fixture.claims.get("1")?.phase, "waitingDevice");
            assert.equal([...fixture.attempts.values()].filter(row => row.issue === 1).length, 0);
            secondPoll.abort();
            assert.deepEqual(await poll, { status: 200, offer: null });
          }
        } finally { secondPoll.abort(); }
        if (busy) {
          finishOffer(workers, a, busy.offer);
          assert.equal((await busy.result)?.phase, "tested");
        }
        assert.deepEqual(fixture.writes, []);
      } finally { polling.abort(); release(); await session.close(); }
    });
  }
});

test("AC-1、AC-3 最终选机时空位消失或文件超限会让 B 先开工", async t => {
  for (const scenario of ["slot-taken", "revalidation-slot-lost", "file-too-large", "cleanup-failed"] as const) {
    await t.test(scenario, async () => {
      const fixture = await queueFixture([1, 2]);
      const a = queueDevice("a", scenario === "file-too-large" ? { editFileBytes: 1 } : {});
      const b = queueDevice("b");
      const original = fixture.claims.get("1");
      assert.ok(original);
      let release = () => {};
      const hold = new Promise<void>(resolve => { release = resolve; });
      let offerCheckStarted = false;
      const session = fixture.open(scenario === "revalidation-slot-lost" ? {
        async beforeOffer(issue) {
          if (issue !== 1) return;
          offerCheckStarted = true;
          await hold;
        },
      } : { beforeExecute: async issue => { if (issue === 1) await hold; },
        ...(scenario === "cleanup-failed" ? { retainedArtifactOnDeferral: "issue-1-retained" } : {}) });
      const { workers, dispatch, prepares } = session;
      const stop = new AbortController();
      try {
        const initialPoll = new AbortController();
        const pollA = workers.poll(a, AbortSignal.any([stop.signal, initialPoll.signal]));
        const pollB = workers.poll(b, AbortSignal.any([stop.signal, AbortSignal.timeout(workerTimeout)]));
        await dispatch.refresh();
        await setImmediate();
        assert.deepEqual(prepares, [1]);
        let occupied: Awaited<ReturnType<typeof occupyWorker>> | undefined;
        if (scenario !== "file-too-large") {
          assert.equal(offerCheckStarted, scenario === "revalidation-slot-lost");
          initialPoll.abort();
          assert.deepEqual(await pollA, { status: 200, offer: null });
        }
        if (scenario === "slot-taken") {
          fixture.grants.set("a", new Set([1, 3]));
          const other = fixture.work(1);
          occupied = await occupyWorker(workers, a, { ...other, issue: 3,
            files: [{ path: fileFor(3), sha256: contentDigest(fileText), bytes: Buffer.byteLength(fileText) }],
            context: JSON.stringify({ editableFiles: [{ path: fileFor(3), text: fileText }], readOnlySources: {} }) });
        }
        release();
        await setImmediate();
        await dispatch.refresh();
        const offerB = await nextOffer(pollB);
        assert.equal(offerB.work.issue, 2);
        assert.deepEqual(prepares, [1, 2]);
        const waiting = fixture.claims.get("1");
        assert.equal(waiting?.phase, "waitingDevice");
        assert.deepEqual(waiting?.approval, original.approval);
        assert.equal(waiting?.deviceWait?.offered, undefined);
        assert.equal([...fixture.attempts.values()].filter(attempt => attempt.issue === 1).length, 0);
        assert.deepEqual(session.cleanupFailures, scenario === "cleanup-failed"
          ? [{ subject: `${queueRepo}#1`, artifact: "issue-1-retained" }] : []);
        assert.equal(await acceptOffer(workers, b, offerB), 200);
        finishOffer(workers, b, offerB);
        await setImmediate();
        if (scenario === "file-too-large") {
          await dispatch.refresh();
          await setImmediate();
          assert.deepEqual(prepares, [1, 2]);
          initialPoll.abort();
          assert.deepEqual(await pollA, { status: 200, offer: null });
        }
        if (occupied) {
          finishOffer(workers, a, occupied.offer);
          assert.equal((await occupied.result)?.phase, "tested");
        }
        const recovered = queueDevice("a");
        const nextA = workers.poll(recovered, AbortSignal.any([stop.signal, AbortSignal.timeout(workerTimeout)]));
        await dispatch.refresh();
        const offerA = await nextOffer(nextA);
        assert.deepEqual(offerA.work, fixture.work(1));
        assert.deepEqual(prepares, [1, 2, 1]);
        assert.equal(await acceptOffer(workers, recovered, offerA), 200);
        finishOffer(workers, recovered, offerA);
        await setImmediate();
        assert.deepEqual([...fixture.attempts.values()].filter(attempt => attempt.issue === 1).map(attempt => attempt.id), [offerA.id]);
        assert.deepEqual(fixture.writes, [2, 1]);
      } finally {
        stop.abort();
        release();
        await session.close();
      }
    });
  }
});

test("AC-1 两张工单依次让出同一执行位，持续就绪的 C 先派发", async () => {
  const fixture = await queueFixture([1, 2, 3]);
  fixture.grants.set("c", new Set([3]));
  const stop = new AbortController();
  const firstPolls = new Map([[1, new AbortController()], [2, new AbortController()]]);
  const session = fixture.open({ async beforeExecute(issue) {
    firstPolls.get(issue)?.abort();
    firstPolls.delete(issue);
  } });
  const { workers, dispatch, prepares } = session;
  const a = queueDevice("a"), b = queueDevice("b"), c = queueDevice("c");
  const poll = (device: QueueDevice, signal = stop.signal) =>
    workers.poll(device, AbortSignal.any([signal, stop.signal, AbortSignal.timeout(workerTimeout)]));
  const initialA = poll(a, firstPolls.get(1)?.signal);
  const initialB = poll(b, firstPolls.get(2)?.signal);
  const pollC = poll(c);
  try {
    await dispatch.refresh();
    await setImmediate();
    assert.deepEqual(prepares, [1]);
    assert.deepEqual(await initialA, { status: 200, offer: null });
    const pollA = poll(a);
    await dispatch.refresh();
    await setImmediate();
    assert.deepEqual(prepares, [1, 2]);
    assert.deepEqual(await initialB, { status: 200, offer: null });
    const pollB = poll(b);
    await dispatch.refresh();
    await setImmediate();
    assert.deepEqual(prepares, [1, 2, 3]);
    assert.deepEqual([...fixture.attempts.values()].map(attempt => attempt.issue), [3]);
    assert.equal(fixture.claims.get("1")?.phase, "waitingDevice");
    assert.equal(fixture.claims.get("2")?.phase, "waitingDevice");
    for (const [number, device, pending] of [[3, c, pollC], [1, a, pollA], [2, b, pollB]] as const) {
      const offer = await nextOffer(pending);
      assert.deepEqual(offer.work, fixture.work(number));
      assert.equal(await acceptOffer(workers, device, offer), 200);
      finishOffer(workers, device, offer);
      await setImmediate();
      await dispatch.refresh();
    }
    assert.deepEqual(prepares, [1, 2, 3, 1, 2]);
    assert.deepEqual(fixture.writes, [3, 1, 2]);
  } finally {
    stop.abort();
    await session.close();
  }
});
