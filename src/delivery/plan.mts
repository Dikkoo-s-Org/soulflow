import { deliveryPath } from "../connections/git/ticket-files.mts";

export { deliveryPath };

export const deliveryPlanMaxFiles = 16;

// 仅检查仓库相对文件路径的结构，具体路径的授权由调用方提供。
const exactCreatePath = /^(?:[a-z\d_-]+\/)*[a-z\d_-]+(?:\.[a-z\d_-]+)+$/i;

export function validateCreateFiles({ createFiles, files, sourcePaths, isAllowed, maxFiles }: {
  createFiles?: unknown;
  files: readonly string[];
  sourcePaths: readonly string[];
  isAllowed: (path: string) => boolean;
  maxFiles: number;
}): string[] {
  const invalid = () => Error("新建文件清单需在获批额度内，使用获批的精确路径，且不得重复或与编辑、只读路径重叠。");
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 0) throw invalid();
  if (createFiles === undefined) return [];
  if (!Array.isArray(createFiles) || createFiles.length > maxFiles) throw invalid();

  // 宿主机可能忽略大小写。冲突检查保守处理，授权与返回仍使用精确原路径。
  const occupied = [...files, ...sourcePaths].map(path => path.toLowerCase());
  const paths: string[] = [];
  for (const path of createFiles) {
    if (typeof path !== "string" || !exactCreatePath.test(path) || isAllowed(path) !== true) throw invalid();
    const key = path.toLowerCase();
    if (occupied.some(other => key === other || key.startsWith(`${other}/`) || other.startsWith(`${key}/`))) throw invalid();
    occupied.push(key);
    paths.push(path);
  }
  return paths.sort();
}

export type DeliverySpec = { instructions: string; files: string[]; dependsOn: number[]; baseRevision?: string; basePlanPath?: string; sourcePaths?: string[];
  createFiles?: readonly string[];
  sourceFrom?: { path: string; issue: number }[] };

export function parseDeliveryPlan(raw: string): ReadonlyMap<number, DeliverySpec> {
  const value: unknown = JSON.parse(raw);
  const invalid = () => Error("工单计划需指定有效 Issue、已批准的源码或测试路径，以及无环依赖。");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const specs = new Map<number, DeliverySpec>();
  for (const [key, spec] of Object.entries(value)) {
    const number = Number(key);
    if (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(number) || !spec || typeof spec.instructions !== "string"
      || !spec.instructions.trim() || spec.instructions.length > 8000 || !Array.isArray(spec.files) || spec.files.length < 1
      || spec.files.length > deliveryPlanMaxFiles || new Set(spec.files).size !== spec.files.length
      || !spec.files.every((path: unknown) => typeof path === "string"
        && deliveryPath.test(path))
      || !Array.isArray(spec.dependsOn) || !spec.dependsOn.every(Number.isSafeInteger)
      || new Set(spec.dependsOn).size !== spec.dependsOn.length) throw invalid();
    specs.set(number, { instructions: spec.instructions, files: spec.files, dependsOn: spec.dependsOn });
  }
  if (!specs.size) throw invalid();
  const ordering = new Set<number>();
  while (ordering.size < specs.size) {
    const before = ordering.size;
    for (const [number, spec] of specs) {
      if (spec.dependsOn.every(dep => ordering.has(dep))) ordering.add(number);
    }
    if (ordering.size === before) throw invalid();
  }
  return specs;
}
