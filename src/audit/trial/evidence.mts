import { isDeepStrictEqual } from "node:util";

export type Alias = (category: string, value: unknown) => string | null;
export const present = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
export const identity = (...parts: (string | number)[]) => JSON.stringify(parts);

export function trialAliases(): Alias {
  const groups = new Map<string, Map<string, string>>();
  return (category, value) => {
    if (!present(value)) return null;
    const group = groups.get(category) ?? new Map<string, string>();
    groups.set(category, group);
    const alias = group.get(value) ?? `${category}-${group.size + 1}`;
    group.set(value, alias);
    return alias;
  };
}

export function indexEvidence<T>(index: Map<string, { value: T; conflict: boolean }>, key: string, value: T) {
  const previous = index.get(key);
  if (!previous) index.set(key, { value, conflict: false });
  else if (!isDeepStrictEqual(previous.value, value)) previous.conflict = true;
}
