import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { gitFileMode } from "../../connections/git/file-mode.mts";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { scrubAuditText } from "../../audit/redaction.mts";
import { startCodexReadOnlyTask, type ExperienceLookup } from "../codex/attempt.mts";
import { matchesGitHubOrigin } from "../../connections/github/tracker.mts";
import { runLocalProposal, type LocalNative } from "./local-proposal.mts";
import { openNativeWorkspace } from "../code-worker/workspace.mts";
import { type PrecedentSource, regressionHint } from "./precedents.mts";
import { recoverCheckedWorkspace } from "./checked-recovery.mts";
import { remoteProposal } from "./remote-proposal.mts";
import { applyLocalCandidate } from "../candidate/local-recovery.mts";
import { restoreFailedReviewDraft } from "../candidate/failed-draft.mts";
import { type CodexAccountDispatch, withCodexAccount } from "../codex/accounts/dispatch.mts";
import { qualitySources } from "../../connections/git/sources.mts";
import { checkoutApprovedRefresh, checkoutReviewedIssueBase, IssueDeliverySourcesChanged, proveRefreshedSources, type SourceHandoff } from "./source-handoff.mts";
import { isolatedDeliveryCheck, isolatedIssueCheck, isolatedRepositoryJestCheck, isolatedTestAssertionDiagnostics } from "./isolation.mts";
import { deliveryTestPath, type RepositoryJestCheck } from "../../delivery/validation.mts";
import { verifyCandidatePatch } from "../candidate/patch.mts";
import { captureIssueCandidate, deviceRunReceipt, issueRunReceipt, resumeIssueFiles, reviewReceipt, verifyPreparedCommit } from "../candidate/issue.mts";
import { validIsolationDiagnostics } from "../isolation-evidence.mts";
import { readCandidateSnapshot } from "../candidate/snapshot.mts";
import type { DispatchMonitor } from "../dispatch-monitor.mts";
import type { CodeWorkerPool } from "../code-worker/pool.mts";
import { qualitySourceInputBytes } from "../../config/runtime.mts";
import { contentDigest } from "../code-worker/protocol.mts";
import { applyCheckedCodeChanges, PatchRejection, prepareCodeProposal, readEditableFiles, verifyCodeProposal } from "../local-code-changes.mts";
import type { PatchDiagnostic } from "../patch-diagnostics.mts";
import type { PatchIssue } from "../../delivery/candidate-evidence.mts";
import { validateCreateFiles } from "../../delivery/plan.mts";
import { assertCreationTree, checkCreationWorkspace, stageCreationTree } from "./creation.mts";

import { IssueDeliveryFailed, IssueDeviceUnavailable, IssueVerificationUncertain, type DeliveryFailure, type PrepareIssue,
  type TestedDeviceAttempt } from "../../delivery/execution-contracts.mts";

export { parseDeliveryPlan, type DeliverySpec } from "../../delivery/plan.mts";
export { IssueDeliveryFailed, type CheckedIssue, type DeliveryFailure, type DeliveryTarget, type PrepareIssue,
  type PreparedDelivery } from "../../delivery/execution-contracts.mts";
export { checkoutReviewedIssueBase, IssueDeliverySourcesChanged } from "./source-handoff.mts";
export { isolatedIssueCheck, isolatedTestAssertionDiagnostics, passingAcceptanceTests } from "./isolation.mts";

const exec = promisify(execFile);
const acceptanceTestGuidance = "在获授权的测试文件里验证实际行为。测试名标注其真正验证的 AC 编号，沿用工单里的编号格式。Node 嵌套子测试必须在真正验证对应行为的最末层用例名称中按原格式标注 AC 编号，禁止只标父级。不要给无关测试加编号。";

