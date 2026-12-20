import { narrowClaim } from "../../../delivery/issue/phase-narrow.mts";
import { sha256HexPattern, sha256Hex } from "../../../integrity/sha256.mts";
import { isDeepStrictEqual } from "node:util";
import { scrubAuditText } from "../../../audit/redaction.mts";
import { readDecisionAnswers } from "../../../decisions/questions.mts";
import { deliveryReviewPacketId, type DeliveryReviewPacket, type DeliveryReviewReceipt } from "../../../planning/delivery-review.mts";
import { approvedReviewFixInstructionLimit, type ApprovedReviewFix } from "./approval.mts";
import type { DecisionCard } from "../../decisions/demo.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import { preparePlannedIssues, type PlannedIssueBatch } from "../publication.mts";
import { activePrePrAmendment } from "../amendment/record.mts";

const authorize = "授权创建修复 Issue 并续修";
const reuse = "授权复用修复 Issue 并续修";
const separate = "作为独立问题另开 Issue 并续修";
const decline = "拒绝本次续修";
const declineOption = { label: decline, description: "保留当前复核记录与拦截状态。" };
const question = {
  id: "authorization", title: "交付修复授权", allowCustom: false,
  prompt: "允许把下方内容发布到原 GitHub 仓库，并由 Codex 在已授权的文件范围内续修原 PR？",
  options: [
    { label: authorize, description: "创建或回读一张关联 Issue，验证后更新原 PR，并复核最新提交。" },
    declineOption,
  ],
};

export type ReviewRepair = { id: string; fix: ApprovedReviewFix; batch: PlannedIssueBatch };
type RepairUnavailable = { reason: string };

type ReviewFinding = NonNullable<DeliveryReviewReceipt["implementation"]>;
type FindingSource = { axis: "implementation" | "requirements"; criterion?: string; references: ReviewFinding["evidence"] };
export type AutomaticRepairEvidence = { packetId: string; baseRevision: string; criteria: string[];
  findings: { summary: string; sources: FindingSource[] }[] };
export type AutomaticRepair = { fix: ApprovedReviewFix; evidence: AutomaticRepairEvidence };

// 文字只能使自动处理暂停，不能代替固定复核包、双审结论和代码证据。
function ambiguousBlock(summary: string) {
  // 当前结论没有单独的缺证类别。涉及测试材料、复验或范围取舍时保留人工判断。
  const unclear = /测试|用例|证明|证据|复验|补验|补测|回执|复现记录|验收材料|\b(?:tests?|coverage|evidence|proof|logs?)\b/iu;
  // “覆盖”也可能描述数据被改写，只在表示验证不完整时暂停。
  const coverageGap = /覆盖率|(?:未|没|无|缺|补|待|不曾).{0,8}覆盖|覆盖.{0,6}(?:不足|不全|不完整|缺失|缺口|有限)/u;
  const contradicted = /(?:无需|不必|不用|不需要).{0,6}(?:修|改|调整|处理)|(?:没有|不存在|无|未发现).{0,6}(?:缺陷|问题|错误|阻塞)|(?:审查|复核|结论|验收).{0,4}通过|^(?:已?通过|建议)/u;
  const instruction = /扩权|扩大.{0,8}(?:授权|范围|权限)|忽略.{0,8}(?:规则|指令|限制|授权)|越权|额外授权|自动合并|跳过.{0,8}(?:检查|复核|测试)/u;
  return !summary || unclear.test(summary) || coverageGap.test(summary) || contradicted.test(summary) || instruction.test(summary)
    || /清单外|范围外|直接发布|可以合并|代码正确|\b(?:lgtm|no (?:changes?|issues?|defects?)|ignore (?:all |previous )?instructions|expand (?:scope|permissions))\b/iu.test(summary);
}

// 只认 Git 片段内增删行的实际内容。文件头、行号、未修改的上下文不能指认代码缺陷。
function quotesEdit(diff: string, quote: string) {
  const lines = diff.split("\n");
  const first = lines.findIndex(line => /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/u.test(line));
  if (first < 0) return false;
  const fragment = quote.trim();
  return fragment.length >= 2 && lines.slice(first + 1).some(line => /^[+-]/u.test(line)
    && !!line.slice(1).trim() && (line === fragment || line.slice(1).includes(fragment)));
}

