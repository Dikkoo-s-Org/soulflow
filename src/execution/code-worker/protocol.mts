import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { uuidPattern } from "../../audit/checkpoint-validation.mts";
import { isGitFileMode } from "../../connections/git/file-mode.mts";
import { sha256Hex as contentDigest, sha256HexPattern as workerDigest } from "../../integrity/sha256.mts";
import { codeEditFileHardLimit, type CodeWorkerConfig, minimumWorkerWaitBytes, readCodeWorkerConfig } from "../../config/runtime.mts";
import { deliveryPath } from "../../delivery/plan.mts";
import { maxCodeProposalBytes } from "../local-code-changes.mts";
import { readIsolationEvidence, type IsolationEvidence } from "../isolation-evidence.mts";
import { readPatchDiagnostics, type PatchDiagnostic } from "../patch-diagnostics.mts";
import { readWorkerTokenTurns, type WorkerTokenTurn } from "./usage.mts";

import type { CandidateFile } from "../../delivery/candidate-evidence.mts";
import type { WorkerFailureStage, WorkerProof } from "../../delivery/execution-contracts.mts";

export const workerProtocolVersion = 1;
export const workerId = uuidPattern;
export const workerCommit = gitSha1Pattern;
export { contentDigest, workerDigest };
export type { CandidateFile } from "../../delivery/candidate-evidence.mts";
export type { WorkerFailureStage } from "../../delivery/execution-contracts.mts";

export type CodeWork = WorkerProof & {
  issue: number;
  revision: string;
  upstream: string[];
  files: { path: string; sha256: string; bytes?: number }[];
  instructions: string;
  context: string;
  previousCandidatePatch?: { patch: string; sha256: string };
};

export type CodeOffer = { version: number; id: string; digest: string; work: CodeWork; startVersion?: string };
export type ModelStartReceipt = { id: string; digest: string; at: number; request: string; process: string;
  round: number; version: string } & ({ phase: "start-request" } | { phase: "start-confirmed"; thread: string });
export function modelStartRequest(device: string, instance: string, receipt: Omit<ModelStartReceipt, "request" | "at" | "phase">) {
  return contentDigest(JSON.stringify([device, instance, receipt.process, receipt.id, receipt.digest, receipt.version, receipt.round]));
}
export type CodexTiming = { attemptId: string; thread: string; startedAt: number; finishedAt: number };
export type CodexInterval = { processId: string; startedMs: number; finishedMs: number };
export type CodeReceipt = { id: string; digest: string } & (
  | ModelStartReceipt
  | { phase: "accepted"; at: number }
  | { phase: "started"; at: number; thread: string }
  | { phase: "tested"; at: number; output: string; patch: string; patchDiagnostics?: PatchDiagnostic[];
      codexTiming?: CodexTiming; codexInterval?: CodexInterval; tokenTurns?: WorkerTokenTurn[] }
  | { phase: "declined"; at: number }
  | { phase: "interrupted"; at: number; tokenTurns?: WorkerTokenTurn[] }
  | { phase: "failed"; at: number; failureStage?: WorkerFailureStage; failureReason?: "receipt-too-large"; tokenTurns?: WorkerTokenTurn[];
      isolation?: IsolationEvidence; patchDiagnostics?: PatchDiagnostic[];
      candidateDigest?: string; candidateFiles?: CandidateFile[]; candidatePatch?: string; candidatePatchDigest?: string }
);

export function compactCodeFailure(receipt: CodeReceipt): CodeReceipt {
  const compact = { id: receipt.id, digest: receipt.digest, at: receipt.at, phase: "failed" } as const;
  // 旧主机仍能接受省略阶段的失败回执。已通过检查的回执无需携带此前已修正的补丁诊断。
  const usage = "tokenTurns" in receipt ? { tokenTurns: receipt.tokenTurns } : {};
  if (receipt.phase === "tested") return { ...compact, ...usage, failureReason: "receipt-too-large" };
  if (receipt.phase !== "failed") return compact;
  return { ...compact, ...usage, ...(receipt.failureStage ? { failureStage: receipt.failureStage } : {}),
    ...(receipt.failureReason ? { failureReason: receipt.failureReason } : {}),
    ...(receipt.patchDiagnostics ? { patchDiagnostics: receipt.patchDiagnostics } : {}) };
}

function object(input: unknown): Record<string, unknown> | undefined {
  if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
}

