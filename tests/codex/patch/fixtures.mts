import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export const path = "src/demo.mts";
export const sources = new Map([[path, { content: "original\nrepeat\nrepeat\n", mode: 0o644 }]]);
export const valid = { path, before: "original", after: "updated" };
export const reply = (edits: unknown[]) => JSON.stringify({ report: "fixture", edits });

export async function patchWorkspace(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "souflow-patch-validation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
