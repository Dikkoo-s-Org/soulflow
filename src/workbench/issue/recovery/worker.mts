import { execFileSync } from "node:child_process";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { isDeepStrictEqual } from "node:util";
import type { DiagnosticWithLocation, Node, SourceFile } from "typescript";
import { codeEditFileBytes, localGitTimeoutMs } from "../../../config/runtime.mts";
import { gitSha1Pattern } from "../../../connections/git/object-id.mts";
import { blockingTestDiagnostic, validIsolationDiagnostics } from "../../../execution/isolation-evidence.mts";
import { deviceWaitBinding } from "../../../delivery/device-wait.mts";
import { decideWorkerReceipt, workerRecoveryKind } from "../../../delivery/issue/recovery.mts";
import { workerDeliveryFailure, type WorkerAttempt, type WorkerFailureScope } from "../../../execution/code-worker/attempt.mts";
import { contentDigest, readCodeReceipt, type CandidateFile } from "../../../execution/code-worker/protocol.mts";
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

type Hunk = { from: number; removed: number; to: number; count: number; original: string[]; lines: string[] };

// 片段外可能有多行注释、模板或 new。只有还原出与受检摘要完全一致的全文，才能判断调用语法。
function candidateSource(revision: string, file: CandidateFile, hunks: readonly Hunk[]) {
  // Git 的末行换行标记不属于文件内容，由回执摘要确定末行是否带换行。
  function verified(lines: string[], digest: string) {
    const text = lines.join("\n");
    if (contentDigest(text) === digest) return text;
    if (contentDigest(text + "\n") === digest) return text + "\n";
  }
  // git apply 可以按上下文纠正偏移。逐段核对增删后的实际起点，避免按偏移的片段头认领旧行。
  let delta = 0;
  for (const { from, removed, to, count, lines, original } of hunks) {
    if (from < 0 || to !== from + delta || count !== lines.length || removed !== original.length) return;
    delta += lines.length - removed;
  }
  const only = hunks.length === 1 && hunks[0];
  if (only && only.from === 0 && verified(only.original, file.before) !== undefined) {
    const complete = verified(only.lines, file.after);
    if (complete !== undefined) return complete;
  }
  if (!gitSha1Pattern.test(revision)) return;
  // 运行目录没有原提交时保留人工核对。绝不读取当前工作树或为恢复主动下载对象。
  const before = execFileSync("git", ["cat-file", "blob", `${revision}:${file.path}`], {
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    timeout: localGitTimeoutMs(), maxBuffer: codeEditFileBytes(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  });
  if (contentDigest(before) !== file.before) return;
  const original = before.split("\n");
  if (original.at(-1) === "") original.pop();
  let cursor = 0;
  const parts: string[][] = [];
  for (const { from, removed, lines, original: context } of hunks) {
    // 重复代码可让两侧同时偏移后仍得到相同结果，原位置的上下文与删除行也必须吻合。
    if (from < cursor || from + removed > original.length || context.some((line, i) => line !== original[from + i])) return;
    parts.push(original.slice(cursor, from), lines);
    cursor = from + removed;
  }
  parts.push(original.slice(cursor));
  return verified(parts.flat(), file.after);
}

const useConstCode = "BIOME:warning:lint/style/useConst";
const nonNullCode = "BIOME:warning:lint/style/noNonNullAssertion";
type SourceDiagnosticCode = "TS2550" | "TS18048" | typeof useConstCode | typeof nonNullCode;

function diagnosticNode(ts: typeof import("typescript"), source: SourceFile, node: Node, code: SourceDiagnosticCode) {
  if (code === "TS18048") return ts.isIdentifier(node) ? node : undefined;
  if (code === nonNullCode) return ts.isNonNullExpression(node) ? node : undefined;
  if (code === useConstCode) {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Let)) {
      const keyword = node.getFirstToken(source);
      if (keyword?.kind === ts.SyntaxKind.LetKeyword) return keyword;
    }
    return;
  }
  if (ts.isCallExpression(node) && !node.questionDotToken && ts.isPropertyAccessExpression(node.expression)) {
    const { expression: receiver, name, questionDotToken } = node.expression;
    if (!questionDotToken && ts.isIdentifier(receiver) && receiver.getText(source) === "Promise"
      && ts.isIdentifier(name) && name.getText(source) === "withResolvers") return name;
  }
}

