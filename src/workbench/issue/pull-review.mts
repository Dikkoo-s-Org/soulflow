import type { ReviewIssueDelivery } from "./contracts.mts";
export type { ReviewIssueDelivery } from "./contracts.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import { issueRevision, samePullRevision } from "../../connections/issue-tracker.mts";
import { qualitySources } from "../../connections/git/sources.mts";
import { type DeliveryEvidence, type DeliveryReviewer, type DeliveryReviewReceipt, type DeliveryReviewScope,
  reviewDelivery } from "../../planning/delivery-review.mts";
import type { Claim } from "../../delivery/issue/state.mts";
import { loadTrustedVerifications, type TrustedVerification, type TrustedVerificationConfigs } from "../trusted-verification.mts";
import { deliveryValidationEvidence, missingReviewEvidence } from "./validation-evidence.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { readReviewRun, verifyDeviceRun, verifyIssueRun } from "../../execution/candidate/issue.mts";
import type { IssueDeliveryOptions } from "./contracts.mts";
import { sha256Hex, sha256HexPattern } from "../../integrity/sha256.mts";
import { amendedSpec } from "./amendment/record.mts";
import { candidateAuthorization } from "./recovery/issue-candidate.mts";
import { workerScope } from "./recovery/worker.mts";

import { isDeepStrictEqual } from "node:util";
import { approvedRepairFiles, automaticRepairEvidence, type AutomaticRepairEvidence } from "./repair/proposal.mts";
import type { ReviewRun, ReviewRunReceipt } from "../../delivery/execution-contracts.mts";
import type { Checkpoint } from "../../audit/contracts.mts";
import { isIssueBranch } from "../../connections/git/issue-branch.mts";
import { recheckPublishedWorkspace } from "../../execution/issue/checked-recovery.mts";
import type { RecheckRecord } from "../../delivery/issue/repair.mts";
import { readRecheckPermit } from "./repair/approval.mts";
import { storedRecheckField } from "./checkpoint.mts";

type RecheckOptions = { raw: string; repo: string; image: string; timeoutMs: number; store: Checkpoint<RecheckRecord>;
  execute?: typeof recheckPublishedWorkspace };

