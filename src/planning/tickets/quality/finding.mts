import { QualityReviewError } from "../errors.mts";
import { scrubAuditText } from "../../../audit/redaction.mts";
import { qualityReviewLimits } from "./policy.mts";

export type Quote = { ref: string; quote: string };
export type Finding = { status: "pass" | "block"; summary: string; evidence: Quote[] };

export const findingFields = {
  status: { type: "string", enum: ["pass", "block"] }, summary: { type: "string" },
  evidence: { type: "array", items: { type: "object", additionalProperties: false, required: ["ref", "quote"],
    properties: { ref: { type: "string" }, quote: { type: "string" } } } },
};

export function reviewObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export class ReviewFindingFormatError extends QualityReviewError {}

export class ReviewQuoteMismatchError extends ReviewFindingFormatError {
  readonly field: string;

  constructor(field: string) {
    super(`质量复核引用无法在本轮资料找到。${field} 必须逐字出现在 ref 对应的正文。`);
    this.field = field;
  }
}

export function readFinding(value: unknown, packet: { references: Record<string, string> }, referenceLimit: number,
  location?: string): Finding {
  const row = reviewObject(value);
  if (!row) throw new ReviewFindingFormatError("质量复核需要返回 JSON 对象。");
  if (row.status !== "pass" && row.status !== "block") {
    throw new ReviewFindingFormatError("质量复核 status 必须为 pass 或 block。");
  }
  if (typeof row.summary !== "string" || !row.summary.trim()) {
    throw new ReviewFindingFormatError("质量复核 summary 必须为非空字符串。");
  }
  if (row.summary.length > qualityReviewLimits.summaryCharacters) {
    throw new ReviewFindingFormatError(`质量复核 summary 超长（${row.summary.length} / ${qualityReviewLimits.summaryCharacters} 字符）。`);
  }
  if (!Array.isArray(row.evidence) || !row.evidence.length || row.evidence.length > referenceLimit) {
    const count = Array.isArray(row.evidence) ? `，本次返回 ${row.evidence.length} 条` : "";
    throw new ReviewFindingFormatError(`质量复核结论缺少依据。evidence 必须是包含 1 至 ${referenceLimit} 条引用的数组${count}。`);
  }
  const evidence = row.evidence.map((entry, index) => {
    const { ref, quote } = reviewObject(entry) ?? {};
    if (typeof ref !== "string" || !Object.hasOwn(packet.references, ref)) {
      throw new ReviewFindingFormatError(`质量复核引用无法在本轮资料找到。evidence[${index}].ref 必须是 references 中的键。`);
    }
    if (typeof quote !== "string" || quote.trim().length < qualityReviewLimits.quoteMinCharacters
      || quote.length > qualityReviewLimits.quoteCharacters) {
      throw new ReviewFindingFormatError(
        `质量复核 evidence[${index}].quote 长度须为 ${qualityReviewLimits.quoteMinCharacters} 至 ${qualityReviewLimits.quoteCharacters} 字符。`);
    }
    if (!packet.references[ref]?.includes(quote)) {
      const field = `evidence[${index}].quote`;
      throw new ReviewQuoteMismatchError(location ? `${location}.${field}` : field);
    }
    return { ref, quote: scrubAuditText(quote) };
  });
  return { status: row.status, summary: scrubAuditText(row.summary), evidence };
}