function acceptanceInstruction(number: number, paths: readonly string[]) {
  const guidance = `${acceptanceTestGuidance} 本单叶子用例名称必须以 [AC-编号] [Issue #${number}] 开头，`
    + "将“编号”替换为实际验收项的数字，随后空一格写用例说明。";
  const tests = [...new Set(paths.filter(path => deliveryTestPath.test(path)))];
  if (!tests.length) return guidance;
  return `${guidance}\n本轮允许修改的 Node 专项测试路径：${JSON.stringify(tests)}。`
    + "交付前用正例验证真实行为变化，并用实现退回旧行为时会失败的反例捕捉回退。";
}

const retryInstruction = {
  format: "返回结构化 edits，每项只包含 path、before、after。",
  match: "上一次替换原文无法唯一定位。逐字复制短而唯一的锚点，避免相互覆盖或重复使用已被替换的原文。",
  size: "上一次改动触发文件大小边界。缩小每个文件的改动范围，保留验收要求。",
  empty: "上一次没有实际差异。为每项替换提供明确的行为改动或相关测试。",
  "check-failed": "上一次改动未通过隔离检查。核对类型、静态规则以及受影响的成功与失败路径。",
  "device-failed": "",
  "device-interrupted": "",
  "receipt-too-large": "",
  unavailable: "恢复旧工单时，优先用较短且唯一的原文锚点；逐字复制 before，按顺序考虑每次替换后的内容，并核对既有测试契约。",
  scope: "",
  redacted: "",
  apply: "",
} satisfies Record<DeliveryFailure["reason"], string>;

