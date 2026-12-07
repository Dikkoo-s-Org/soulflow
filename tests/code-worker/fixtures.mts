import { randomUUID } from "node:crypto";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";
import type { WorkerAttempt } from "../../src/execution/code-worker/pool.mts";
import { contentDigest, type CodeWork } from "../../src/execution/code-worker/protocol.mts";

export const repo = "owner/repository";

export const first = { id: "00000000-0000-0000-0000-000000000001", name: "第一台 Mac", instance: randomUUID(), repo, slots: 1, ready: true };

export const second = { ...first, id: "00000000-0000-0000-0000-000000000002", name: "第二台 Mac", instance: randomUUID() };

export const digest = contentDigest("approval");

export const revalidate = async () => {};

export const work: CodeWork = {
  repo, issue: 10, issueRevision: digest, revision: "b".repeat(40), upstream: ["a".repeat(40)],
  plan: { flowId: randomUUID(), version: 2, flowDigest: digest, batchDigest: digest },
  files: [{ path: "src/worker.mts", sha256: digest }],
  instructions: "修复已批准的问题。", context: JSON.stringify({ editableFiles: [] }),
};

export function database() {
  const stored = new Map<string, WorkerAttempt>();
  const audit: BusinessEvent[] = [];
  const checkpoint: Checkpoint<WorkerAttempt, BusinessEvent> = {
    load: () => [...stored.values()],
    save(id, row, event) {
      stored.set(id, row);
      if (event) audit.push(event);
      return true;
    },
  };
  return { checkpoint, audit };
}
