import type { ReviewIssueDelivery } from "./contracts.mts";
export type { ReviewIssueDelivery } from "./contracts.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { issueRevision, } from "../../connections/issue-tracker.mts";
import { qualitySources } from "../../connections/git/sources.mts";
import { type DeliveryEvidence, type DeliveryReviewer, type DeliveryReviewScope,
  reviewDelivery } from "../../planning/delivery-review.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { loadTrustedVerifications, type TrustedVerification, type TrustedVerificationConfigs } from "../trusted-verification.mts";
import { deliveryValidationEvidence } from "./validation-evidence.mts";
import type { CheckedIssue } from "../../delivery/execution-contracts.mts";

function publicCriterion(text: string) {
  const value = scrubAuditText(text).trim().replace(/\s+/gu, " ");
  // 补证文字可能被复制到公开工单，无法确认安全的内容只保留验收编号。
  if (!/^[\p{Script=Han}A-Za-z0-9 ，。！？、：（）《》“”‘’·-]+$/u.test(value)
    || /(?:密码|密钥|令牌|凭据|私钥|授权码|验证码|token|secret|password|bearer|[a-z0-9]{32,})/iu.test(value)) {
    return "摘要已隐藏，请核对原工单";
  }
  return value.length > 100 ? `${value.slice(0, 100)}…` : value;
}