function createPublishedRecheck({ raw, repo, image, timeoutMs, store, execute = recheckPublishedWorkspace }: RecheckOptions,
  getScope: (claim: Claim) => DeliveryReviewScope | undefined) {
  const permit = readRecheckPermit(raw, repo);
  const id = sha256Hex(JSON.stringify(permit));
  let record: RecheckRecord | undefined;
  let unavailable = false;
  function refreshRecord() {
    try {
      const saved = store.load(storedRecheckField).find(item => item.id === id);
      if (saved) record = saved;
      if (record && !isDeepStrictEqual(record.permit, permit)) unavailable = true;
    } catch {
      unavailable = true;
    }
  }
  refreshRecord();

  function authorization(claim: Claim, upstream: readonly string[] = []) {
    const { approval, delivery, pull, target } = claim;
    if (claim.state !== "OPEN" || pull?.state !== "OPEN" || claim.number !== permit.issue || pull.number !== permit.pull
      || pull.head !== permit.head || pull.baseName !== permit.base || pull.baseRevision !== permit.baseRevision
      || !approval?.quality || approval.issueRevision !== permit.issueRevision || claim.observedIssueRevision !== permit.issueRevision
      || claim.observedReviewLink !== true || !delivery?.baseRevision || !target || !isIssueBranch(target.branch, claim.number)
      || claim.assignees.length !== 1 || claim.assignees[0]?.toLowerCase() !== claim.account.toLowerCase()
      || claim.phase !== "submitted" || (target.base && target.base !== permit.base)
      || !gitSha1Pattern.test(delivery.baseRevision) || delivery.dependsOn.length !== upstream.length
      || upstream.some(revision => !gitSha1Pattern.test(revision))) return;
    const scope = getScope(claim);
    if (scope) return sha256Hex(JSON.stringify([candidateAuthorization(claim, upstream), delivery, target, scope, image]));
  }

  function savedResult(binding: string) {
    if (unavailable || record?.state !== "complete" || record.authorization !== binding) return;
    const { digest, tree, validation, mergeBase } = record;
    if (typeof tree !== "string" || !gitSha1Pattern.test(tree) || !validation || !Array.isArray(validation.commands)
      || !Array.isArray(validation.testFiles) || !Array.isArray(validation.passed) || !Array.isArray(validation.skipped)
      || !validation.commands.some(command => command?.step === "check" && command.exitCode === 0)
      || !validation.commands.some(command => command?.step === "install" && command.exitCode === 0)
      || digest !== sha256Hex(JSON.stringify([id, binding, mergeBase, tree, validation]))) return;
    return record;
  }

  function status(claim: Claim, upstream?: readonly string[]) {
    const binding = authorization(claim, upstream);
    if (!binding) return "not-authorized";
    if (unavailable || record && record.authorization !== binding) return "unavailable";
    if (record?.state === "complete") return savedResult(binding) ? "complete" : "unavailable";
    return record?.state === "started" ? "interrupted" : record?.state === "failed" ? "failed" : "eligible";
  }

  return {
    status,
    version(claim: Claim, upstream?: readonly string[]) {
      const binding = authorization(claim, upstream);
      if (!binding) return;
      const digest = savedResult(binding)?.digest;
      return { id, binding, state: status(claim, upstream), digest };
    },
    async run(claim: Claim, input: Omit<Parameters<typeof recheckPublishedWorkspace>[0], "head" | "image" | "timeoutMs">,
      upstream: readonly string[] | undefined, observationCurrent: () => boolean) {
      const binding = authorization(claim, upstream);
      if (!binding || unavailable || claim.reviewFix?.state === "running" || claim.reviewFix?.state === "publishing") return;
      const reusable = () => {
        const saved = savedResult(binding);
        return saved?.mergeBase === input.mergeBase ? saved : undefined;
      };
      if (record) return reusable();
      await input.verifyCurrent();
      input.signal.throwIfAborted();
      if (!observationCurrent()) return;
      // 回读与预留间没有异步操作。重启后保留已写入的预留，等待维护者核对。
      refreshRecord();
      if (unavailable || record) return reusable();
      const attempt = { id, permit, authorization: binding, mergeBase: input.mergeBase };
      const reserved = { ...attempt, state: "started" as const };
      if (!store.save(id, reserved)) throw Error("无法保存补验尝试。");
      record = reserved;
      try {
        const { tree, validation } = await execute({ ...input, head: permit.head, image, timeoutMs });
        await input.verifyCurrent();
        input.signal.throwIfAborted();
        const complete = { ...attempt, state: "complete" as const, tree, validation,
          digest: sha256Hex(JSON.stringify([id, binding, input.mergeBase, tree, validation])) };
        if (!store.save(id, complete)) throw Error("无法保存补验结果。");
        record = complete;
        return savedResult(binding);
      } catch {
        const failed = { ...attempt, state: "failed" as const };
        if (!input.signal.aborted && store.save(id, failed)) record = failed;
      }
    },
  };
}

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

type ValidationSource = {
  source: "device" | "local" | "review-fix" | "recheck";
  tests: ReturnType<typeof deliveryValidationEvidence>;
};