const matches = (value: unknown, format: RegExp): value is string => typeof value === "string" && format.test(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const repoPattern = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const threadPattern = /^[a-z0-9_-]{1,128}$/i;

export function readCodexTiming(input: unknown, id: string, at: number): CodexTiming | undefined {
  const timing = object(input);
  if (!timing || Object.keys(timing).length !== 4) return;
  const { attemptId, thread, startedAt, finishedAt } = timing;
  if (attemptId !== id || !matches(thread, threadPattern) || !positive(startedAt) || !positive(finishedAt)
    || !positive(at) || startedAt > finishedAt || finishedAt > at || !Number.isFinite(new Date(finishedAt).getTime())) return;
  return { attemptId, thread, startedAt, finishedAt };
}

export function withOfferLimits(capacity: object, { maxContextBytes, messageBytes }: CodeWorkerConfig) {
  const extended = { ...capacity, maxContextBytes, messageBytes };
  // 不能让可选声明挤掉旧主机仍可接收的心跳。
  return Buffer.byteLength(JSON.stringify(extended)) <= minimumWorkerWaitBytes ? extended : capacity;
}

export function readWorkerCapacity(input: unknown, maxSlots: number) {
  const value = object(input);
  if (!value || value.version !== workerProtocolVersion || !matches(value.instance, workerId)
      || !matches(value.repo, repoPattern) || !positive(value.slots) || value.slots > maxSlots || typeof value.ready !== "boolean") return;
  const bytes = value.editFileBytes;
  if (bytes !== undefined && (!positive(bytes) || bytes > codeEditFileHardLimit)) return;
  if (value.modelStart !== undefined && value.modelStart !== true) return;
  const { maxContextBytes, messageBytes } = value;
  return { instance: value.instance, repo: value.repo.toLowerCase(), slots: value.slots, ready: value.ready,
    ...(positive(maxContextBytes) && positive(messageBytes) ? { maxContextBytes, messageBytes } : {}),
    ...(value.modelStart === true ? { modelStart: true as const } : {}),
    ...(bytes === undefined ? {} : { editFileBytes: bytes }) };
}

export function validCodeWork(input: unknown, config: CodeWorkerConfig): input is CodeWork {
  const work = object(input);
  const plan = object(work?.plan);
  if (!work || !plan || !matches(work.repo, repoPattern) || !positive(work.issue) || !matches(work.issueRevision, workerDigest)
      || !matches(work.revision, workerCommit) || !matches(plan.flowId, workerId) || !positive(plan.version)
      || !matches(plan.flowDigest, workerDigest) || !matches(plan.batchDigest, workerDigest)
      || !Array.isArray(work.upstream) || work.upstream.length > config.maxUpstream || !work.upstream.every(item => matches(item, workerCommit))
      || !Array.isArray(work.files) || !work.files.length || work.files.length > config.maxFiles
      || typeof work.instructions !== "string" || !work.instructions.trim() || work.instructions.length > config.maxInstructions
      || typeof work.context !== "string" || Buffer.byteLength(work.context) > config.maxContextBytes) return false;
  if (work.previousCandidatePatch !== undefined) {
    const candidate = object(work.previousCandidatePatch);
    if (!candidate || Object.keys(candidate).length !== 2 || typeof candidate.patch !== "string"
      || Buffer.byteLength(candidate.patch) > maxCodeProposalBytes || !candidate.patch.startsWith("diff --git ")
      || !matches(candidate.sha256, workerDigest) || contentDigest(candidate.patch) !== candidate.sha256) return false;
  }
  const paths = new Set<string>();
  for (const inputFile of work.files) {
    const file = object(inputFile);
    if (!file || !matches(file.path, deliveryPath) || !matches(file.sha256, workerDigest) || paths.has(file.path.toLowerCase())) return false;
    const bytes = file.bytes;
    if (bytes !== undefined && (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > codeEditFileHardLimit)) return false;
    paths.add(file.path.toLowerCase());
  }
  return true;
}

export function readCodeOffer(input: unknown, config = readCodeWorkerConfig()): CodeOffer | undefined {
  const offer = object(input);
  if (!offer || offer.version !== workerProtocolVersion || !matches(offer.id, workerId) || !matches(offer.digest, workerDigest)
      || !validCodeWork(offer.work, config) || contentDigest(JSON.stringify(offer.work)) !== offer.digest) return;
  if (offer.startVersion !== undefined && !matches(offer.startVersion, workerDigest)) return;
  return { version: offer.version, id: offer.id, digest: offer.digest, work: offer.work,
    ...(typeof offer.startVersion === "string" ? { startVersion: offer.startVersion } : {}) };
}

export function readCodeReceipt(input: unknown, config = readCodeWorkerConfig()): CodeReceipt | undefined {
  const value = object(input);
  if (!value || !matches(value.id, workerId) || !matches(value.digest, workerDigest) || !positive(value.at)) return;
  const phase = value.phase;
  if (phase === "start-request" || phase === "start-confirmed") {
    if (!matches(value.request, workerDigest) || !matches(value.version, workerDigest)
      || !matches(value.process, workerId) || !positive(value.round)) return;
    const start = { id: value.id, digest: value.digest, at: value.at, request: value.request,
      version: value.version, process: value.process, round: value.round };
    if (phase === "start-request") return { ...start, phase };
    if (matches(value.thread, threadPattern)) return { ...start, phase, thread: value.thread };
    return;
  }
  const tokenTurns = readWorkerTokenTurns(value.tokenTurns);
  if (value.tokenTurns !== undefined && (!tokenTurns || !["tested", "failed", "interrupted"].includes(String(phase)))) return;
  const fields = { id: value.id, digest: value.digest, at: value.at, ...(tokenTurns ? { tokenTurns } : {}) };
  const patchDiagnostics = value.patchDiagnostics === undefined ? undefined : readPatchDiagnostics(value.patchDiagnostics);
  if (value.patchDiagnostics !== undefined && (!patchDiagnostics || !["failed", "tested"].includes(String(phase)))) return;
  if (phase === "accepted" || phase === "declined" || phase === "interrupted") return { ...fields, phase };
  if (phase === "failed") {
    const stage = value.failureStage;
    const isolation = value.isolation === undefined ? undefined : readIsolationEvidence(value.isolation, config.diagnosticMaxBytes);
    const candidateDigest = value.candidateDigest;
    const candidateFiles = value.candidateFiles;
    const candidatePatch = value.candidatePatch;
    const candidatePatchDigest = value.candidatePatchDigest;
    const parsedCandidateFiles: CandidateFile[] | undefined = Array.isArray(candidateFiles) && candidateFiles.length > 0
      && candidateFiles.length <= config.maxFiles ? [] : undefined;
    if (parsedCandidateFiles && Array.isArray(candidateFiles)) {
      for (const [index, item] of candidateFiles.entries()) {
        const file = object(item);
        const previousPath = parsedCandidateFiles[index - 1]?.path;
        if (!file || Object.keys(file).length !== 4 || Object.keys(file).some(key => !["path", "before", "after", "mode"].includes(key))
          || !matches(file.path, deliveryPath) || !matches(file.before, workerDigest) || !matches(file.after, workerDigest)
          || file.before === file.after || !isGitFileMode(file.mode)
          || (index > 0 && (!previousPath || previousPath >= file.path))) return;
        parsedCandidateFiles.push({ path: file.path, before: file.before, after: file.after, mode: file.mode });
      }
    }
    const expectedStep = stage === "dependencies" ? "dependencies" : stage === "tests" ? "quality" : undefined;
    if ((value.isolation !== undefined && (!expectedStep || !isolation || isolation.step !== expectedStep))
      || ((candidateDigest !== undefined || candidateFiles !== undefined)
        && (stage !== "tests" || !isolation || isolation.step !== "quality" || !matches(candidateDigest, workerDigest)
          || !parsedCandidateFiles || contentDigest(JSON.stringify(parsedCandidateFiles)) !== candidateDigest))) return;
    if ((candidatePatch !== undefined || candidatePatchDigest !== undefined)
      && (stage !== "tests" || !isolation || isolation.step !== "quality" || typeof candidatePatch !== "string"
        || Buffer.byteLength(candidatePatch) > maxCodeProposalBytes || !candidatePatch.startsWith("diff --git ")
        || !matches(candidatePatchDigest, workerDigest) || contentDigest(candidatePatch) !== candidatePatchDigest
        || !candidateDigest || !candidateFiles)) return;
    if (value.failureReason !== undefined) {
      if (value.failureReason !== "receipt-too-large" || stage !== undefined || patchDiagnostics) return;
      return { ...fields, phase, failureReason: value.failureReason };
    }
    if (stage === undefined) return patchDiagnostics ? undefined : { ...fields, phase };
    if (stage === "checkout" || stage === "codex" || stage === "patch" || stage === "dependencies" || stage === "tests") {
      return { ...fields, phase, failureStage: stage, ...(isolation ? { isolation } : {}),
        ...(patchDiagnostics ? { patchDiagnostics } : {}),
        ...(typeof candidateDigest === "string" && parsedCandidateFiles ? { candidateDigest, candidateFiles: parsedCandidateFiles } : {}),
        ...(typeof candidatePatch === "string" ? { candidatePatch, candidatePatchDigest: candidatePatchDigest as string } : {}) };
    }
  }
  if (phase === "started" && matches(value.thread, threadPattern)) {
    return { ...fields, phase, thread: value.thread };
  }
  if (phase === "tested" && typeof value.output === "string" && Buffer.byteLength(value.output) <= maxCodeProposalBytes
      && matches(value.patch, workerDigest)) {
    const codexTiming = readCodexTiming(value.codexTiming, fields.id, fields.at);
    if (value.codexTiming !== undefined && !codexTiming) return;
    const codexInterval = readCodexInterval(value.codexInterval);
    if (value.codexInterval !== undefined && (!codexTiming || !codexInterval)) return;
    return { ...fields, phase, output: value.output, patch: value.patch,
      ...(patchDiagnostics ? { patchDiagnostics } : {}), ...(codexTiming ? { codexTiming } : {}),
      ...(codexInterval ? { codexInterval } : {}) };
  }
}

export function readCodexInterval(input: unknown): CodexInterval | undefined {
  const interval = object(input);
  if (!interval || Object.keys(interval).length !== 3) return;
  const { processId, startedMs, finishedMs } = interval;
  if (!matches(processId, workerId) || typeof startedMs !== "number" || typeof finishedMs !== "number"
    || !Number.isSafeInteger(startedMs) || !Number.isSafeInteger(finishedMs) || startedMs < 0 || finishedMs < startedMs) return;
  return { processId, startedMs, finishedMs };
}

export type CodeWorkerDevice = { id: string; name: string; instance: string; repo: string; slots: number; ready: boolean;
  local?: boolean; editFileBytes?: number; modelStart?: true; maxContextBytes?: number; messageBytes?: number };
