import type { ReviewIssueDelivery } from "./contracts.mts";
export type { ReviewIssueDelivery } from "./contracts.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { issueRevision, samePullRevision } from "../../connections/issue-tracker.mts";
import { qualitySources } from "../../connections/git/sources.mts";
import { type DeliveryEvidence, type DeliveryReviewer, type DeliveryReviewScope,
  reviewDelivery } from "../../planning/delivery-review.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { loadTrustedVerifications, type TrustedVerification, type TrustedVerificationConfigs } from "../trusted-verification.mts";
import { deliveryValidationEvidence } from "./validation-evidence.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { readReviewRun, verifyDeviceRun, verifyIssueRun } from "../../execution/candidate/issue.mts";
import type { IssueDeliveryOptions } from "./contracts.mts";
import { sha256Hex, sha256HexPattern } from "../../integrity/sha256.mts";
import { amendedSpec } from "./amendment/record.mts";
import { candidateAuthorization } from "./recovery/issue-candidate.mts";
import { workerScope } from "./recovery/worker.mts";

import { isDeepStrictEqual } from "node:util";
import { approvedRepairFiles } from "./repair/proposal.mts";
import type { ReviewRun, ReviewRunReceipt } from "../../delivery/execution-contracts.mts";

export function reviewRepairDigest({ completedHead: _completedHead, ...decision }: NonNullable<Claim["reviewRepairs"]>[number]) {
  return sha256Hex(JSON.stringify(decision));
}

export function reviewReplayDigest(fix: NonNullable<Claim["reviewFix"]>) {
  return sha256Hex(JSON.stringify([fix.replayedCandidate, fix.replayedDraft, fix.retriedTests, fix.testFailureNote]));
}

export function reviewRunCurrent(claim: Claim, repo: string, run: ReviewRun, previous = false) {
  const { scope } = run;
  const { approval, reviewFix: fix, target, repairContinuation } = claim;
  if (!scope || !approval || !fix || !claim.delivery || !target || !claim.pull || scope.repo !== repo
    || scope.issue !== claim.number || scope.issueRevision !== approval.issueRevision
    || (claim.observedIssueRevision !== undefined && claim.observedIssueRevision !== approval.issueRevision)
    || claim.observedReviewLink === false || scope.planId !== approval.planId
    || scope.planVersion !== approval.version || scope.flowId !== approval.flowId
    || scope.approvalDigest !== sha256Hex(JSON.stringify(approval)) || scope.deliveryDigest !== sha256Hex(JSON.stringify(claim.delivery))
    || scope.claimDigest !== candidateAuthorization(claim, []) || scope.pull !== claim.pull.number
    || scope.branch !== target.branch || scope.base !== claim.pull.baseName || (target.base && target.base !== scope.base)
    || !Array.isArray(scope.files) || !scope.files.length || !gitSha1Pattern.test(scope.from)
    || !sha256HexPattern.test(scope.roundDigest)) return false;
  if (!previous && (scope.from !== fix.from || scope.repair?.id !== fix.repairId || !isDeepStrictEqual(scope.testFiles, fix.testFiles)
    || scope.replayDigest !== reviewReplayDigest(fix)
    || run.integrationRevision && (repairContinuation?.repairId !== scope.repair?.id
      || repairContinuation?.head !== scope.from || repairContinuation?.integrationRevision !== run.integrationRevision))) return false;
  const pending = !previous && (fix.state === "running" || fix.state === "publishing");
  const allowed = new Set([...approvedRepairFiles(claim), ...(pending ? fix.testFiles ?? [] : [])]);
  if (scope.files.some(path => !allowed.has(path))) return false;
  if (!scope.repair) return true;
  const round = claim.reviewRepairs?.find(row => row.id === scope.repair?.id);
  return !!round && round.decision === "approved" && round.head === scope.from && round.issue === scope.repair.issue
    && round.completedHead === (previous ? target.head : fix.state === "complete" ? fix.pendingHead : undefined)
    && reviewRepairDigest(round) === scope.repair.digest;
}

function hasReviewRun(claim: Claim) {
  return Object.hasOwn(claim, "reviewRunDigest") || Object.hasOwn(claim.reviewFix ?? {}, "receiptDigest")
    || Object.hasOwn(claim.checked ?? {}, "reviewRunReceipt");
}

type ReviewRunObservation = { repo: string; digest: string; valid: boolean; reviewFix?: true; receipt?: ReviewRunReceipt };