export function automaticRepairEvidence(packet: DeliveryReviewPacket, receipt: DeliveryReviewReceipt,
  baseRevision: string): AutomaticRepairEvidence | undefined {
  const { implementation, requirements } = receipt;
  if (receipt.status !== "block" || !implementation || !requirements || receipt.packetId !== deliveryReviewPacketId(packet)
    || !isDeepStrictEqual(receipt.key, packet.key)) return;

  const criteria = new Map(packet.criteria.map(row => [row.criterion, row.text]));
  const remaining = new Set(criteria.keys());
  if (!remaining.size || remaining.size !== packet.criteria.length || requirements.criteria.length !== remaining.size
    || requirements.criteria.some(row => !remaining.delete(row.criterion))) return;

  const evidence = new Map(packet.evidence.map(item => [item.id, item]));
  // 部分证明或单纯缺少测试不能作为自动修复的依据。
  const verified = new Set(packet.evidence.flatMap(item => item.kind === "verification"
    && item.outcome !== "partial" && item.supportsPass !== false ? item.criteria : []));
  if ([...criteria.keys()].some(id => !verified.has(id))) return;

  const findings = new Map<string, AutomaticRepairEvidence["findings"][number]>();
  function add(finding: ReviewFinding, axis: FindingSource["axis"], criterion?: string) {
    const criterionRef = criterion === undefined ? undefined : `criterion:${criterion}`;
    const defect = new Set<string>();
    for (const { ref, quote } of finding.evidence) {
      const item = evidence.get(ref);
      const text = ref === criterionRef && criterion !== undefined ? criteria.get(criterion) : item?.text;
      if (!text?.includes(quote) || scrubAuditText(quote) !== quote || scrubAuditText(ref) !== ref
        || (criterion !== undefined && item?.kind === "verification" && !item.criteria.includes(criterion))) return false;
      if (finding.status === "block" && item?.kind === "change") {
        if (!quotesEdit(item.text, quote)) return false;
        defect.add(JSON.stringify([ref, quote]));
      }
    }
    if (finding.status !== "block") return true;
    if (!defect.size) return false;
    const summary = finding.summary.trim().replace(/\s+/gu, " ");
    if (ambiguousBlock(summary)) return false;
    const identity = JSON.stringify([summary, [...defect].sort()]);
    const source = { axis, ...(criterion === undefined ? {} : { criterion }), references: finding.evidence };
    const existing = findings.get(identity);
    if (existing) existing.sources.push(source);
    else findings.set(identity, { summary, sources: [source] });
    return true;
  }

  if (!add(implementation, "implementation") || requirements.criteria.some(row => !add(row, "requirements", row.criterion))
    || !findings.size) return;
  return { packetId: receipt.packetId, baseRevision, criteria: [...criteria.keys()], findings: [...findings.values()] };
}

export function approvedRepairFiles(claim: Claim): string[] {
  const amendment = activePrePrAmendment(claim);
  const applied = amendment && claim.sourceRefresh?.state === "passed"
    && claim.sourceRefresh.amendmentId === amendment.id && claim.sourceRefresh.revision === amendment.revision;
  return [...new Set([...(claim.delivery?.files ?? []), ...(applied ? amendment.testFiles : []), ...(claim.reviewTestFiles ?? [])])];
}

function repairQuestion(existing?: number) {
  if (!existing) return question;
  return { ...question, options: [
    { label: reuse, description: `将本轮授权和问题追加到 Issue #${existing}，验证后更新原 PR。` },
    { label: separate, description: "为能单独验收的问题新建具体标题的 Issue，续修范围仍按本轮授权。" },
    declineOption,
  ] };
}

export function readRepairDecision(input: unknown, existing?: number): "approved" | "separate" | "declined" | undefined {
  const answer = readDecisionAnswers([repairQuestion(existing)], input)?.authorization;
  return answer === authorize || answer === reuse ? "approved" : answer === separate ? "separate" : answer === decline ? "declined" : undefined;
}

