export const deliveryPath = /^(src|tests)\/(?:[a-z\d_-]+\/)*[a-z\d_.-]+\.(?:mjs|mts|ts|js|css|html)$/i;

export const deliveryPlanMaxFiles = 16;

export type DeliverySpec = { instructions: string; files: string[]; dependsOn: number[]; baseRevision?: string; basePlanPath?: string; sourcePaths?: string[];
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