// 旧设备和无候选的历史记录没有本机凭据。兼容路径不能吞掉显式存在但损坏的凭据。
export function issueReviewRun(claim: Claim, connectionRepo: () => string, upstream?: readonly string[]): ReviewRunObservation | undefined {
  const fix = claim.reviewFix;
  const run = claim.checked?.reviewRunReceipt?.run;
  if (hasReviewRun(claim)) {
    const repo = connectionRepo();
    const pull = claim.pull;
    const base = pull?.state === "MERGED" ? run?.baseRevision : pull?.baseRevision;
    // 下一轮启动/失败会覆盖 reviewFix，但原受检头及独立摘要仍是上一轮的复核依据。
    const previous = (fix?.state === "running" || fix?.state === "failed") && fix.from === pull?.head;
    const confirmed = previous || (fix?.state === "complete" && fix.pendingHead === pull?.head
      && fix.base === pull?.baseName && fix.receiptDigest === claim.reviewRunDigest);
    const current = !!run && confirmed && reviewRunCurrent(claim, repo, run, previous);
    const receipt = run && current && pull?.head && claim.target?.head === pull.head && base === run.baseRevision
      && claim.reviewRunDigest === claim.checked?.reviewRunReceipt?.digest
      ? readReviewRun(claim.checked, run, pull.head) : undefined;
    const digest = sha256Hex(JSON.stringify([repo, claim.number, claim.target, pull?.head, base, claim.reviewRunDigest,
      claim.checked, current, !!receipt]));
    return { repo, digest, valid: !!receipt, reviewFix: true, ...(receipt ? { receipt } : {}) };
  }
  const { checked, issueCandidates: candidates, localCandidateRecovery: recovery, reviewFix, target, pull } = claim;
  const hasReceipt = !!checked && Object.hasOwn(checked, "runReceipt");
  if (!hasReceipt && (candidates === undefined || Array.isArray(candidates) && !candidates.length)) return;
  const head = pull?.head;
  const spec = amendedSpec(claim);
  if (!hasReceipt && head && checked?.head === head && target?.head === head
    && ((reviewFix?.state === "complete" && reviewFix.pendingHead === head)
      || (recovery && recovery.revision === spec?.baseRevision && !spec?.createFiles?.length && sha256HexPattern.test(recovery.sha256)))) return;

  const repo = connectionRepo();
  const proof = workerScope(repo, claim);
  const dependencies = spec?.dependsOn;
  const revisions = upstream ?? (dependencies?.length === 0 ? [] : undefined);
  const authorization = revisions && revisions.length === dependencies?.length && revisions.every(sha => gitSha1Pattern.test(sha))
    ? candidateAuthorization(claim, revisions) : undefined;
  // 摘要同时覆盖原始候选内容和存储的 digest，同头内容变化也必须使观察版本失效。
  const digest = sha256Hex(JSON.stringify([repo, claim.number, target?.head, spec, authorization, revisions,
    claim.retryCount, candidates, hasReceipt, checked?.runReceipt]));
  const candidate = Array.isArray(candidates) ? candidates.at(-1) : undefined;
  if (hasReceipt && candidate && candidates && head && target?.head === head && proof && spec?.baseRevision && authorization) {
    const parent = candidates.length === 2 ? candidates[0] : undefined;
    try {
      if (!parent || parent.authorization !== undefined || !revisions?.length) {
        verifyIssueRun(checked, head, candidate.head, { issue: claim.number, proof, spec, authorization },
          candidates, (claim.retryCount ?? 0) + 1, parent);
        return { repo, digest, valid: true };
      }
    } catch {
      // 损坏的本机凭据不参与计数，独立可信证明仍由原路径核对。
    }
  }
  return { repo, digest, valid: false };
}

function publicCriterion(text: string) {
  const value = scrubAuditText(text).trim().replace(/\s+/gu, " ");
  // 补证文字可能被复制到公开工单，无法确认安全的内容只保留验收编号。
  if (!/^[\p{Script=Han}A-Za-z0-9 ，。！？、：（）《》“”‘’·-]+$/u.test(value)
    || /(?:密码|密钥|令牌|凭据|私钥|授权码|验证码|token|secret|password|bearer|[a-z0-9]{32,})/iu.test(value)) {
    return "摘要已隐藏，请核对原工单";
  }
  return value.length > 100 ? `${value.slice(0, 100)}…` : value;
}