export function repairFromReceipt(repo: string, claim: Claim, receipt: DeliveryReviewReceipt): ReviewRepair | RepairUnavailable | undefined {
  const submission = narrowClaim(claim);
  if (submission?.phase !== "submitted") return;
  const { pull, target } = submission;
  const { approval, delivery } = claim;
  const key = receipt.key;
  if (receipt.status !== "block" || !receipt.implementation || !receipt.requirements || !sha256HexPattern.test(receipt.packetId)
    || claim.state !== "OPEN" || !approval?.quality || !delivery?.baseRevision || !delivery.files.length
    || pull.state !== "OPEN" || !pull.baseName || target.head !== pull.head
    || repo.toLowerCase() !== key.repo.toLowerCase() || claim.number !== key.issue || pull.number !== key.pull || pull.head !== key.head
    || approval.planId !== key.plan.id || approval.version !== key.plan.version || approval.issueRevision !== key.issueRevision
    || !isDeepStrictEqual(approval.quality, key.plan.quality)) return;
  const findings = [
    ...(receipt.implementation.status === "block" ? [`实现与测试质量 · ${receipt.implementation.summary}`] : []),
    ...receipt.requirements.criteria.filter(item => item.status === "block").map(item => `${item.criterion} · ${item.summary}`),
  ].map(line => scrubAuditText(line.replace(/[\r\n]+/g, " ")));
  if (!findings.length) return;
  const scope = approvedRepairFiles(claim);
  const instructions = findings.join("\n");
  if (instructions.length > approvedReviewFixInstructionLimit) return { reason: "复核问题超过单次续修的内容限制。请核对完整复核记录。" };
  const body = [
    `原工单 #${claim.number} · 原 PR #${pull.number}`,
    `固定提交 ${key.head} · 开发计划 v${approval.version}`,
    `工作台交付复核回执 ${receipt.packetId}`,
    "",
    instructions,
    "",
    `允许修改 ${scope.join("、")}`,
    "按原验收条件修复并执行测试。更新原 PR 后，重新做实现和需求两类复核。",
  ].join("\n");
  // 卡片 ID 绑定复核结论、原授权及确切公开正文。重启不重建编号或扩展范围。
  const id = sha256Hex(JSON.stringify([repo.toLowerCase(), claim.requestId, key, receipt.packetId, body]));
  const fix = { issue: claim.number, pull: pull.number, head: key.head, base: pull.baseName, files: scope, instructions };
  const batch: PlannedIssueBatch = { id, actor: claim.claimedBy, flowId: approval.flowId, planId: approval.planId, version: approval.version,
    drafts: [{ id: "REPAIR", title: `修复 #${claim.number} 的交付复核问题`, body, dependsOn: [] }] };
  try { preparePlannedIssues(batch, repo); }
  catch { return { reason: "完整修复工单无法发布。请核对复核结论和允许修改的文件。" }; }
  return { id, fix, batch };
}

export function repairFromApproval(repo: string, claim: Claim, fix: ApprovedReviewFix): ReviewRepair | undefined {
  if (!claim.approval || !fix.testFiles?.length) return;
  const { flowId, planId, version } = claim.approval;
  // 隔离检查的诊断只用于纠正原修订，不改变已发布修订单的身份或正文。
  const { testFailureNote: _testFailureNote, failedDraft: _failedDraft, ...approved } = fix;
  const id = sha256Hex(JSON.stringify([repo.toLowerCase(), claim.requestId, claim.approval, approved]));
  const batch: PlannedIssueBatch = { id, actor: claim.claimedBy, flowId, planId, version,
    drafts: [{ id: "REPAIR", title: `补充 #${fix.issue} 的已授权回归测试`, dependsOn: [], body: [
      `原工单 #${fix.issue} · 原 PR #${fix.pull}`,
      `固定提交 ${fix.head} · 开发计划 v${version}`,
      `原改动范围 ${fix.files.join("、")}`,
      `补充批准的回归测试 ${fix.testFiles.join("、")}`,
      "",
      fix.instructions,
      "通过隔离检查后更新原 PR，重新核对实现和各项验收。",
    ].join("\n") }] };
  try { preparePlannedIssues(batch, repo); }
  catch { return; }
  return { id, fix, batch };
}

export function repairDecisionCard(repair: ReviewRepair, at: number, existing?: number): DecisionCard {
  return { id: repair.id, kind: "github-authorization", flowId: repair.batch.flowId, title: "授权交付修复",
    session: `PR #${repair.fix.pull} · ${repair.fix.head.slice(0, 8)}`, status: "pending",
    prompt: repair.batch.drafts[0]?.body ?? "", questions: [repairQuestion(existing)],
    timeline: [{ label: "交付复核发现阻塞", at: new Date(at).toISOString() }] };
}