function consumeSourceDiagnostics(revision: string, file: CandidateFile, hunks: readonly Hunk[], added: ReadonlySet<number>,
  codes: ReadonlySet<SourceDiagnosticCode>, pending: Map<string, Set<number>>) {
  const rules = [...codes];
  if (![...added].some(line => rules.some(code => pending.has(`${file.path}:${line} ${code}`)))) return true;
  const paired = codes.has(nonNullCode);
  if (paired && !/^tests\/.+\.test\.mts$/.test(file.path)) return false;
  // TypeScript 会将未知扩展名当作脚本，不能据此认领 HTML 或 CSS 里的文本。
  if (codes.has(useConstCode) && !/\.m?[jt]s$/.test(file.path)) return false;
  try {
    const text = candidateSource(revision, file, hunks);
    if (!text) return false;
    const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
    if (paired || codes.has(useConstCode)) {
      // 语法树可能容忍重复声明或无语句块的条件声明。按仓库运行方式擦除类型后只解析，不执行候选。
      const input = file.path.endsWith(".ts") || file.path.endsWith(".mts") ? stripTypeScriptTypes(text) : text;
      execFileSync(process.execPath, ["--input-type=module", "--check"], {
        input, env: {}, timeout: localGitTimeoutMs(), stdio: ["pipe", "ignore", "ignore"],
      });
    }
    const source = ts.createSourceFile(file.path, text, ts.ScriptTarget.Latest, true);
    const syntax = (source as typeof source & { parseDiagnostics?: readonly DiagnosticWithLocation[] }).parseDiagnostics;
    // Git 只按 LF 计行。若编译器还按单独的 CR、行分隔符或段落分隔符断行，不能用诊断行号认定新增行。
    if (syntax?.length !== 0 || source.getLineStarts().some(start => start > 0 && text[start - 1] !== "\n")) return false;
    function visit(node: Node) {
      for (const code of rules) {
        const diagnostic = diagnosticNode(ts, source, node, code);
        if (!diagnostic) continue;
        const start = diagnostic.getStart(source);
        const { line, character } = source.getLineAndCharacterOfPosition(start);
        // 同一位置可能同时是标识符和非空表达式的起点，必须分别核销对应规则。
        const location = `${file.path}:${line + 1} ${code}`;
        const columns = pending.get(location);
        if (added.has(line + 1) && columns) {
          // Biome 按 Unicode 码点计列，TypeScript 按 UTF-16 代码单元计列。
          const column = code === useConstCode || code === nonNullCode
            ? [...source.text.slice(start - character, start)].length + 1 : character + 1;
          if (columns.delete(column) && !columns.size) pending.delete(location);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    return true;
  } catch {
    return false;
  }
}

// 设备池已用 git apply 验过补丁，诊断位置使用应用后的行号。
function coversDiagnostics(patch: string, lines: readonly string[], revision: string, files: readonly CandidateFile[]) {
  const required = new Set<string>();
  const sourceLocations = new Map<string, Set<number>>();
  const sourceCodes = new Set<SourceDiagnosticCode>();
  // 只有非空断言警告与 TS18048 同时出现时才启用组合规则，单独的 TS18048 沿用原判断。
  const paired = lines.some(line => line.endsWith(` ${nonNullCode}`));
  if (paired && !lines.some(line => line.endsWith(" TS18048"))) return false;
  for (const line of lines) {
    const match = /^(.+):([1-9]\d*):(\d+) (\S+)$/.exec(line);
    if (!match) return false;
    const code = match[4];
    const location = `${match[1]}:${match[2]}`;
    if (paired && code !== "TS18048" && code !== nonNullCode) return false;
    if (code === "TS2550" || code === useConstCode || code === nonNullCode || (paired && code === "TS18048")) {
      if (!paired && sourceCodes.size && !sourceCodes.has(code)) return false;
      sourceCodes.add(code);
      const column = Number(match[3]);
      if (!Number.isSafeInteger(column) || column < 1) return false;
      const key = `${location} ${code}`;
      const columns = sourceLocations.get(key) ?? new Set<number>();
      columns.add(column);
      sourceLocations.set(key, columns);
      continue;
    }
    // 仅处理能局部修复的语法、类型和专项断言问题。模块缺失、环境及未知错误保留给成员核对。
    if (code === "TEST:ERR_ASSERTION" ? !blockingTestDiagnostic(line)
      : !/^TS(?:1005|1109|1128|1136|2322|2339|2345|2352|2551|2554|2741|2769|7006|18048)$/.test(code ?? "")) return false;
    required.add(location);
  }
  // 需要全文核验的诊断不能借用普通诊断的按行判断。
  if (sourceCodes.size && required.size) return false;
  if (paired && sourceCodes.size !== 2) return false;
  let path: string | undefined;
  let next = 0;
  const hunks: Hunk[] = [];
  const added = new Set<number>();
  function finishFile() {
    if (path && sourceLocations.size) {
      const file = files.find(item => item.path === path);
      if (file && !consumeSourceDiagnostics(revision, file, hunks, added, sourceCodes, sourceLocations)) return false;
    }
    hunks.length = 0;
    added.clear();
    return true;
  }
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (!finishFile()) return false;
      path = undefined;
      next = 0;
    } else if (!next && line.startsWith("+++ b/after/")) path = line.slice("+++ b/after/".length);
    else if (line.startsWith("@@ ")) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!path || !hunk) return false;
      next = Number(hunk[3]);
      const removed = Number(hunk[2] ?? 1);
      const count = Number(hunk[4] ?? 1);
      if (sourceLocations.size) hunks.push({ from: Number(hunk[1]) - (removed ? 1 : 0), removed,
        to: next - (count ? 1 : 0), count, lines: [], original: [] });
    } else if (sourceLocations.size && line.startsWith("-")) {
      hunks.at(-1)?.original.push(line.slice(1));
    } else if (next && (line.startsWith("+") || line.startsWith(" "))) {
      if (line.startsWith("+")) {
        required.delete(`${path}:${next}`);
        if (sourceLocations.size) added.add(next);
      } else if (sourceLocations.size) hunks.at(-1)?.original.push(line.slice(1));
      if (sourceLocations.size) hunks.at(-1)?.lines.push(line.slice(1));
      next++;
    }
  }
  return finishFile() && required.size === 0 && sourceLocations.size === 0;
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
    && validIsolationDiagnostics(check, changed) && coversDiagnostics(receipt.candidatePatch, check.diagnostics, row.revision, receipt.candidateFiles);
}

