import type { StoredClaim } from "./state.mts";

type Delivery = Readonly<NonNullable<StoredClaim["delivery"]>>;
type DeviceWait = Readonly<NonNullable<StoredClaim["deviceWait"]>>;
type Target = Readonly<NonNullable<StoredClaim["target"]>>;

export type ClaimPhase = Readonly<
  | { phase: "claiming" | "running" | "conflict" | "uncertain" | "failed" }
  | { phase: "waiting" | "checkingSources" | "developing"; delivery: Delivery }
  | { phase: "waitingDevice"; delivery: Delivery; deviceWait: DeviceWait }
  | { phase: "deviceOffered"; delivery: Delivery; deviceWait: DeviceWait & { readonly offered: string } }
  | { phase: "readyToPublish"; delivery: Delivery; prepared: Readonly<NonNullable<StoredClaim["prepared"]>> }
  | { phase: "publishing"; target: Target }
  | { phase: "submitted"; target: Target; pull: Readonly<NonNullable<StoredClaim["pull"]>> }
  | { phase: "deliveryFailed"; failure: Readonly<NonNullable<StoredClaim["failure"]>> }
  | { phase: "done"; report: string }>;

// 旧记录可缺少阶段操作所需的证据。视图只供当前操作读取，保存仍使用原始记录。
export function narrowClaim(claim: StoredClaim): ClaimPhase | undefined {
  const { phase, delivery, deviceWait, prepared, target, pull, failure, report } = claim;
  switch (phase) {
    case "claiming":
    case "running":
    case "conflict":
    case "uncertain":
    case "failed":
      return { phase };
    case "waiting":
    case "checkingSources":
    case "developing":
      return delivery && { phase, delivery };
    case "waitingDevice":
      return delivery && deviceWait && { phase, delivery, deviceWait };
    case "deviceOffered":
      return delivery && deviceWait?.offered
        ? { phase, delivery, deviceWait: { ...deviceWait, offered: deviceWait.offered } }
        : undefined;
    case "readyToPublish":
      return delivery && prepared && { phase, delivery, prepared };
    case "publishing":
      return target && { phase, target };
    case "submitted":
      return target && pull && { phase, target, pull };
    case "deliveryFailed":
      return failure && { phase, failure };
    case "done":
      return report === undefined ? undefined : { phase, report };
  }
}
