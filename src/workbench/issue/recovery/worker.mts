import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import type { DiagnosticWithLocation, Node } from "typescript";
import { blockingTestDiagnostic, validIsolationDiagnostics } from "../../../execution/isolation-evidence.mts";
import { deviceWaitBinding } from "../../../delivery/device-wait.mts";
import { decideWorkerReceipt, workerRecoveryKind } from "../../../delivery/issue/recovery.mts";
import { workerDeliveryFailure, type WorkerAttempt, type WorkerFailureScope } from "../../../execution/code-worker/attempt.mts";
import { contentDigest, readCodeReceipt } from "../../../execution/code-worker/protocol.mts";
import type { DeliveryFailure } from "../../../delivery/execution-contracts.mts";
import type { Claim } from "../../../delivery/issue/state.mts";
import type { IssueDeliveryOptions, WorkerRecoveryCapabilities } from "../contracts.mts";
import { matchesSourceRefresh } from "./source-refresh.mts";
import { activePrePrAmendment } from "../amendment/record.mts";

export function workerScope(repo: string, c: Claim): WorkerFailureScope | undefined {
  const approved = c.approval;
  if (approved?.quality) return { repo, issue: c.number, issueRevision: approved.issueRevision,
    plan: { flowId: approved.flowId, version: approved.version, flowDigest: approved.quality.flowDigest,
      batchDigest: approved.quality.batchDigest } };
}

type WorkerReceiptLookup = Pick<WorkerRecoveryCapabilities, "confirmedWorkerInterruption" | "failedWorkerAttempt">;

function interruptionOnApprovedBase(delivery: WorkerReceiptLookup, scope: WorkerFailureScope, c: Claim) {
  const attempt = delivery.confirmedWorkerInterruption?.(scope);
  if (attempt && attempt.revision === c.delivery?.baseRevision) return attempt;
}

export function workerRecoveryAttemptId(delivery: WorkerReceiptLookup, scope: WorkerFailureScope, c: Claim) {
  return c.failure?.reason === "device-interrupted" ? interruptionOnApprovedBase(delivery, scope, c)?.id
    : delivery.failedWorkerAttempt?.(scope)?.id;
}

// 片段保留补丁上下文供语法解析，只有新增行可以消费修复授权。
function consumePromiseCalls(path: string, start: number, lines: readonly string[], added: ReadonlySet<number>,
  pending: Map<string, Set<number>>) {
  if (![...added].some(line => pending.has(`${path}:${line}`))) return;
  try {
    const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
    const source = ts.createSourceFile(path, lines.join("\n"), ts.ScriptTarget.Latest, true);
    const syntax = (source as typeof source & { parseDiagnostics?: readonly DiagnosticWithLocation[] }).parseDiagnostics;
    if (!syntax) return;
    const matched: { location: string; column: number }[] = [];
    function visit(node: Node) {
      if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression)) {
        const { expression: receiver, name, questionDotToken } = node.expression;
        if (!questionDotToken && ts.isIdentifier(receiver) && receiver.getText(source) === "Promise"
          && ts.isIdentifier(name) && name.getText(source) === "withResolvers") {
          const { line, character } = source.getLineAndCharacterOfPosition(name.getStart(source));
          const number = start + line;
          const location = `${path}:${number}`;
          const column = character + 1;
          if (added.has(number) && pending.get(location)?.has(column)) {
            let statement: Node = node;
            while (statement.parent && !ts.isStatement(statement)) statement = statement.parent;
            // 补丁边界可能截断相邻语句。调用所在语句若有语法错误，解析器补出的节点不作为证据。
            const statementStart = statement.getStart(source);
            if (!syntax?.some(error => error.start <= statement.end && error.start + error.length >= statementStart)) {
              matched.push({ location, column });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    for (const { location, column } of matched) {
      const columns = pending.get(location);
      columns?.delete(column);
      if (columns?.size === 0) pending.delete(location);
    }
  } catch {
    // 无法解析时保留待核对的诊断，由成员接手。
  }
}

// 设备池已用 git apply 验过补丁，诊断位置使用应用后的行号。
function coversDiagnostics(patch: string, lines: readonly string[]) {
  const required = new Set<string>();
  const promiseCalls = new Map<string, Set<number>>();
  for (const line of lines) {
    const match = /^(.+):([1-9]\d*):(\d+) (\S+)$/.exec(line);
    if (!match) return false;
    const code = match[4];
    const location = `${match[1]}:${match[2]}`;
    if (code === "TS2550") {
      const column = Number(match[3]);
      if (!Number.isSafeInteger(column) || column < 1) return false;
      const columns = promiseCalls.get(location) ?? new Set<number>();
      columns.add(column);
      promiseCalls.set(location, columns);
      continue;
    }
    // 仅处理能局部修复的语法、类型和专项断言问题。模块缺失、环境及未知错误保留给成员核对。
    if (code === "TEST:ERR_ASSERTION" ? !blockingTestDiagnostic(line)
      : !/^TS(?:1005|1109|1128|1136|2322|2339|2345|2352|2551|2554|2741|2769|7006|18048)$/.test(code ?? "")) return false;
    required.add(location);
  }
  let path: string | undefined;
  let next = 0;
  let start = 0;
  const hunkLines: string[] = [];
  const added = new Set<number>();
  function finishHunk() {
    if (path && promiseCalls.size) consumePromiseCalls(path, start, hunkLines, added, promiseCalls);
    hunkLines.length = 0;
    added.clear();
  }
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      finishHunk();
      path = undefined;
      next = 0;
    } else if (!next && line.startsWith("+++ b/after/")) path = line.slice("+++ b/after/".length);
    else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (!path || !hunk) return false;
      finishHunk();
      start = next = Number(hunk[1]);
    } else if (next && (line.startsWith("+") || line.startsWith(" "))) {
      if (line.startsWith("+")) {
        required.delete(`${path}:${next}`);
        if (promiseCalls.size) added.add(next);
      }
      if (promiseCalls.size) hunkLines.push(line.slice(1));
      next++;
    }
  }
  finishHunk();
  return required.size === 0 && promiseCalls.size === 0;
}