function repairEvidence(repo: string, c: Claim, delivery: IssueDeliveryOptions) {
  const gate = delivery.automaticWorkerRepair;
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
    || !delivery.reviewScopeCurrent?.(c)) return;
  const scope = workerScope(repo, c);
  const attempt = scope && delivery.failedWorkerAttempt?.(scope);
  if (!attempt || attempt.id !== c.deviceWait.offered || attempt.revision !== spec.baseRevision
    || attempt.failureFrom !== "started" || attempt.failureStage !== "tests" || !c.sessionId
    || (c.pendingWorkerAttempt && c.pendingWorkerAttempt !== attempt.id)
    || !isDeepStrictEqual(c.failure, workerDeliveryFailure(attempt))) return;
  // 新派发先落池再交接认领记录。两个写入之间重启时，即便新派发已取消也不能重复消费。
  const [row, extra] = gate.attemptsForIssue(repo, c.number);
  if (!row?.receipt || row.awaitingOutcome || extra || row.id !== attempt.id || row.revision !== spec.baseRevision
    || !attributedCheckFailure(row, c, spec.files)) return;
  return { approval, revision: spec.baseRevision, attempt, row, receipt: row.receipt };
}

// 认领绑定含原发起人、仓库、工单、计划和文件范围。回执摘要还锁定失败候选及诊断。
function confirmationDigest(proposal: string, c: Claim, evidence: NonNullable<ReturnType<typeof repairEvidence>>) {
  return contentDigest(JSON.stringify([proposal, c.deviceWait?.binding, evidence.row.id, evidence.row.digest,
    evidence.receipt.digest, c.sessionId]));
}

export function workerRepairCandidate(repo: string, c: Claim, delivery: IssueDeliveryOptions) {
  if (c.phase !== "deliveryFailed" || c.workerRepairDecision || c.pendingWorkerAttempt || c.takeovers?.length
    || (c.observedIssueRevision !== undefined && c.observedIssueRevision !== c.approval?.issueRevision)
    || c.failure?.workerStage !== "tests" || !workerRecoveryKind(c, undefined)) return;
  const proposal = delivery.automaticWorkerRepair?.confirmationBinding?.(c);
  if (!proposal || delivery.automaticWorkerRepair?.authorized(c)) return;
  const evidence = repairEvidence(repo, c, delivery);
  if (!evidence) return;
  return { binding: confirmationDigest(proposal, c, evidence), attemptId: evidence.attempt.id,
    approval: evidence.approval, revision: evidence.revision };
}

function automaticRecovery(repo: string, c: Claim, delivery: IssueDeliveryOptions | undefined): IssueDeliveryOptions | undefined {
  const gate = delivery?.automaticWorkerRepair;
  if (!delivery || !gate || c.failure?.workerStage !== "tests" || c.retryCount) return;
  const decision = c.workerRepairDecision;
  const proposal = decision && gate.confirmationBinding?.(c);
  if (decision) {
    if (!proposal || decision.decision !== "approved" || decision.actor !== c.claimedBy || c.takeovers?.length
      || decision.attemptId !== c.deviceWait?.offered
      || (c.observedIssueRevision !== undefined && c.observedIssueRevision !== c.approval?.issueRevision)) return;
  } else if (!gate.authorized(c)) return;
  const evidence = repairEvidence(repo, c, delivery);
  if (!evidence || proposal && decision?.binding !== confirmationDigest(proposal, c, evidence)) return;
  const { approval, revision, attempt } = evidence;
  const authorized = (claim: Claim) => decision
    ? isDeepStrictEqual(claim.workerRepairDecision, decision) && !claim.takeovers?.length
      && gate.confirmationBinding?.(claim) === proposal
    : gate.authorized(claim);
  return { ...delivery, sourceRefresh: { issue: c.number, requestId: c.requestId, version: approval.version,
    issueRevision: approval.issueRevision, revision, attemptId: attempt.id },
  recoverDeviceTestAttempts: new Set([attempt.id]),
  reviewScopeCurrent: claim => delivery.reviewScopeCurrent?.(claim) === true && authorized(claim)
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
    && delivery?.sourceRefresh?.issue !== c.number && (delivery?.automaticWorkerRepair?.authorized(c)
      || delivery?.automaticWorkerRepair?.confirmationBinding?.(c) || c.workerRepairDecision)) {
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
