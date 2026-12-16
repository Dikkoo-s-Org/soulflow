import { sha256Hex } from "../integrity/sha256.mts";
import { Ajv } from "ajv";
import { scrubAuditText } from "../audit/redaction.mts";
import type { QualityBinding, Verification } from "./tickets/quality.mts";
import { findingFields, type Finding } from "./tickets/quality/finding.mts";

export type DeliveryReviewKey = {
  repo: string; issue: number; issueRevision: string; pull: number; head: string; mergeBase: string;
  plan: { id: string; version: number; quality: QualityBinding };
  verification?: { digest: string; integration: string; observedAt: string; expiresAt: string };
};
export type DeliveryCriterion = Verification & { text: string };
export type DeliveryReviewScope = {
  request: string; criteria: readonly DeliveryCriterion[]; files: readonly string[];
};
export type DeliveryEvidence = { id: string; text: string } & (
  { kind: "change" | "rule" } | { kind: "verification"; criteria: readonly string[]; outcome?: "pass" | "partial" | "fail";
    supportsPass?: false });
export type DeliveryReviewPacket = {
  key: DeliveryReviewKey;
  request: string;
  criteria: readonly DeliveryCriterion[];
  evidence: readonly DeliveryEvidence[];
};
const axes = ["implementation", "requirements"] as const;
export type DeliveryReviewAxis = (typeof axes)[number];
const quoteMismatchReason = "引用编号及引文长度有效，但引文未逐字出现在对应的固定证据中。";
export type DeliveryReviewCorrection = { readonly criterionIds: readonly string[]; readonly reason: typeof quoteMismatchReason };
export type DeliveryReviewer = (axis: DeliveryReviewAxis, packet: DeliveryReviewPacket, signal: AbortSignal, flowId?: string,
  correction?: DeliveryReviewCorrection) => Promise<string | undefined>;
type RequirementsReview = { criteria: (Finding & { criterion: string })[] };
export type DeliveryReviewReceipt = {
  packetId: string;
  key: DeliveryReviewKey;
  implementation?: Finding;
  requirements?: RequirementsReview;
  status: "pass" | "block" | "incomplete";
};

export const deliveryReviewLimits = { summary: 500, references: 6, quote: 240 } as const;
function schema<T extends Record<string, object>>(properties: T) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}
export function deliveryReviewSchema(axis: DeliveryReviewAxis) {
  return axis === "implementation" ? schema(findingFields) : schema({
    criteria: { type: "array", items: schema({ criterion: { type: "string" }, ...findingFields }) },
  });
}

const ajv = new Ajv({ coerceTypes: false, removeAdditional: false, useDefaults: false });
const reviewValidators = {
  implementation: ajv.compile<Finding>(deliveryReviewSchema("implementation")),
  requirements: ajv.compile<RequirementsReview>(deliveryReviewSchema("requirements")),
};

function parseFinding(value: Finding, references: ReadonlyMap<string, string>, onQuoteMismatch?: () => void) {
  const { status, summary, evidence } = value;
  if (!summary.trim() || summary.length > deliveryReviewLimits.summary || !evidence.length
    || evidence.length > deliveryReviewLimits.references) {
    throw Error("复核结论缺少有效说明或证据。");
  }
  const seen = new Set<string>();
  const quotes = evidence.map(({ ref, quote }) => {
    const text = references.get(ref);
    if (text === undefined || quote.trim().length < 2 || quote.length > deliveryReviewLimits.quote) {
      throw Error("复核引用编号或引文长度无效。");
    }
    const citation = JSON.stringify([ref, quote]);
    if (seen.has(citation)) throw Error("复核重复引用了同一条证据。");
    seen.add(citation);
    if (!text.includes(quote)) {
      if (!onQuoteMismatch) throw Error("复核引用无法在固定证据中找到。");
      onQuoteMismatch();
    }
    return { ref, quote };
  });
  return { status, summary: scrubAuditText(summary.trim()), evidence: quotes } satisfies Finding;
}

function parseReview<T>(raw: string | undefined, validate: (value: unknown) => value is T): T {
  return validateReview(JSON.parse(raw ?? "null"), validate);
}

function validateReview<T>(value: unknown, validate: (value: unknown) => value is T): T {
  if (!validate(value)) throw Error("复核记录格式无效。");
  return value;
}