// 只采纳设备池已验证并持久化的原补丁。重读协议会复算文件清单和补丁摘要。
function attributedCheckFailure(row: WorkerAttempt, c: Claim, files: readonly string[]) {
  const stored = row.receipt;
  if (!row.files?.length || row.state !== "failed" || stored?.failureFrom !== "started" || stored.thread !== c.sessionId
    || !isDeepStrictEqual(row.files.map(file => file.path).sort(), [...files].sort())) return false;
  const receipt = readCodeReceipt({ ...stored, id: row.id, digest: row.digest, phase: "failed", tokenTurns: undefined });
  if (receipt?.phase !== "failed" || !receipt.candidatePatch || !receipt.candidateFiles
    || stored.digest !== contentDigest(JSON.stringify(receipt)) || !isDeepStrictEqual(c.failure, workerDeliveryFailure(receipt))) return false;
  const approved = new Map(row.files.map(file => [file.path, file.sha256]));
  if (receipt.candidateFiles.some(file => approved.get(file.path) !== file.before)) return false;
  const changed = receipt.candidateFiles.map(file => file.path);
  const check = receipt.isolation;
  return check?.step === "quality" && check.outcome === "exit" && (check.exitCode === 1 || check.exitCode === 2)
    && !check.diagnosticsIncomplete && !check.reviewCheckout && !!check.diagnostics?.length
    && validIsolationDiagnostics(check, changed) && coversDiagnostics(receipt.candidatePatch, check.diagnostics);
}