function summarizeEvidence(scope: DeliveryReviewScope, tests: ReturnType<typeof deliveryValidationEvidence>,
  trustedEvidence: readonly DeliveryEvidence[]) {
  const { identifiableIds, counts, validation, unattributed } = tests;
  const criteria = scope.criteria.map(({ criterion, text }) => {
    const identifiable = identifiableIds.has(criterion);
    const outcomes = trustedEvidence.flatMap(item => item.kind === "verification" && item.criteria.includes(criterion)
      ? [item.outcome] : []);
    const outcome = identifiable && outcomes.length === 1 ? outcomes[0] : undefined;
    return {
      criterion: identifiable ? criterion : "编号待核对",
      description: publicCriterion(text),
      passedTests: counts.get(criterion) ?? 0,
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

type DeviceEvidence = Pick<IssueDeliveryOptions, "testedPatch" | "hasAnyWorkerAttempt">;
type DeviceReceipt = NonNullable<NonNullable<Claim["checked"]>["deviceRunReceipt"]>;

export function issueReviewDeviceRun(claim: Claim, repo: string, upstream: readonly string[] | undefined, devices?: DeviceEvidence) {
  if (hasReviewRun(claim)) return;
  const { checked, pull, target, reviewFix, localCandidateRecovery } = claim;
  const hasReceipt = Object.hasOwn(checked ?? {}, "deviceRunReceipt");
  if (!hasReceipt && (Object.hasOwn(checked ?? {}, "runReceipt") || claim.issueCandidates?.length || localCandidateRecovery
    || reviewFix?.state === "complete" && reviewFix.pendingHead === pull?.head)) return;
  const proof = workerScope(repo, claim);
  const attempt = proof && devices?.testedPatch?.(proof);
  if (!hasReceipt && !attempt && !claim.deviceWait?.offered && !claim.recoveryDispatchAttempt
    && !claim.attemptedCheckedRecovery && !devices?.hasAnyWorkerAttempt?.(repo, claim.number)) return;
  const spec = amendedSpec(claim);
  const revisions = upstream ?? (spec?.dependsOn.length === 0 ? [] : undefined);
  let receipt: DeviceReceipt | undefined;
  if (hasReceipt && proof && spec?.baseRevision && pull?.head && target?.head === pull.head && revisions
    && revisions.length === spec.dependsOn.length && revisions.every(sha => gitSha1Pattern.test(sha))
    && !claim.issueCandidates?.length && !localCandidateRecovery && (!reviewFix || reviewFix.from === pull.head)) {
    try {
      receipt = verifyDeviceRun(checked, pull.head, checked?.deviceRunReceipt?.executionRevision,
        { issue: claim.number, proof, spec, authorization: candidateAuthorization(claim, revisions) }, attempt, claim);
    } catch {
      // 设备证据失效时，仍可独立核对其他验收材料。
    }
  }
  const digest = sha256Hex(JSON.stringify([repo, claim.number, target?.head, pull?.head, spec, proof, revisions,
    claim.deviceWait?.offered, claim.recoveryDispatchAttempt, claim.attemptedCheckedRecovery,
    hasReceipt, !!receipt, checked, attempt, revisions && candidateAuthorization(claim, revisions)]));
  return { digest, receipt };
}

export type ReviewEvidenceSummary = Omit<ReturnType<typeof summarizeEvidence>, "testAttribution"> & {
  testAttribution: "file-and-criterion-id-only" | "issue-and-criterion-id";
  deviceRun?: Omit<DeviceReceipt, "binding">;
  reviewRun?: ReviewRunReceipt;
  reviewTests?: { criteria: readonly string[]; test: string; runDigest: string }[];
};

export type IssueDeliveryReviewerWithClock = ReviewIssueDelivery & { verificationNow?: () => number };
type TrustedReview = { repo: string } & (
  // 预加载证明使用自定义时钟时，调用方可传入同一时钟，用于标记历史回执过期。
  { bundle: TrustedVerification; now?: () => number } | { configs: TrustedVerificationConfigs; now: () => number });

export function createGitHubDeliveryReviewer(workspace: string, getScope: (claim: Claim) => DeliveryReviewScope | undefined,
  reviewer: DeliveryReviewer, trusted?: TrustedReview, devices?: DeviceEvidence): IssueDeliveryReviewerWithClock {
  const verificationNow = trusted?.now ?? Date.now;
  const bundle = trusted && ("bundle" in trusted ? trusted.bundle : loadTrustedVerifications(trusted.configs, workspace, verificationNow));
  const observe = (claim: Claim, force = false) => trusted && bundle?.observe(trusted.repo, claim, getScope(claim), force);
  const review: IssueDeliveryReviewerWithClock = async (claim, connection, remote, signal, upstream) => {
    const { approval, delivery, pull } = claim;
    const scope = getScope(claim);
    if (!scope || !approval?.quality || !delivery?.baseRevision || !pull?.head || !remote.reviewChanges) return;
    const localRun = issueReviewRun(claim, () => connection.repo, upstream);
    const observeDevice = () => issueReviewDeviceRun(claim, connection.repo, upstream, devices);
    const device = observeDevice();
    const external = observe(claim, true);
    if (external && trusted?.repo.toLowerCase() !== connection.repo.toLowerCase()) return;
    const issue = await connection.read(claim.number);
    if (issue.number !== claim.number || issueRevision(issue) !== approval.issueRevision
      || !issue.pulls.some(other => other.number === pull.number)) return;
    const reviewedRun = localRun?.receipt;
    const expectedBase = pull.state === "MERGED" ? undefined : reviewedRun?.run.baseRevision;
    const { mergeBase, files } = expectedBase === undefined ? await remote.reviewChanges(pull, signal)
      : await remote.reviewChanges(pull, signal, expectedBase);
    if (!files.length || files.some(file => !scope.files.includes(file.path))) throw Error("PR 改动超出复核的获授权文件。");
    const rules = await qualitySources(workspace, delivery.baseRevision, ["AGENTS.md", "docs/engineering-quality.md"], signal);
    const evidence: DeliveryEvidence[] = files.map(({ path, diff }) => ({ id: `change:${path}`, kind: "change", text: scrubAuditText(diff) }));
    for (const [path, text] of Object.entries(rules)) evidence.push({ id: `rule:${path}`, kind: "rule", text });
    if (external?.evidence) evidence.push(...external.evidence);
    const changedFiles = new Set(files.map(file => file.path));
    const checked = localRun?.valid === false || device && !device.receipt ? undefined : claim.checked;
    const spec = device?.receipt && amendedSpec(claim);
    const testScope = reviewedRun ? { ...scope, files: scope.files.filter(path => reviewedRun.run.scope.files.includes(path)) }
      : spec ? { ...scope, files: scope.files.filter(path => spec.files.includes(path) || spec.createFiles?.includes(path)) } : scope;
    const tests = deliveryValidationEvidence(checked, pull.head, testScope, changedFiles, claim.number);
    evidence.push(...tests.evidence);
    const evidenceSummary: ReviewEvidenceSummary = summarizeEvidence(scope, tests, external?.verification ? external.evidence ?? [] : []);
    if (device?.receipt) {
      const { binding: _binding, ...deviceRun } = device.receipt;
      evidenceSummary.deviceRun = deviceRun;
    }
    if (reviewedRun && checked) {
      evidenceSummary.reviewRun = reviewedRun;
      evidenceSummary.reviewTests = tests.evidence.flatMap(item => item.kind === "verification" && item.criteria.length
        ? [{ criteria: item.criteria, test: scrubAuditText(item.text), runDigest: reviewedRun.digest }] : []);
    }
    const receipt = await reviewDelivery({
      key: { repo: connection.repo, issue: claim.number, issueRevision: approval.issueRevision, pull: pull.number,
        head: pull.head, mergeBase, plan: { id: approval.planId, version: approval.version, quality: approval.quality },
        ...(external?.verification ? { verification: external.verification } : {}) },
      request: scrubAuditText(scope.request), criteria: scope.criteria.map(({ criterion, text, procedure, expected }) => ({
        criterion, text: scrubAuditText(text), procedure: scrubAuditText(procedure), expected: scrubAuditText(expected),
      })), evidence,
    }, reviewer, signal, approval.flowId);
    const readBack = await remote.find(claim.target?.branch ?? "", pull.head, pull.number);
    const latest = await connection.read(claim.number);
    const linked = latest.pulls.find(other => other.number === pull.number);
    if (latest.number !== claim.number || issueRevision(latest) !== approval.issueRevision
      || !linked || (reviewedRun && (!samePullRevision(pull, linked) || !samePullRevision(pull, readBack)))
      || readBack?.number !== pull.number || readBack.head !== pull.head || readBack.baseName !== pull.baseName || !getScope(claim)
      || (localRun?.reviewFix && pull.state !== "MERGED" && readBack.baseRevision !== pull.baseRevision)
      || (localRun?.reviewFix && issueReviewRun(claim, () => connection.repo, upstream)?.digest !== localRun.digest)
      || observe(claim, true)?.version !== external?.version || observeDevice()?.digest !== device?.digest) return;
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