function summarizeEvidence(issue: number, scope: DeliveryReviewScope, checked: CheckedIssue | undefined,
  changedFiles: ReadonlySet<string>, trustedEvidence: readonly DeliveryEvidence[]) {
  const validation = checked?.validation;
  const ids = scope.criteria.map(item => item.criterion);
  const identifiableIds = new Set(ids.filter(id => /^AC-\d+$/.test(id) && ids.indexOf(id) === ids.lastIndexOf(id)));
  const testedFiles = new Set(validation?.testFiles);
  const tests = new Map<string, Set<string>>();
  let unattributed = !validation && !!checked?.passingTests.length;
  // 验收编号可以在不同工单复用，专项计数要求回执中的用例名称同时绑定工单。
  for (const { path, name } of validation?.passed ?? []) {
    const [, criterion, taggedIssue] = /^\[(AC-\d+)\]\s+\[Issue #([1-9]\d*)\](?=\s|$)/u.exec(name) ?? [];
    if (!criterion || !identifiableIds.has(criterion) || taggedIssue !== String(issue)
      || !changedFiles.has(path) || !testedFiles.has(path)) {
      unattributed = true;
      continue;
    }
    const matched = tests.get(criterion) ?? new Set<string>();
    matched.add(JSON.stringify([path, name]));
    tests.set(criterion, matched);
  }
  const criteria = scope.criteria.map(({ criterion, text }) => {
    const identifiable = identifiableIds.has(criterion);
    const outcomes = trustedEvidence.flatMap(item => item.kind === "verification" && item.criteria.includes(criterion)
      ? [item.outcome] : []);
    const outcome = identifiable && outcomes.length === 1 ? outcomes[0] : undefined;
    return {
      criterion: identifiable ? criterion : "编号待核对",
      description: publicCriterion(text),
      passedTests: tests.get(criterion)?.size ?? 0,
      ...(outcome ? { outcome } : {}),
      ...(!identifiable || outcomes.length > 0 && !outcome ? { uncertain: true } : {}),
    };
  });
  return {
    criteria,
    testAttribution: "issue-and-criterion-id" as const,
    commands: validation?.commands.map(({ step, exitCode }) => ({ step, exitCode })) ?? [],
    unattributed,
    ...(validation?.skipped.length ? { skipped: validation.skipped.length } : {}),
  };
}

export type ReviewEvidenceSummary = Omit<ReturnType<typeof summarizeEvidence>, "testAttribution"> & {
  testAttribution: "file-and-criterion-id-only" | "issue-and-criterion-id";
};

export type IssueDeliveryReviewerWithClock = ReviewIssueDelivery & { verificationNow?: () => number };
type TrustedReview = { repo: string } & (
  // 预加载证明使用自定义时钟时，调用方可传入同一时钟，用于标记历史回执过期。
  { bundle: TrustedVerification; now?: () => number } | { configs: TrustedVerificationConfigs; now: () => number });

export function createGitHubDeliveryReviewer(workspace: string, getScope: (claim: Claim) => DeliveryReviewScope | undefined,
  reviewer: DeliveryReviewer, trusted?: TrustedReview): IssueDeliveryReviewerWithClock {
  const verificationNow = trusted?.now ?? Date.now;
  const bundle = trusted && ("bundle" in trusted ? trusted.bundle : loadTrustedVerifications(trusted.configs, workspace, verificationNow));
  const observe = (claim: Claim, force = false) => trusted && bundle?.observe(trusted.repo, claim, getScope(claim), force);
  const review: IssueDeliveryReviewerWithClock = async (claim, connection, remote, signal) => {
    const { approval, delivery, pull } = claim;
    const scope = getScope(claim);
    if (!scope || !approval?.quality || !delivery?.baseRevision || !pull?.head || !remote.reviewChanges) return;
    const external = observe(claim, true);
    if (external && trusted?.repo.toLowerCase() !== connection.repo.toLowerCase()) return;
    const issue = await connection.read(claim.number);
    if (issue.number !== claim.number || issueRevision(issue) !== approval.issueRevision
      || !issue.pulls.some(other => other.number === pull.number)) return;
    const { mergeBase, files } = await remote.reviewChanges(pull, signal);
    if (!files.length || files.some(file => !scope.files.includes(file.path))) throw Error("PR 改动超出复核的获授权文件。");
    const rules = await qualitySources(workspace, delivery.baseRevision, ["AGENTS.md", "docs/engineering-quality.md"], signal);
    const evidence: DeliveryEvidence[] = files.map(({ path, diff }) => ({ id: `change:${path}`, kind: "change", text: scrubAuditText(diff) }));
    for (const [path, text] of Object.entries(rules)) evidence.push({ id: `rule:${path}`, kind: "rule", text });
    if (external?.evidence) evidence.push(...external.evidence);
    const changedFiles = new Set(files.map(file => file.path));
    evidence.push(...deliveryValidationEvidence(claim.checked, pull.head, scope, changedFiles));
    const evidenceSummary = summarizeEvidence(claim.number, scope, claim.checked?.head === pull.head ? claim.checked : undefined,
      changedFiles, external?.verification ? external.evidence ?? [] : []);
    const receipt = await reviewDelivery({
      key: { repo: connection.repo, issue: claim.number, issueRevision: approval.issueRevision, pull: pull.number,
        head: pull.head, mergeBase, plan: { id: approval.planId, version: approval.version, quality: approval.quality },
        ...(external?.verification ? { verification: external.verification } : {}) },
      request: scrubAuditText(scope.request), criteria: scope.criteria.map(({ criterion, text, procedure, expected }) => ({
        criterion, text: scrubAuditText(text), procedure: scrubAuditText(procedure), expected: scrubAuditText(expected),
      })), evidence,
    }, reviewer, signal, approval.flowId);
    const latest = await connection.read(claim.number);
    const readBack = await remote.find(claim.target?.branch ?? "", pull.head, pull.number);
    if (latest.number !== claim.number || issueRevision(latest) !== approval.issueRevision
      || !latest.pulls.some(other => other.number === pull.number)
      || readBack?.number !== pull.number || readBack.head !== pull.head || readBack.baseName !== pull.baseName || !getScope(claim)
      || observe(claim, true)?.version !== external?.version) return;
    // 与原回执共用保存前检查和版本，摘要不参与模型输入及复核判定。
    const reviewed = { ...receipt, evidenceSummary };
    return reviewed;
  };
  if (trusted) {
    review.version = claim => observe(claim)?.version;
    review.verificationNow = verificationNow;
  }
  return review;
}