function automaticRecovery(repo: string, c: Claim, delivery: IssueDeliveryOptions | undefined): IssueDeliveryOptions | undefined {
  const gate = delivery?.automaticWorkerRepair;
  const approval = c.approval;
  const spec = c.delivery;
  if (!gate || !(c.pendingWorkerAttempt ? c.phase === "waiting" || c.phase === "uncertain" : c.phase === "deliveryFailed")
    || !delivery.conversation || delivery.executionMode !== "device" || delivery.sourceRefresh?.issue === c.number
    || !approval?.quality || !spec?.baseRevision || !spec.files.length || spec.dependsOn.length || spec.sourceFrom?.length
    || spec.createFiles?.length || c.state !== "OPEN" || c.assignees.length !== 1
    || c.assignees[0]?.toLowerCase() !== c.account.toLowerCase() || c.claimUncertain || c.target || c.prepared
    || c.checked || c.pull || c.pulls.length || c.reviewFix || c.sourceRefresh || c.sourceHandoff || c.prePrAmendments?.length
    || c.retryCount || c.retriedWorkerAttempt || c.recoveryDispatchAttempt || c.recoveredWorkerAttempts?.length
    || c.failure?.stage !== "device" || c.failure.reason !== "device-failed" || c.failure.workerStage !== "tests"
    || c.interruptedDevelopment || c.deviceWait?.version !== 1 || !c.deviceWait.offered || c.deviceWait.binding !== deviceWaitBinding(repo, c)
    || !delivery.reviewScopeCurrent?.(c) || !gate.authorized(c)) return;
  const scope = workerScope(repo, c);
  const attempt = scope && delivery.failedWorkerAttempt?.(scope);
  if (!attempt || attempt.id !== c.deviceWait.offered || attempt.revision !== spec.baseRevision
    || attempt.failureFrom !== "started" || attempt.failureStage !== "tests" || !c.sessionId
    || (c.pendingWorkerAttempt && c.pendingWorkerAttempt !== attempt.id)
    || !isDeepStrictEqual(c.failure, workerDeliveryFailure(attempt))) return;
  // 新派发先落池再交接认领记录。两个写入之间重启时，即便新派发已取消也不能重复消费。
  const [row, extra] = gate.attemptsForIssue(repo, c.number);
  if (!row || extra || row.id !== attempt.id || row.revision !== spec.baseRevision
    || !attributedCheckFailure(row, c, spec.files)) return;
  return { ...delivery, sourceRefresh: { issue: c.number, requestId: c.requestId, version: approval.version,
    issueRevision: approval.issueRevision, revision: spec.baseRevision, attemptId: attempt.id },
  recoverDeviceTestAttempts: new Set([attempt.id]),
  reviewScopeCurrent: claim => delivery.reviewScopeCurrent?.(claim) === true && gate.authorized(claim)
    && (claim.recoveryDispatchAttempt !== undefined || gate.attemptsForIssue(repo, c.number).length === 1) };
}

type RecoveryOptions = {
  delivery: IssueDeliveryOptions | undefined; repo: string;
  save: (claim: Claim, action: string) => void;
};

export function queueWorkerRecovery(c: Claim, { delivery, repo, save }: RecoveryOptions) {
  const automatic = automaticRecovery(repo, c, delivery);
  const decision = readWorkerRecovery(repo, c, automatic ?? delivery);
  // 不能把互相矛盾的设备失败记录覆盖为一致，再在下一次轮询中把它当成自动续派依据。
  if (decision?.action === "worker-failure-restored" && c.failure?.stage === "device" && !c.retryCount
    && delivery?.sourceRefresh?.issue !== c.number && delivery?.automaticWorkerRepair?.authorized(c)) {
    return { claim: c, ready: false, automatic: undefined };
  }
  if (decision?.action) save(decision.claim, decision.action);
  return { claim: decision?.claim ?? c, ready: decision?.ready ?? false, automatic };
}

function readWorkerRecovery(repo: string, c: Claim, delivery: WorkerRecoveryCapabilities | undefined) {
  if (!delivery?.conversation) return;
  const requested = delivery.sourceRefresh;
  const kind = workerRecoveryKind(c, requested?.attemptId);
  if (!kind || !delivery.reviewScopeCurrent?.(c)) return;
  const scope = workerScope(repo, c);
  if (!scope) return;
  const interrupted = interruptionOnApprovedBase(delivery, scope, c);
  const failureAttempt = interrupted ? undefined : delivery.failedWorkerAttempt?.(scope);
  const attempt = interrupted ?? failureAttempt;
  if (!attempt) return;
  const failure: DeliveryFailure = failureAttempt ? workerDeliveryFailure(failureAttempt)
    : { stage: "device", reason: "device-interrupted" };
  return decideWorkerReceipt(c, kind, attempt.id, failure, {
    requested, attemptAllowed: delivery.recoverDeviceTestAttempts?.has(attempt.id) === true,
    local: delivery.executionMode === "local", amendmentId: activePrePrAmendment(c)?.id,
    matchesRefresh: queued => !!requested && matchesSourceRefresh(queued, requested),
  });
}
