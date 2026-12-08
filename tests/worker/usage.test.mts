import assert from "node:assert/strict";
import test from "node:test";
import { IssueVerificationUncertain } from "../../src/delivery/execution-contracts.mts";
import { createCodeWorkerPool } from "../../src/execution/code-worker/pool.mts";
import { compactCodeFailure, contentDigest, readCodeReceipt, type CodeReceipt } from "../../src/execution/code-worker/protocol.mts";
import { acceptOffer, nextOffer, queueDevice, queueFixture, queueRepo, startOffer, workerTimeout, memory } from "./fixtures.mts";

const counts = { inputTokens: 60, cachedInputTokens: 20, outputTokens: 10, reasoningOutputTokens: 4, totalTokens: 70 };

test("设备已完成和迟到回执保存两轮用量，重发只计一次", async t => {
  for (const interrupted of [false, true]) await t.test(interrupted ? "主机已重启" : "正常回执", async () => {
    const { attempts, work } = await queueFixture([1]);
    const allowed = new Set(["a", "b"]);
    const device = queueDevice("a");
    let pool = createCodeWorkerPool(memory(attempts), allowed);
    try {
      const signal = AbortSignal.timeout(workerTimeout);
      const pending = pool.poll(device, signal);
      const job = pool.execute(work(1), signal, workerTimeout, () => {}, async () => {});
      const offer = await nextOffer(pending);
      assert.equal(await acceptOffer(pool, device, offer), 200);
      startOffer(pool, device, offer);
      const receipt = { phase: "tested", id: offer.id, digest: offer.digest, at: 3, output: "候选",
        patch: contentDigest("patch"), tokenTurns: [{ stage: "development", usage: counts }, { stage: "patch-retry" }] } satisfies CodeReceipt;
      const parsed = readCodeReceipt(receipt);
      assert.ok(parsed);
      assert.deepEqual(readCodeReceipt(compactCodeFailure(receipt)), {
        id: offer.id, digest: offer.digest, at: 3, phase: "failed", failureReason: "receipt-too-large", tokenTurns: receipt.tokenTurns,
      });
      assert.equal(readCodeReceipt({ ...receipt, tokenTurns: [{ stage: "development", usage: { ...counts, totalTokens: 100 } }] }), undefined);
      assert.equal(readCodeReceipt({ ...receipt, phase: "accepted" }), undefined);
      assert.equal(readCodeReceipt({ ...receipt, tokenTurns: [{ stage: "patch-retry" }] }), undefined);
      if (interrupted) {
        const stopped = assert.rejects(job, IssueVerificationUncertain);
        pool.close();
        await stopped;
        pool = createCodeWorkerPool(memory(attempts), allowed);
      }
      assert.equal(pool.receipt(queueDevice("b"), parsed), 409);
      assert.equal(pool.receipt(device, parsed), interrupted ? 410 : 200);
      assert.equal(pool.receipt(device, parsed), interrupted ? 410 : 200);
      assert.equal(pool.receipt(device, { ...receipt, tokenTurns: [{ stage: "development" }] }), 409);
      if (!interrupted) assert.equal((await job).phase, "tested");
      const entries = pool.attemptsForIssue(queueRepo, 1);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.state, interrupted ? "interrupted" : "tested");
      assert.deepEqual(entries[0]?.receipt?.tokenTurns, receipt.tokenTurns);
      assert.equal(pool.attemptsForIssue("another/repo", 1).length, 0);
    } finally {
      pool.close();
    }
  });
});
