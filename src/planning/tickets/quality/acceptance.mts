import { sha256HexPattern } from "../../../integrity/sha256.mts";
import { TicketValidationError } from "../errors.mts";
import { scrubAuditText } from "../../../audit/redaction.mts";
import type { Flow } from "../../conversation/state.mts";
import { directAcceptanceCriteria } from "../../conversation/phase-io.mts";
import { qualityReviewLimits } from "./policy.mts";

export type Verification = { criterion: string; procedure: string; expected: string };
export type BatchAcceptance = Verification & (
  { owner: "batch"; issue: null; basis: null } | { owner: "related-issue"; issue: number; basis: string });

export const verificationSchema = {
  type: "array", items: { type: "object", additionalProperties: false, required: ["criterion", "procedure", "expected"],
    properties: { criterion: { type: "string" }, procedure: { type: "string" }, expected: { type: "string" } } },
};
export const batchAcceptanceSchema = { type: "array", items: {
  ...verificationSchema.items,
  required: [...verificationSchema.items.required, "owner", "issue", "basis"],
  properties: { ...verificationSchema.items.properties, owner: { type: "string", enum: ["batch", "related-issue"] },
    issue: { type: ["integer", "null"] }, basis: { type: ["string", "null"] } },
} };

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function acceptanceCriteria(flow: Flow) {
  if (flow.goal) return directAcceptanceCriteria(flow.goal);
  // 直读保留原编号。仅普通规划依赖需求正文的行序。
  if (flow.direct) return flow.direct.material && !flow.direct.blocked ? directAcceptanceCriteria(flow.direct.material) : [];
  const text = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "requirements")
    ?.sections.find(section => section.title === "验收条件")?.text ?? "";
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((text, i) => ({ id: `AC-${i + 1}`, text }));
}

class VerificationMappingError extends TicketValidationError {}

export function readVerification(raw: unknown, criteria: readonly string[], ticket?: string, allowed?: readonly string[]) {
  const subject = ticket ? `工单 ${ticket} ` : "";
  if (allowed && criteria.some(id => !allowed.includes(id))) {
    throw new VerificationMappingError(`工单校验未通过：${subject}验收编号必须从本轮资料原样选择：${allowed.join("、")}。`);
  }
  const invalidMapping = () => new VerificationMappingError(
    `工单校验未通过：${subject}每项验收引用需要一条验证步骤和预期结果。按 criteria 中的编号原样填写，且每个编号只出现一次：${criteria.join("、") || "空"}。`);
  if (!Array.isArray(raw) || raw.length !== criteria.length || new Set(criteria).size !== criteria.length) {
    throw invalidMapping();
  }
  const seen = new Set(criteria);
  return raw.map(item => {
    const { criterion, procedure, expected } = object(item) ?? {};
    if (typeof criterion !== "string" || !seen.delete(criterion)) throw invalidMapping();
    if (typeof procedure !== "string" || !procedure.trim() || procedure.length > 500
      || typeof expected !== "string" || !expected.trim() || expected.length > 300) {
      throw new VerificationMappingError(`工单校验未通过：${subject}${criterion} 缺少有效验证步骤或预期结果。`);
    }
    return { criterion, procedure: scrubAuditText(procedure.trim()), expected: scrubAuditText(expected.trim()) };
  });
}

export function readBatchAcceptance(raw: unknown, flow: Flow, criteria: readonly string[]): BatchAcceptance[] {
  const invalid = () => new VerificationMappingError("工单校验未通过：每项整批或关联 Issue 验收需要唯一编号、步骤和预期。关联 Issue 必须逐字引用本轮冻结的已读正文，整批验收的 issue 和 basis 填 null。");
  if (!Array.isArray(raw) || raw.length > criteria.length) throw invalid();
  const allowed = new Set(criteria);
  return raw.map(item => {
    const { criterion, owner, issue, basis } = object(item) ?? {};
    if (typeof criterion !== "string" || !allowed.delete(criterion)) throw invalid();
    const [verification] = readVerification([item], [criterion]);
    if (!verification) throw invalid();
    if (owner === "batch" && issue === null && basis === null) return { ...verification, owner, issue, basis };
    if (owner !== "related-issue" || typeof issue !== "number" || !Number.isSafeInteger(issue)
      || typeof basis !== "string" || basis.trim().length < qualityReviewLimits.quoteMinCharacters || basis.length > qualityReviewLimits.quoteCharacters
      || !flow.project?.relatedIssues?.some(source => source.number === issue && source.status === "read"
        && source.source.body?.includes(basis) && sha256HexPattern.test(source.source.revision ?? ""))) throw invalid();
    return { ...verification, owner, issue, basis };
  });
}

export async function prepareVerifiedDraft<T>(generate: (feedback?: string) => Promise<string | undefined>,
  parse: (output: string | undefined) => T | Promise<T>, extraFeedback?: (error: unknown) => string | undefined): Promise<T> {
  try {
    return await parse(await generate());
  } catch (error) {
    const feedback = error instanceof VerificationMappingError ? error.message : extraFeedback?.(error);
    if (feedback === undefined) throw error;
    // 修正一次并重新运行全部解析器，模型仍只看到同一份计划、仓库版本和允许范围。
    return parse(await generate(feedback));
  }
}