function summarizeEvidence(scope: DeliveryReviewScope, runs: readonly ValidationSource[], trustedEvidence: readonly DeliveryEvidence[]) {
  const validation = [...runs].reverse().find(run => run.tests.validation)?.tests.validation;
  const criteria = scope.criteria.map(({ criterion, text }) => {
    const identifiable = !!runs[0]?.tests.identifiableIds.has(criterion);
    const passed = new Set<string>();
    const testSources: ValidationSource["source"][] = [];
    if (!runs.some(run => run.tests.requiredSkipped.has(criterion))) {
      for (const { source, tests } of runs) {
        if (!tests.counts.get(criterion)) continue;
        if (tests.validation?.focusedRun) testSources.push(source);
        for (const item of tests.evidence) {
          if (item.kind === "verification" && item.outcome === undefined && item.criteria.includes(criterion)) passed.add(item.text);
        }
      }
    }
    const outcomes = trustedEvidence.flatMap(item => item.kind === "verification" && item.criteria.includes(criterion)
      && (item.outcome !== "pass" || item.supportsPass !== false) ? [item.outcome] : []);
    const outcome = identifiable && outcomes.length === 1 ? outcomes[0] : undefined;
    return {
      criterion: identifiable ? criterion : "编号待核对",
      description: publicCriterion(text),
      passedTests: passed.size,
      ...(testSources.length ? { testSources } : {}),
      ...(outcome ? { outcome } : {}),
      ...(!identifiable || outcomes.length > 0 && !outcome ? { uncertain: true } : {}),
    };
  });
  return {
    criteria,
    testAttribution: "issue-and-criterion-id" as const,
    commands: validation?.commands.map(({ step, exitCode }) => ({ step, exitCode })) ?? [],
    unattributed: runs.some(run => run.tests.unattributed),
    ...(runs.some(run => run.tests.unrelatedSkipped) ? { unrelatedSkipped: Math.max(...runs.map(run => run.tests.unrelatedSkipped)) } : {}),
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

export type ReviewEvidenceSummary = Omit<ReturnType<typeof summarizeEvidence>, "testAttribution" | "unrelatedSkipped"> & {
  unrelatedSkipped?: number;
  testAttribution: "file-and-criterion-id-only" | "issue-and-criterion-id";
  deviceRun?: Omit<DeviceReceipt, "binding">;
  reviewRun?: ReviewRunReceipt;
  reviewTests?: { criteria: readonly string[]; test: string; runDigest: string }[];
};

const automaticEvidence = new WeakMap<DeliveryReviewReceipt, AutomaticRepairEvidence>();

export function currentAutomaticEvidence(receipt: DeliveryReviewReceipt) {
  return automaticEvidence.get(receipt);
}

export type IssueDeliveryReviewerWithClock = ReviewIssueDelivery & { verificationNow?: () => number;
  automaticVerificationVersion?: (claim: Claim) => string | undefined;
  recheckVersion?: ReturnType<typeof createPublishedRecheck>["version"] };
type TrustedReview = { repo: string } & (
  // 预加载证明使用自定义时钟时，调用方可传入同一时钟，用于标记历史回执过期。
  { bundle: TrustedVerification; now?: () => number } | { configs: TrustedVerificationConfigs; now: () => number });

export function createGitHubDeliveryReviewer(workspace: string, getScope: (claim: Claim) => DeliveryReviewScope | undefined,
  reviewer: DeliveryReviewer, trusted?: TrustedReview, devices?: DeviceEvidence, recheckOptions?: RecheckOptions): IssueDeliveryReviewerWithClock {
  const recheck = recheckOptions && createPublishedRecheck(recheckOptions, getScope);
  const verificationNow = trusted?.now ?? Date.now;
  const bundle = trusted && ("bundle" in trusted ? trusted.bundle : loadTrustedVerifications(trusted.configs, workspace, verificationNow));
  const observe = (claim: Claim, force = false) => trusted && bundle?.observe(trusted.repo, claim, getScope(claim), force);
  const review: IssueDeliveryReviewerWithClock = async (claim, connection, remote, signal, upstream,
    stillCurrent = () => false, observationCurrent = () => true) => {
    const { approval, delivery, pull } = claim;
    const scope = structuredClone(getScope(claim));
    if (!scope || !approval?.quality || !delivery?.baseRevision || !pull?.head || !remote.reviewChanges || !observationCurrent()) return;
    const localRun = issueReviewRun(claim, () => connection.repo, upstream);
    const observeDevice = () => issueReviewDeviceRun(claim, connection.repo, upstream, devices);
    const device = observeDevice();
    const external = observe(claim, true);
    if (external && trusted?.repo.toLowerCase() !== connection.repo.toLowerCase()) return;
    const issue = await connection.read(claim.number);
    if (issue.number !== claim.number || issueRevision(issue) !== approval.issueRevision
      || !issue.pulls.some(other => other.number === pull.number)) return;
    const reviewedRun = localRun?.receipt;
    const expectedBase = pull.state !== "MERGED" && pull.baseRevision && gitSha1Pattern.test(pull.baseRevision) ? pull.baseRevision : undefined;
    const { mergeBase, files } = expectedBase === undefined ? await remote.reviewChanges(pull, signal)
      : await remote.reviewChanges(pull, signal, expectedBase);
    if (!files.length || files.some(file => !scope.files.includes(file.path))) throw Error("PR 改动超出复核的获授权文件。");
    const branch = claim.target?.branch;
    const head = pull.head;
    const sameHead = claim.checked?.head === head;
    const rejectedRun = localRun?.valid === false || !!device && !device.receipt;
    const checkedRun = !!device?.receipt || localRun?.valid === true
      || (sameHead && !rejectedRun && !!claim.checked);
    // 同头损坏的凭据不能靠重跑掩盖，旧头上的结果则不决定本轮是否补验。
    const invalidRun = sameHead && rejectedRun;
    const trustedRun = checkedRun || !!external?.verification;
    const changedFiles = new Set(files.map(file => file.path));
    const checked = rejectedRun ? undefined : claim.checked;
    const spec = device?.receipt && amendedSpec(claim);
    const testScope = reviewedRun ? { ...scope, files: scope.files.filter(path => reviewedRun.run.scope.files.includes(path)) }
      : spec ? { ...scope, files: scope.files.filter(path => spec.files.includes(path) || spec.createFiles?.includes(path)) } : scope;
    const tests = deliveryValidationEvidence(checked, head, testScope, changedFiles, claim.number);
    const trustedEvidence = external?.verification ? external.evidence ?? [] : [];
    const covers = (items: readonly DeliveryEvidence[], criterion: string) => items.some(item =>
      item.kind === "verification" && item.criteria.includes(criterion) && (item.outcome !== "pass" || item.supportsPass !== false));
    const available = recheck?.status(claim, upstream);
    const uncovered = scope.criteria.some(({ criterion }) => tests.identifiableIds.has(criterion)
      && !covers(tests.evidence, criterion) && !covers(trustedEvidence, criterion));
    const authorized = recheck && available !== "not-authorized";
    const moved = (claim.target?.head !== undefined && claim.target.head !== head)
      || (claim.checked !== undefined && claim.checked.head !== head);
    // 补验完成后即使同头 checked 迟到也要复用同一摘要。部分外证仅在换头且缺少运行时允许补验。
    const needsRecheck = authorized && !invalidRun && (available === "complete" ||
      (available === "eligible" && !checkedRun && (!external?.verification || (moved && uncovered))));
    const evidenceCurrent = () => observationCurrent() && isDeepStrictEqual(getScope(claim), scope)
      && observe(claim, true)?.version === external?.version && observeDevice()?.digest === device?.digest
      && issueReviewRun(claim, () => connection.repo, upstream)?.digest === localRun?.digest;
    const verifyCurrent = async () => {
      signal.throwIfAborted();
      if (!stillCurrent() || !isDeepStrictEqual(getScope(claim), scope) || !branch
        || connection.repo.toLowerCase() !== recheckOptions?.repo.toLowerCase()) throw Error("补验授权已变化。");
      const [latest, observed, account] = await Promise.all([
        connection.read(claim.number), remote.find(branch, head, pull.number), connection.account(),
      ]);
      signal.throwIfAborted();
      if (!stillCurrent() || !isDeepStrictEqual(getScope(claim), scope) || latest.number !== claim.number
        || latest.state !== "OPEN" || issueRevision(latest) !== approval.issueRevision || latest.assignees.length !== 1
        || latest.assignees[0]?.toLowerCase() !== claim.account.toLowerCase() || account.toLowerCase() !== claim.account.toLowerCase()
        || !samePullRevision(pull, observed) || !latest.pulls.some(link => samePullRevision(pull, link))) {
        throw Error("补验期间工单、认领或 PR 版本已变化。");
      }
    };
    const checkout = remote.checkoutPublished;
    const rechecked = needsRecheck && recheck && branch && checkout ? await recheck.run(claim, {
      mergeBase, dependencyRevision: delivery.baseRevision, files: files.map(file => file.path), signal, verifyCurrent,
      checkout: (workspace, deadline) => checkout(workspace, { branch, head }, deadline),
    }, upstream, evidenceCurrent) : undefined;
    if (rechecked) await verifyCurrent();
    if (!evidenceCurrent()) return;
    const rules = await qualitySources(workspace, delivery.baseRevision, ["AGENTS.md", "docs/engineering-quality.md"], signal);
    const evidence: DeliveryEvidence[] = files.map(({ path, diff }) => ({ id: `change:${path}`, kind: "change", text: scrubAuditText(diff) }));
    for (const [path, text] of Object.entries(rules)) evidence.push({ id: `rule:${path}`, kind: "rule", text });
    evidence.push(...trustedEvidence, ...tests.evidence);
    // 当版执行凭据已损坏时，保留其他真实材料供复核，但不能据此掩盖凭据冲突。
    if (invalidRun && trustedEvidence.length) evidence.push({ kind: "verification", id: "verification:invalid-run", outcome: "partial",
      criteria: scope.criteria.map(row => row.criterion), text: "当前提交的执行凭据核验失败，请先核对凭据来源。" });
    const runs: ValidationSource[] = [{ source: device?.receipt ? "device" : reviewedRun ? "review-fix" : "local", tests }];
    if (rechecked) {
      const result = deliveryValidationEvidence({ head, passingTests: [], validation: rechecked.validation },
        head, scope, changedFiles, claim.number);
      runs.push({ source: "recheck", tests: result });
      evidence.push(...result.evidence.map(item => ({ ...item, id: `verification:recheck:${item.id}`,
        text: `隔离补验摘要 ${rechecked.digest}\n${item.text}` })));
    }
    const evidenceSummary: ReviewEvidenceSummary = summarizeEvidence(scope, runs, trustedEvidence);
    const state = recheck?.status(claim, upstream);
    const recheckState = invalidRun ? "unavailable" : rechecked ? "complete" : state === "interrupted" || state === "failed" ? state
      : trustedRun && !needsRecheck && !uncovered ? "reused"
        : state === "eligible" || state === "complete" ? "unavailable" : state ?? "not-authorized";
    const missing = runs.some(run => run.tests.validation?.focusedRun || run.tests.validation?.focusedCounts)
      ? missingReviewEvidence(scope, evidenceSummary.criteria, runs.map(run => run.tests), claim.number)
      : missingReviewEvidence(scope, evidenceSummary.criteria, runs.at(-1)?.tests ?? tests, !!device?.receipt);
    if (invalidRun) {
      for (const { criterion } of scope.criteria) {
        const reason = "当前提交的执行凭据核验失败，请核对原始回执与版本";
        const entry = missing.find(row => row.criterion === criterion);
        if (entry) entry.items.unshift(reason);
        else missing.push({ criterion, items: [reason] });
      }
    }
    if (device?.receipt) {
      const { binding: _binding, ...deviceRun } = device.receipt;
      evidenceSummary.deviceRun = deviceRun;
    }
    if (reviewedRun && checked) {
      evidenceSummary.reviewRun = reviewedRun;
      evidenceSummary.reviewTests = tests.evidence.flatMap(item => item.kind === "verification" && item.outcome === undefined && item.criteria.length
        ? [{ criteria: item.criteria, test: scrubAuditText(item.text), runDigest: reviewedRun.digest }] : []);
    }
    const packet: Parameters<typeof reviewDelivery>[0] = {
      key: { repo: connection.repo, issue: claim.number, issueRevision: approval.issueRevision, pull: pull.number,
        head: pull.head, mergeBase, plan: { id: approval.planId, version: approval.version, quality: approval.quality },
        ...(external?.verification ? { verification: external.verification } : {}) },
      request: scrubAuditText(scope.request), criteria: scope.criteria.map(({ criterion, text, procedure, expected }) => ({
        criterion, text: scrubAuditText(text), procedure: scrubAuditText(procedure), expected: scrubAuditText(expected),
      })), evidence,
    };
    const readCurrent = async () => {
      const [readBack, latest] = await Promise.all([
        remote.find(branch ?? "", head, pull.number), connection.read(claim.number),
      ]);
      signal.throwIfAborted();
      const linked = latest.pulls.find(other => other.number === pull.number);
      // 关联列表只证明 PR 编号归属，原始设备回执的提交以 PR 直接回读为准。
      return latest.number === claim.number && issueRevision(latest) === approval.issueRevision && latest.state === issue.state
        && isDeepStrictEqual(latest.assignees, issue.assignees) && !!linked
        && readBack?.number === pull.number && readBack.head === head && readBack.baseName === pull.baseName
        && (!reviewedRun || samePullRevision(pull, linked) && samePullRevision(pull, readBack))
        && (expectedBase === undefined || readBack.baseRevision === expectedBase && (rejectedRun || linked.baseRevision === expectedBase)
          && readBack.state === pull.state && linked.state === pull.state)
        && evidenceCurrent();
    };
    const ready = scope.criteria.length > 0 && scope.criteria.every(({ criterion }) =>
      tests.identifiableIds.has(criterion) && covers(evidence, criterion));
    // 双审共享首次回读。补发或纠正引文前重新回读，一旦发现失效就废弃整轮。
    if (external?.replay && !await readCurrent()) return;
    let invalidated = false;
    const sent = new Set<Parameters<DeliveryReviewer>[0]>();
    const guarded: DeliveryReviewer = async (axis, ...args) => {
      if (invalidated) return;
      if (sent.has(axis) && !await readCurrent().catch(() => false)) invalidated = true;
      if (!evidenceCurrent()) invalidated = true;
      if (invalidated) return;
      sent.add(axis);
      return reviewer(axis, ...args);
    };
    if (!evidenceCurrent()) return;
    // 材料不足也可能发现真实缺陷，保留独立复核的阻塞意见。
    const receipt = await reviewDelivery(packet, external?.replay ? guarded : reviewer, signal, approval.flowId);
    if (invalidated || !await readCurrent()) return;
    if (authorized) await verifyCurrent();
    if (!evidenceCurrent() || (receipt.status === "pass" && ((needsRecheck && !rechecked)
      || (expectedBase && !issue.pulls.some(row => row.number === pull.number && row.baseRevision === expectedBase))))) return;
    const result = { ...receipt, evidenceSummary, missing, recheck: recheckState,
      ...(!ready && state !== "eligible" ? { waitingForEvidence: true } : {}),
      ...(rechecked ? { recheckDigest: rechecked.digest } : {}), ...(expectedBase === undefined ? {} : { reviewedBaseRevision: expectedBase }) };
    // 只有当前固定复核包能够证明引文出处。持久化摘要供追溯，重新启动时重新取得材料。
    if (expectedBase && ready && !rejectedRun && (!needsRecheck || rechecked)
      && issue.pulls.some(link => samePullRevision(pull, link))) {
      const proof = automaticRepairEvidence(packet, receipt, expectedBase);
      if (proof) automaticEvidence.set(result, structuredClone(proof));
    }
    return result;
  };
  review.scopeVersion = claim => {
    const scope = getScope(claim);
    return scope && sha256Hex(JSON.stringify(scope));
  };
  if (recheck) review.recheckVersion = recheck.version;
  if (trusted) {
    review.version = claim => observe(claim)?.version;
    review.automaticVerificationVersion = claim => observe(claim, true)?.version;
    review.verificationNow = verificationNow;
  }
  return review;
}