export function createIssueDeveloper(monitor: DispatchMonitor, options: {
  root: string; image: string; model?: string; timeoutMs: number; codexAccounts?: CodexAccountDispatch; workers?: CodeWorkerPool;
  repositoryJest?: RepositoryJestCheck;
  startTask?: typeof startCodexReadOnlyTask;
  native?: LocalNative;
  precedents?: PrecedentSource;
  experience?: ExperienceLookup;
  createFilesAllowed?: readonly string[];
  removeDeferredWorkspace?: (path: string) => Promise<void>;
}): PrepareIssue {
  const { root, image, model, timeoutMs, codexAccounts, workers, repositoryJest, createFilesAllowed = [],
    startTask = startCodexReadOnlyTask,
    removeDeferredWorkspace = path => rm(path, { recursive: true, force: true }) } = options;
  return async ({ number, flowId, planVersion, spec, branch, upstream, publisher, previousFailure, previousCandidate,
    reviewTarget, beforeIntegratedModel, repairing, workerProof, candidateCheckpoint, requireDevice, deferIfNoDevice, revalidateWorker, workerOffered, sourceHandoff,
    recoverCheckedHead, failedReviewDraft, localCandidate, startGuard }, connected, signal, assigned) => {
    const runOnDevice = !!(workers && workerProof && !reviewTarget && !localCandidate);
    const resume = candidateCheckpoint?.resume;
    if (resume || !localCandidate && previousFailure?.issueCandidateDigest !== undefined) {
      if (!resume || workers || requireDevice || recoverCheckedHead || reviewTarget || failedReviewDraft || localCandidate
        || previousCandidate || !workerProof || !revalidateWorker || candidateCheckpoint?.round !== 2 || resume.round !== 1
        || resume.digest !== previousFailure?.issueCandidateDigest || previousFailure.stage !== "tests"
        || previousFailure.reason !== "check-failed" || previousFailure.isolation?.step !== "quality"
        || previousFailure.isolation.outcome !== "exit") throw new IssueDeliverySourcesChanged();
    }
    const creation = new Set(validateCreateFiles({ createFiles: spec.createFiles, files: spec.files,
      sourcePaths: spec.sourcePaths ?? [], maxFiles: createFilesAllowed.length, isAllowed: path => createFilesAllowed.includes(path) }));
    const approvedFiles = [...spec.files, ...creation];
    if (previousFailure?.isolation && !validIsolationDiagnostics(previousFailure.isolation, approvedFiles)) {
      throw new IssueDeliverySourcesChanged();
    }
    if (creation.size && (!spec.baseRevision || repositoryJest || workers || requireDevice || reviewTarget || localCandidate || recoverCheckedHead
      || failedReviewDraft)) throw new IssueDeliverySourcesChanged();
    if ((requireDevice && !runOnDevice) || (repositoryJest && runOnDevice)) throw new IssueDeliverySourcesChanged();
    if (localCandidate && (upstream.length || reviewTarget || failedReviewDraft || recoverCheckedHead || sourceHandoff)) {
      throw new IssueDeliverySourcesChanged();
    }
    const session = runOnDevice || localCandidate ? undefined : monitor.begin({
      title: `GitHub #${number}`, task: "开发与测试", ticketId: `#${number}`, flowId, ...(planVersion ? { planVersion } : {}),
    });
    let stage: DeliveryFailure["stage"] = "checkout";
    const patchDiagnostics: PatchDiagnostic[] = [];
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      let target = await mkdtemp(join(root, `issue-${number}-`));
      let workspace = join(target, "source");
      const { base, author, email, publicRepo } = await publisher.checkout(workspace, signal).catch(async error => {
        if (!reviewTarget?.integrationRevision) throw error;
        await sleep(1500, undefined, { signal });
        target = await mkdtemp(join(root, `issue-${number}-`));
        workspace = join(target, "source");
        return publisher.checkout(workspace, signal);
      });
      const git = async (args: string[]) => (await exec("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", ...args],
        { timeout: timeoutMs, signal, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } })).stdout.trim();
      if (creation.size && spec.baseRevision) {
        await checkCreationWorkspace(workspace, spec.baseRevision, await git(["rev-parse", "HEAD"]), creation, signal);
      }
      let handoff: SourceHandoff | undefined;
      let comparisonBase: string | undefined;
      if (reviewTarget) {
        if (reviewTarget.integrationTree !== undefined && (!reviewTarget.integrationRevision
          || !gitSha1Pattern.test(reviewTarget.integrationTree))) throw new IssueDeliverySourcesChanged();
        if (!publisher.checkoutPublished || !spec.baseRevision || !gitSha1Pattern.test(spec.baseRevision)) throw new IssueDeliverySourcesChanged();
        const checkedBase = await git(["rev-parse", "HEAD"]);
        const run = reviewTarget.reviewRun;
        if (run && (run.scope.issue !== number || run.scope.branch !== branch || run.scope.from !== reviewTarget.head
          || run.scope.base !== reviewTarget.base || run.integrationRevision !== reviewTarget.integrationRevision
          || JSON.stringify(run.scope.files) !== JSON.stringify(spec.files)
          || (run.baseRevision !== undefined && (!gitSha1Pattern.test(run.baseRevision)
            || base !== reviewTarget.base || checkedBase !== run.baseRevision)))) throw new IssueDeliverySourcesChanged();
        await publisher.checkoutPublished(workspace, reviewTarget, signal);
        if (run?.baseRevision && await git(["rev-parse", "HEAD"]) !== run.scope.from) throw new IssueDeliverySourcesChanged();
        await git(["merge-base", "--is-ancestor", spec.baseRevision, "HEAD"]);
        comparisonBase = await git(["merge-base", checkedBase, "HEAD"]);
        if (reviewTarget.integrationRevision) {
          if (!gitSha1Pattern.test(reviewTarget.integrationRevision) || base !== reviewTarget.base
            || checkedBase !== reviewTarget.integrationRevision) throw new IssueDeliverySourcesChanged();
          // 只在隔离工作区整合固定目标分支；冲突时不由模型解决。
          await git(["-c", `user.name=${author}`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false",
            "merge", "--no-ff", "--no-edit", checkedBase]);
          comparisonBase = checkedBase;
          if (reviewTarget.integrationTree && await git(["rev-parse", "HEAD^{tree}"]) !== reviewTarget.integrationTree) {
            throw new IssueDeliverySourcesChanged();
          }
        }
      } else if (sourceHandoff?.refreshRevision && spec.baseRevision) {
        if (sourceHandoff.reuseApprovedRevision) await checkoutApprovedRefresh(git, sourceHandoff.refreshRevision);
        handoff = await proveRefreshedSources(git, spec.baseRevision, sourceHandoff.refreshRevision,
          [...spec.files, ...(spec.sourcePaths ?? [])], spec.basePlanPath, upstream, await sourceHandoff.current(base, signal));
      } else {
        handoff = await checkoutReviewedIssueBase(git, spec, upstream,
          sourceHandoff && (() => sourceHandoff.current(base, signal)));
      }
      const revision = await git(["rev-parse", "HEAD"]);
      const verifyCreation = async () => {
        if (creation.size && spec.baseRevision) await checkCreationWorkspace(workspace, spec.baseRevision, revision, creation, signal);
      };
      await verifyCreation();
      const authorization = candidateCheckpoint?.authorization;
      const deviceScope = workerProof && authorization ? { issue: number, proof: workerProof, spec, authorization } : undefined;
      let deviceAttempt: TestedDeviceAttempt | undefined;
      const validate = async (legacyHardcoding = false) => {
        if (repositoryJest) return isolatedRepositoryJestCheck(workspace, { image, timeoutMs, signal, revision, profile: repositoryJest });
        // 续修同一个 PR 时，上一轮已提交的验收测试仍属于本工单改动。
        const files = await git(["--literal-pathspecs", "diff", "--name-only", "--diff-filter=AM", "-z",
          comparisonBase ?? revision, "--", ...spec.files, ...creation]);
        return isolatedDeliveryCheck(workspace, image, timeoutMs, signal, revision, files.split("\0").filter(Boolean),
          legacyHardcoding, approvedFiles);
      };
      async function commitChecked(files: readonly string[], validation: Awaited<ReturnType<typeof validate>>,
        testedTree?: string, candidateDigest?: string) {
        stage = "commit";
        if (testedTree) await assertCreationTree(git, revision, testedTree);
        else await git(["add", "--", ...files]);
        await git(["-c", `user.name=${author}`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false",
          "commit", "-m", reviewTarget ? `fix(issue): address review feedback for #${number}` : `feat(issue): deliver GitHub issue #${number}`]);
        const head = await git(["rev-parse", "HEAD"]);
        if (testedTree && (await git(["rev-parse", `${head}^{tree}`]) !== testedTree
          || await git(["show", "-s", "--format=%P", head]) !== revision)) throw new IssueDeliverySourcesChanged();
        const checked = { head, ...validation };
        const runReceipt = testedTree && candidateDigest ? issueRunReceipt(checked, candidateDigest, testedTree, revision) : undefined;
        if (deviceAttempt && (!testedTree || !deviceScope)) throw new IssueDeliverySourcesChanged();
        const deviceReceipt = deviceAttempt && testedTree && deviceScope
          ? deviceRunReceipt(checked, deviceAttempt, testedTree, deviceScope) : undefined;
        const run = reviewTarget?.reviewRun;
        let reviewRunReceipt: import("../../delivery/execution-contracts.mts").ReviewRunReceipt | undefined;
        if (run?.baseRevision) {
          if (!testedTree) throw new IssueDeliverySourcesChanged();
          await verifyPreparedCommit({ workspace, base, branch, head, executionRevision: revision, checked }, { tree: testedTree }, signal);
          let integrationTree: string | undefined;
          if (run.integrationRevision) {
            integrationTree = await git(["rev-parse", `${revision}^{tree}`]);
            if (await git(["rev-list", "--parents", "-n", "1", revision]) !== `${revision} ${run.scope.from} ${run.baseRevision}`
              || await git(["merge-tree", "--write-tree", run.scope.from, run.baseRevision]) !== integrationTree) {
              throw new IssueDeliverySourcesChanged();
            }
          } else if (revision !== run.scope.from) throw new IssueDeliverySourcesChanged();
          reviewRunReceipt = reviewReceipt(checked, run, testedTree, revision, integrationTree);
        }
        session?.finish("completed");
        return { workspace, base: reviewTarget?.base ?? base, executionRevision: revision, branch, head,
          checked: { ...checked, ...(runReceipt ? { runReceipt } : {}), ...(deviceReceipt ? { deviceRunReceipt: deviceReceipt } : {}),
            ...(reviewRunReceipt ? { reviewRunReceipt } : {}) } };
      }
      if (localCandidate) {
        stage = "patch";
        const files = await applyLocalCandidate(target, workspace, revision, localCandidate, spec.files, git, signal);
        stage = "dependencies";
        if (!repositoryJest) await isolatedIssueCheck(workspace, image, timeoutMs, signal, true);
        stage = "tests";
        return await commitChecked(files, await validate(true));
      }
      if (failedReviewDraft && (!reviewTarget || !failedReviewDraft.testFiles.length
        || failedReviewDraft.testFiles.some(file => !spec.files.includes(file)))) throw new IssueDeliverySourcesChanged();
      const prior = failedReviewDraft && reviewTarget?.reviewRun?.baseRevision
        ? await readEditableFiles(workspace, spec.files) : undefined;
      const recoveredFiles = failedReviewDraft
        ? await restoreFailedReviewDraft(root, target, workspace, number, revision, failedReviewDraft, spec.files, timeoutMs, signal,
          failedReviewDraft.evidence, reviewTarget?.integrationTree)
        : [];
      const restored = prior && await readEditableFiles(workspace, recoveredFiles);
      const baseline = await readEditableFiles(workspace, failedReviewDraft?.testFiles ?? spec.files);
      const editable = resume && workerProof ? await resumeIssueFiles(root, workspace,
        { issue: number, proof: workerProof, spec, head: revision, round: 1,
          authorization: resume.authorization === undefined ? undefined : candidateCheckpoint?.authorization },
        resume, baseline, signal).catch(() => {
          signal.throwIfAborted();
          throw new IssueDeliverySourcesChanged();
        }) : baseline;
      if (recoverCheckedHead) {
        const attempt = workerProof && workers?.testedPatch({ ...workerProof, issue: number });
        if (!attempt || attempt.revision !== revision || upstream.length || !revalidateWorker || !deviceScope
          || !gitSha1Pattern.test(recoverCheckedHead)) throw new IssueDeliverySourcesChanged();
        await recoverCheckedWorkspace(root, workspace, number, recoverCheckedHead, revision, attempt.patch, spec.files, timeoutMs, signal);
        const prepared = { workspace, base, executionRevision: revision, branch, head: recoverCheckedHead,
          checked: { head: recoverCheckedHead, passingTests: [] as string[] } };
        // 恢复时已检出原受检提交，不可以重新暂存或重新提交。
        const checkout = recoverCheckedHead;
        const tree = await git(["rev-parse", `${checkout}^{tree}`]);
        await verifyPreparedCommit(prepared, { tree }, signal);
        await assertCreationTree(git, checkout, tree);
        stage = "dependencies";
        if (!repositoryJest) await isolatedIssueCheck(workspace, image, timeoutMs, signal, true);
        await assertCreationTree(git, checkout, tree);
        stage = "tests";
        const checked = { head: recoverCheckedHead, ...await validate() };
        await revalidateWorker(signal);
        await assertCreationTree(git, checkout, tree);
        const currentAttempt = workers?.testedPatch({ ...deviceScope.proof, issue: number });
        if (currentAttempt?.id !== attempt.id || currentAttempt.revision !== attempt.revision || currentAttempt.patch !== attempt.patch) {
          throw new IssueDeliverySourcesChanged();
        }
        return { ...prepared, checked: { ...checked, deviceRunReceipt: deviceRunReceipt(checked, attempt, tree, deviceScope) } };
      }
      const readOnlySources = spec.sourcePaths?.length
        ? await qualitySources(workspace, revision, spec.sourcePaths, signal, undefined,
          reviewTarget ? qualitySourceInputBytes() : undefined)
        : {};
      if (spec.sourcePaths?.some(path => !Object.hasOwn(readOnlySources, path))) throw new IssueDeliverySourcesChanged();
      const ensureCurrent = async (currentSignal: AbortSignal) => {
        if (handoff && sourceHandoff && JSON.stringify(await sourceHandoff.current(base, currentSignal)) !== JSON.stringify(handoff.producers)) {
          throw new IssueDeliverySourcesChanged();
        }
        await revalidateWorker?.(currentSignal);
      };
      if (handoff && sourceHandoff) {
        try {
          const sources = await qualitySources(workspace, revision, [...spec.files, ...(spec.sourcePaths ?? [])], signal);
          if (handoff.refreshed && handoff.blobs.some(blob => !Object.hasOwn(sources, blob.path))) throw new IssueDeliverySourcesChanged();
          await sourceHandoff.review(handoff, sources, signal);
          await ensureCurrent(signal);
        } catch {
          signal.throwIfAborted();
          throw new IssueDeliverySourcesChanged();
        }
      }
      signal.throwIfAborted();
      sourceHandoff?.ready();
      const recoveredSources = failedReviewDraft
        ? await readEditableFiles(workspace, recoveredFiles.filter(path => !editable.has(path))) : undefined;
      const untrustedContext = { editableFiles: [...editable].map(([path, file]) => ({
        path, text: scrubAuditText(file.content),
      })), readOnlySources, ...(recoveredSources ? { recoveredReadOnlySources: Object.fromEntries(
        [...recoveredSources].map(([path, file]) => [path, scrubAuditText(file.content)])) } : {}),
      ...(handoff ? { sourceHandoff: handoff } : {}) };
      // 续修可能只放开部分测试，恢复候选则已将新文件载入 editable。
      const createFiles = resume ? [] : [...creation];
      const acceptanceTestInstruction = acceptanceInstruction(number, [...editable.keys(), ...createFiles]);
      const hint = options.precedents && workerProof && !reviewTarget && !previousFailure && !previousCandidate
        && !localCandidate && !resume && !failedReviewDraft && candidateCheckpoint?.round === 1
        ? await regressionHint(options.precedents, number, workerProof, workspace, revision, [...editable.keys()], signal)
        : undefined;
      signal.throwIfAborted();
      const context = hint ? { ...untrustedContext, regressionCheck: hint } : untrustedContext;
      const fetch = !reviewTarget && workerProof && options.experience?.(workerProof.repo, spec.instructions);
      const checkoutRepo = options.precedents?.checkoutRepo;
      const excerpt = fetch && checkoutRepo ? async (cancel: AbortSignal, send: (text: string) => void) => {
        if (await matchesGitHubOrigin(workspace, checkoutRepo, cancel)) await fetch(cancel, send);
      } : undefined;
      async function prepareRemoteProposal() {
        if (!workers || !workerProof || !revalidateWorker) throw Error("缺少代码设备或已核对的工单授权。");
        stage = "codex";
        const candidatePatch = previousCandidate?.patch ?? previousFailure?.candidatePatch;
        const safeCandidatePatch = candidatePatch ? scrubAuditText(candidatePatch) : undefined;
        const input = {
          ...workerProof, issue: number, revision, upstream,
          files: [...editable].map(([path, file]) => ({ path, sha256: contentDigest(file.content), bytes: Buffer.byteLength(file.content) })),
          instructions: [spec.instructions, acceptanceTestInstruction,
            ...(candidatePatch
              ? ["上次候选补丁已作为不可信资料提供，仅作修正参考。"] : []),
            ...(previousFailure ? [retryInstruction[previousFailure.reason],
              ...(previousFailure.candidateDigest ? [`上次失败候选摘要：${previousFailure.candidateDigest}`] : [])] : [])].join("\n"),
          context: JSON.stringify({ ...untrustedContext,
            ...(previousFailure?.isolation?.diagnostics?.length
              ? { previousFailureDiagnostics: previousFailure.isolation.diagnostics } : {}) }),
        };
        const result = await remoteProposal({
          workers, input, excerpt, previousCandidatePatch: safeCandidatePatch, signal, timeoutMs, connected, ensureCurrent,
          ...(hint ? { optionalContext: JSON.stringify(context) } : {}),
          verifyReceipt: receipt =>
            !!receipt.candidatePatch && !!receipt.candidateFiles
              && verifyCandidatePatch(editable, receipt.candidateFiles, receipt.candidatePatch),
          workerOffered, deferIfNoDevice, startGuard, target, removeDeferredWorkspace,
        });
        stage = "patch";
        if (!deviceScope) throw new IssueDeliverySourcesChanged();
        const proposal = await verifyCodeProposal(target, editable, result.output);
        if (contentDigest(JSON.stringify(proposal.changes)) !== result.patch) {
          throw new IssueVerificationUncertain("needs-reconciliation");
        }
        deviceAttempt = { id: result.id, patch: result.patch, revision };
        return proposal;
      }
      // 只对个人工作台明确选中的首次本机执行开放整仓。恢复、续修和已有设备绑定仍走原路径。
      const native = options.native && !workers && !repositoryJest && !reviewTarget && !creation.size
        && !previousFailure && !previousCandidate && !resume && !failedReviewDraft && candidateCheckpoint?.round === 1
        && candidateCheckpoint.authorization && workerProof && revalidateWorker && spec.baseRevision && publicRepo
        && workerProof.repo === publicRepo.repo && publicRepo.id === options.native.repoId
        ? options.native : undefined;
      if (native) {
        await ensureCurrent(signal);
        stage = "dependencies";
        await isolatedIssueCheck(workspace, image, timeoutMs, signal, true);
      }
      const sandbox = native && await openNativeWorkspace(target, workspace, image, editable);
      const cwd = sandbox ? await mkdtemp(join(target, "session-")) : workspace;
      let modelStarting = beforeIntegratedModel;
      const prepareLocal = () => withCodexAccount(codexAccounts, signal, account => {
        assigned?.(account);
        session?.assignAccount(account);
      }, async accountOptions => {
        const generate = (diagnostic?: PatchIssue) => runLocalProposal({
          startTask, excerpt, accountOptions, number, flowId, workspace: cwd, model, timeoutMs, signal, session, connected,
          ...(sandbox && native ? { native: { start: native.start, run: sandbox.run, sources: editable } } : {}),
          instructions: spec.instructions, acceptanceTestInstruction, retryInstruction, diagnostic, untrustedContext: context,
          previousCandidate, previousFailure, reviewFix: !!reviewTarget, hasFailedReviewDraft: !!failedReviewDraft,
          createFiles, resumedCandidate: !!resume, startGuard,
          ensureCurrent: async currentSignal => {
            await ensureCurrent(currentSignal);
            if (native && !await publicRepo?.current()) throw new IssueDeliverySourcesChanged();
            await verifyCreation();
          },
          onStarting() {
            modelStarting?.();
            modelStarting = undefined;
          },
          setStage(next) { stage = next; },
        });
        if (sandbox) {
          await generate();
          signal.throwIfAborted();
          await ensureCurrent(signal);
          return (await sandbox.proposal()).checked;
        }
        return prepareCodeProposal(target, editable, generate, issue => {
          patchDiagnostics.push({ ...issue, attempt: 1 });
          repairing?.(issue);
        }, resume ? undefined : creation, resume ? baseline : undefined);
      });
      const checked = runOnDevice ? await prepareRemoteProposal() : await prepareLocal();
      signal.throwIfAborted();
      stage = "dependencies";
      if (!repositoryJest && !sandbox) await isolatedIssueCheck(workspace, image, timeoutMs, signal, true);
      stage = "patch";
      if (resume) {
        await ensureCurrent(signal);
        await verifyCreation();
      }
      const applied = await applyCheckedCodeChanges(target, workspace, baseline, checked);
      const { files } = applied;
      const changedFiles = [...new Set([...recoveredFiles, ...files])];
      const capture = workerProof && candidateCheckpoint && !runOnDevice && !reviewTarget && !localCandidate && !failedReviewDraft;
      let testedTree: string | undefined;
      if (reviewTarget?.reviewRun?.baseRevision) {
        // 已重放但本轮未再编辑的文件，也按恢复时的字节和模式核验。
        const changes = new Map(checked.changes.map(change => [change.path, change]));
        if (prior && restored) for (const [path, file] of restored) {
          const original = prior.get(path);
          if (!original) throw new IssueDeliverySourcesChanged();
          if (!changes.has(path)) changes.set(path, { path, before: contentDigest(original.content),
            after: contentDigest(file.content), mode: gitFileMode(file.mode) });
        }
        const sorted = [...changes.values()].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
        testedTree = await stageCreationTree(workspace, git, revision, sorted);
      } else if (creation.size || capture || runOnDevice) {
        testedTree = await stageCreationTree(workspace, git, revision, checked.changes);
      }
      let issueCandidateDigest: string | undefined;
      if (capture) {
        try {
          const candidate = await captureIssueCandidate(root, target, workspace,
            { issue: number, proof: workerProof, spec, head: revision, round: candidateCheckpoint.round,
              authorization: candidateCheckpoint.authorization, parentDigest: resume?.digest }, applied, signal);
          if (testedTree !== candidate.tree) throw new IssueDeliverySourcesChanged();
          candidateCheckpoint.save(candidate);
          issueCandidateDigest = candidate.digest;
        } catch {
          signal.throwIfAborted();
          throw new IssueVerificationUncertain("needs-reconciliation");
        }
      }
      stage = "tests";
      let validation: Awaited<ReturnType<typeof validate>>;
      try { validation = await validate(); }
      catch (error) {
        if (issueCandidateDigest && error instanceof IssueDeliveryFailed) {
          throw new IssueDeliveryFailed({ ...error.failure, issueCandidateDigest });
        }
        if (reviewTarget && error instanceof IssueDeliveryFailed && error.failure.isolation) {
          const candidatePatch = await readFile(applied.patchPath, "utf8");
          const candidateSnapshot = await readCandidateSnapshot(workspace, revision, spec.files, signal);
          const tree = await git(["rev-parse", "HEAD^{tree}"]);
          let isolation = error.failure.isolation;
          if (reviewTarget.integrationRevision && isolation.step === "quality" && isolation.outcome === "exit" && isolation.exitCode === 1
            && !isolation.diagnostics?.length && !isolation.diagnosticsIncomplete) {
            const diagnostics = await isolatedTestAssertionDiagnostics(workspace, image, timeoutMs, signal, revision, spec.files);
            if (diagnostics) isolation = { ...isolation, diagnostics };
          }
          const reviewCheckout = { head: reviewTarget.head, base: reviewTarget.base, tree,
            ...(reviewTarget.integrationRevision ? { integrationRevision: reviewTarget.integrationRevision, candidateHead: candidateSnapshot.head } : {}) };
          throw new IssueDeliveryFailed({ ...error.failure, isolation: { ...isolation, reviewCheckout },
            candidateDigest: contentDigest(JSON.stringify(checked.changes)),
            candidateFiles: checked.changes.map(file => ({ path: file.path, before: file.before, after: file.after,
              mode: gitFileMode(file.mode) })),
            candidatePatch, candidatePatchDigest: applied.patchSha256, candidateSnapshot });
        }
        throw error;
      }
      if (resume) await ensureCurrent(signal);
      return await commitChecked(changedFiles, validation, testedTree, issueCandidateDigest);
    } catch (error) {
      session?.finish(signal.aborted || error instanceof IssueVerificationUncertain ? "interrupted" : "failed");
      if (signal.aborted || error instanceof IssueVerificationUncertain || error instanceof IssueDeliverySourcesChanged
        || error instanceof IssueDeliveryFailed || error instanceof IssueDeviceUnavailable) throw error;
      if (error instanceof PatchRejection) {
        patchDiagnostics.push({ ...error.issue, attempt: patchDiagnostics.length ? 2 : 1 });
        throw new IssueDeliveryFailed({ stage: "patch", reason: error.reason, patchIssue: error.issue, patchDiagnostics });
      }
      throw new IssueDeliveryFailed({ stage, reason: "unavailable" });
    }
  };
}