async function reviewImplementation(packet: DeliveryReviewPacket, run: DeliveryReviewer,
  signal: AbortSignal, flowId?: string): Promise<Finding> {
  const request = async () => {
    signal.throwIfAborted();
    const raw = await run("implementation", structuredClone(packet), signal, flowId);
    signal.throwIfAborted();
    return raw;
  };
  const raw = await request();
  if (typeof raw !== "string" || !raw.trim()) throw Error("复核记录格式无效。");

  // 只有首答本身的 JSON 语法错误允许重试，执行异常和复核校验失败均直接结束。
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    value = JSON.parse((await request()) ?? "null");
  }
  const facts = new Map(packet.evidence.map(item => [item.id, item.text]));
  const finding = parseFinding(validateReview(value, reviewValidators.implementation), facts);
  if (!packet.evidence.some(item => item.kind === "change" && finding.evidence.some(quote => quote.ref === item.id))) {
    throw Error("实现复核缺少当前提交的代码或测试证据。");
  }
  return finding;
}

function parseRequirements(value: RequirementsReview, packet: DeliveryReviewPacket,
  scope = packet.criteria, onQuoteMismatch?: (id: string) => void): RequirementsReview {
  const expected = new Map(scope.map(item => [item.criterion, item.text]));
  const remaining = new Set(expected.keys());
  if (value.criteria.length !== remaining.size || value.criteria.some(row => !remaining.delete(row.criterion))) {
    throw Error("需求复核必须逐项覆盖指定验收编号，每项恰好一次。");
  }
  const facts = new Map(packet.evidence.map(item => [item.id, item.text]));
  const criteria = value.criteria.map(row => {
    const id = row.criterion;
    const criterionRef = `criterion:${id}`;
    const finding = parseFinding(row, new Map(facts).set(criterionRef, expected.get(id) ?? ""),
      onQuoteMismatch && (() => onQuoteMismatch(id)));
    if (!finding.evidence.some(quote => quote.ref === criterionRef)
      || (finding.status === "pass" && packet.evidence.some(evidence => evidence.kind === "verification"
        && evidence.criteria.includes(id) && (evidence.outcome === "partial" || evidence.outcome === "fail")))
      || (finding.status === "pass" && !packet.evidence.some(evidence => evidence.kind === "verification"
        && evidence.supportsPass !== false && (evidence.outcome === undefined || evidence.outcome === "pass") && evidence.criteria.includes(id)
        && finding.evidence.some(quote => quote.ref === evidence.id)))) throw Error("需求复核缺少该验收项或实际验证的证据。");
    return { criterion: id, ...finding };
  });
  return { criteria };
}

async function reviewRequirements(packet: DeliveryReviewPacket, run: DeliveryReviewer, signal: AbortSignal, flowId?: string) {
  signal.throwIfAborted();
  const raw = await run("requirements", structuredClone(packet), signal, flowId);
  signal.throwIfAborted();
  const original = parseReview(raw, reviewValidators.requirements);
  const mismatches = new Set<string>();
  const first = parseRequirements(original, packet, packet.criteria, id => mismatches.add(id));
  if (!mismatches.size) return first;

  // 其余校验必须全部通过才能追加复核。纠正调用只接收固定包、编号和服务端原因。
  signal.throwIfAborted();
  const correctedRaw = await run("requirements", structuredClone(packet), signal, flowId,
    { criterionIds: [...mismatches], reason: quoteMismatchReason });
  signal.throwIfAborted();
  const corrected = parseReview(correctedRaw, reviewValidators.requirements);
  parseRequirements(corrected, packet, packet.criteria.filter(item => mismatches.has(item.criterion)));
  const replacements = new Map(corrected.criteria.map(row => [row.criterion, row]));
  return parseRequirements({ criteria: original.criteria.map(row => replacements.get(row.criterion) ?? row) }, packet);
}

type DeliveryReviewEligibilityReason =
  | { code: "missing-receipt" | "repo-mismatch" | "pull-mismatch" | "head-mismatch" | "implementation-blocked"
      | "missing-implementation" | "missing-requirements" | "inconsistent-status" }
  | { code: "requirement-blocked"; criterion: string };

