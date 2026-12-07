import { createHash, } from "node:crypto";
import type { Checkpoint } from "../../src/audit/contracts.mts";
import type { BusinessEvent } from "../../src/workbench/business-events.mts";

export function checkpoint<T extends object>(events: BusinessEvent[]): Checkpoint<T, BusinessEvent> {
  const saved = new Map<string, T>();
  return {
    load: () => Array.from(saved.values(), row => structuredClone(row)),
    save(id, row, event) {
      if (event) events.push(structuredClone(event));
      saved.set(id, structuredClone(row));
      return true;
    },
  };
}

export const revision = "a".repeat(40);

export const text = "# 标题\n";

export const sha256 = createHash("sha256").update(text).digest("hex");

export const bytes = Buffer.byteLength(text);

export const files = ["docs/one.md", "docs/two.md"].map(path => ({ path, text, sha256, bytes }));

export const receipt = { sha256, bytes, headings: 1 };
