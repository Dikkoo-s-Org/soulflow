import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { Flow, } from "../../../src/planning/conversation/flow.mts";
import type { createLocalDispatch } from "../../../src/local-dispatch/batch.mts";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import type { createDecisionDemo } from "../../../src/workbench/decisions/demo.mts";
import { passingQualityReview, } from "../../fixtures/planning-quality.mts";

export type Snapshot = ReturnType<ReturnType<typeof createDecisionDemo>["snapshot"]> & {
  flows: (Flow & { canReplan?: boolean })[];
  dispatches: (ReturnType<ReturnType<typeof createLocalDispatch>["list"]>[number] & {
    acceptance?: { decision: string; actor: { id: string }; note: string }[];
  })[];
  inputLimits: { promptMaxLength: number; answerMaxLength: number };
};

export function completedPlanning(prefix: string): NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]> {
  return options => {
    queueMicrotask(() => options.onThread?.(randomUUID()));
    const fields = (options.outputSchema?.required ?? []) as string[];
    return { finished: Promise.resolve("completed"), close() {}, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(fields.map(field => [field, prefix + field]))) };
  };
}

export async function start(t: TestContext, live?: Parameters<typeof createWorkbenchServer>[1],
  options?: Parameters<typeof createWorkbenchServer>[3], auditPath?: string) {
  const server = createWorkbenchServer(100, live, auditPath, { qualityReviewer: passingQualityReview, ...options });
  let closing: Promise<unknown> | undefined;
  function close() {
    if (closing) return closing;
    closing = once(server, "workbenchClosed");
    server.close();
    server.closeAllConnections();
    return closing;
  }
  t.after(async () => { await close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const post = (path: string, body?: object, origin = url, authorization?: string) => fetch(url + path, {
    method: "POST", headers: { origin, ...(body ? { "Content-Type": "application/json" } : {}), ...(authorization ? { authorization } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const read = async (authorization?: string): Promise<Snapshot> => {
    const response = await fetch(`${url}/api/decisions`, authorization ? { headers: { authorization } } : undefined);
    assert.equal(response.status, 200);
    return response.json();
  };
  return { url, post, read, close };
}

export async function withAuditWriteBlocked(path: string, check: () => Promise<void>) {
  const writer = new DatabaseSync(path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    await check();
  } finally {
    writer.close();
  }
}