/** 调用方须先校验回执并确认其属于当前有效复核范围。 */
export function deliveryReviewEligibility(target: Pick<DeliveryReviewKey, "repo" | "pull" | "head">,
  receipt?: DeliveryReviewReceipt): { eligible: boolean; reasons: DeliveryReviewEligibilityReason[] } {
  if (!receipt) return { eligible: false, reasons: [{ code: "missing-receipt" }] };
  const { key, implementation, requirements } = receipt;
  if (key.repo !== target.repo) return { eligible: false, reasons: [{ code: "repo-mismatch" }] };
  if (key.pull !== target.pull) return { eligible: false, reasons: [{ code: "pull-mismatch" }] };
  if (key.head !== target.head) return { eligible: false, reasons: [{ code: "head-mismatch" }] };

  const reasons: DeliveryReviewEligibilityReason[] = [];
  const criteria = requirements?.criteria ?? [];
  const blockedRequirements = criteria.filter(row => row.status === "block");
  const implementationBlocked = implementation?.status === "block";
  if (implementationBlocked) reasons.push({ code: "implementation-blocked" });
  for (const { criterion } of blockedRequirements) reasons.push({ code: "requirement-blocked", criterion });
  if (!implementation) reasons.push({ code: "missing-implementation" });
  if (criteria.length === 0) reasons.push({ code: "missing-requirements" });

  const passed = implementation?.status === "pass" && criteria.length > 0 && criteria.every(row => row.status === "pass");
  const status = implementationBlocked || blockedRequirements.length > 0 ? "block" : passed ? "pass" : "incomplete";
  if (receipt.status !== status) reasons.push({ code: "inconsistent-status" });
  return { eligible: status === "pass" && reasons.length === 0, reasons };
}

function hasNonblankText(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

export function proofTime(value: unknown) {
  // 证明与工作台时钟共用毫秒精度，不允许解析时截断更小的时间单位。
  const instant = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
  if (typeof value !== "string" || !instant.test(value)) return NaN;
  // Date.parse 会把不存在的日期顺延到下月，按证明自身的日历日期单独核对。
  const day = value.slice(0, 10);
  const midnight = Date.parse(day);
  if (!Number.isFinite(midnight) || !new Date(midnight).toISOString().startsWith(day)) return NaN;
  return Date.parse(value);
}

/** 调用方负责核验真实来源、当前复核范围及引用有效期。草稿中的摘要是未经信任的纯文本。 */
export function projectExperienceDraft(target: Pick<DeliveryReviewKey, "repo" | "issue" | "pull" | "head">,
  receipt: DeliveryReviewReceipt | undefined, now = Date.now()) {
  if (!receipt || receipt.key.issue !== target.issue || !deliveryReviewEligibility(target, receipt).eligible) return;

  const { key, packetId, implementation, requirements } = receipt;
  if (!implementation || !requirements || !hasNonblankText(packetId) || !hasNonblankText(implementation.summary)) return;

  const { verification } = key;
  if (verification !== undefined) {
    const observedAt = proofTime(verification?.observedAt);
    const expiresAt = proofTime(verification?.expiresAt);
    if (!(observedAt <= now && now < expiresAt)) return;
  }

  const seen = new Set<string>();
  const criteria: { criterion: string; summary: string }[] = [];
  for (const { criterion, summary } of requirements.criteria) {
    if (!hasNonblankText(criterion) || seen.has(criterion) || !hasNonblankText(summary)) return;
    seen.add(criterion);
    criteria.push({ criterion, summary });
  }
  const { repo, issue, pull, head } = key;
  return { status: "pending" as const, repo, issue, pull, head, packetId, summary: implementation.summary, criteria };
}

export function deliveryReviewPacketId(packet: DeliveryReviewPacket) {
  return sha256Hex(JSON.stringify(packet));
}

export async function reviewDelivery(packet: DeliveryReviewPacket, run: DeliveryReviewer, signal: AbortSignal,
  flowId?: string): Promise<DeliveryReviewReceipt> {
  // 两侧每次调用都独立复制固定快照，任何一方的判断都不会作为另一方的输入。
  signal.throwIfAborted();
  const packetId = deliveryReviewPacketId(packet);
  if (!packet.criteria.length || new Set(packet.criteria.map(item => item.criterion)).size !== packet.criteria.length
    || new Set(packet.evidence.map(item => item.id)).size !== packet.evidence.length
    || packet.evidence.some(item => item.id.startsWith("criterion:"))) return { packetId, key: packet.key, status: "incomplete" };
  const [implementation, requirements] = await Promise.allSettled([
    Promise.resolve().then(() => reviewImplementation(packet, run, signal, flowId)),
    Promise.resolve().then(() => reviewRequirements(packet, run, signal, flowId)),
  ]);
  signal.throwIfAborted();
  const code = implementation.status === "fulfilled" ? implementation.value : undefined;
  const product = requirements.status === "fulfilled" ? requirements.value : undefined;
  const blocked = code?.status === "block" || product?.criteria.some(item => item.status === "block");
  return { packetId, key: packet.key, ...(code ? { implementation: code } : {}), ...(product ? { requirements: product } : {}),
    status: blocked ? "block" : code && product ? "pass" : "incomplete" };
}
