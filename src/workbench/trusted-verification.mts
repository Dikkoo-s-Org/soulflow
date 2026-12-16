import { exactKeys } from "../integrity/fields.mts";
import { sha256Hex } from "../integrity/sha256.mts";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { evidenceGitTimeoutMs } from "../config/runtime.mts";
import { scrubAuditText } from "../audit/redaction.mts";
import { contentDigest, workerCommit, workerDigest } from "../execution/code-worker/protocol.mts";
import { qualityBindingCurrent } from "../planning/tickets/quality/policy.mts";
import { proofTime, type DeliveryCriterion, type DeliveryEvidence, type DeliveryReviewKey, type DeliveryReviewScope } from "../planning/delivery-review.mts";
import type { Claim } from "../delivery/issue/state.mts";

type TrustedVerificationConfig = { path: string; sha256: string };
type VerificationObservation = {
  version: string;
  verification?: DeliveryReviewKey["verification"];
  evidence?: DeliveryEvidence[];
  replay?: true;
};
type VerificationResult = {
  criterion: string; criterionDigest: string; outcome: "pass" | "partial" | "fail"; facts: string; files: string[];
};

const runTypes = ["physical", "isolated-replay", "substitute", "external-takeover"] as const;
type ReplayResult = VerificationResult & {
  testedCommit: string;
  runType: typeof runTypes[number];
  commands: string[];
  environment: string;
  coverage: "complete" | "partial";
  scope: string;
  limitations: string;
  source?: string;
};

type VerificationBinding = {
  repo: string; issue: number; issueRevision: string; pull: number; head: string;
  plan: DeliveryReviewKey["plan"]; integration: string; observedAt: string; expiresAt: string;
  verifiedBy: string; publicSafe: true;
  files: { path: string; sha256: string }[];
};

export type VerificationBundle = VerificationBinding & (
  { version: 1; environment: string; results: VerificationResult[] }
  | { version: 2; results: ReplayResult[] });
const text = (value: unknown, max: number): value is string => typeof value === "string" && !!value.trim() && value.length <= max;
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
const safePath = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9][A-Za-z0-9_.-]*\.(?:md|txt|json|png|jpg|jpeg|webp)$/;
const invalid = () => Error("运行验收包无效：需要受信配置、固定版本、公开安全材料和完整摘要。");

export const verificationCriterionDigest = ({ criterion, text, procedure, expected }: DeliveryCriterion) =>
  contentDigest(JSON.stringify({ criterion, text, procedure, expected }));

export type TrustedVerificationConfigs = TrustedVerificationConfig | readonly TrustedVerificationConfig[];

function checkedConfig(value: unknown): TrustedVerificationConfig {
  if (!value || typeof value !== "object" || !exactKeys(value, ["path", "sha256"])
    || !("path" in value) || !text(value.path, 4096) || !isAbsolute(value.path)
    || !("sha256" in value) || typeof value.sha256 !== "string" || !workerDigest.test(value.sha256)) throw invalid();
  return { path: value.path, sha256: value.sha256 };
}

function parseConfigJson(raw: string): unknown {
  try { return JSON.parse(raw); } catch { throw invalid(); }
}

const invalidItem = (position: number) => Error(`运行验收包第 ${position} 项无效：需要有效配置、固定版本、公开安全材料和完整摘要。`);
const emptyGroup = () => Error("运行验收包配置数组不能为空。");

export function readTrustedVerificationConfigs(raw: string): TrustedVerificationConfigs {
  const value = parseConfigJson(raw);
  if (!Array.isArray(value)) {
    try { return checkedConfig(value); } catch { throw invalidItem(1); }
  }
  if (!value.length) throw emptyGroup();
  return value.map((item, index) => {
    try { return checkedConfig(item); } catch { throw invalidItem(index + 1); }
  });
}

function readOrdinaryFile(path: string, bytes: number) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size < 1 || stat.size > bytes || realpathSync(path) !== path) throw invalid();
  const result = readFileSync(path);
  if (result.length !== stat.size) throw invalid();
  return result;
}

const resultFields = ["criterion", "criterionDigest", "outcome", "facts", "files"];

function validReplay(row: ReplayResult, { head, integration }: VerificationBinding) {
  const hasSource = Object.hasOwn(row, "source");
  return exactKeys(row, [...resultFields, "testedCommit", "runType", "commands", "environment", "coverage", "scope", "limitations",
    ...(hasSource ? ["source"] : [])])
    && typeof row.criterion === "string" && typeof row.criterionDigest === "string"
    && (row.testedCommit === head || row.testedCommit === integration)
    && runTypes.includes(row.runType)
    && Array.isArray(row.commands) && row.commands.length <= 16 && row.commands.every(command => text(command, 1000))
    && text(row.environment, 1000) && (row.coverage === "complete" || row.coverage === "partial")
    && text(row.scope, 4000) && text(row.limitations, 4000)
    && (hasSource ? text(row.source, 1000) : row.runType !== "external-takeover");
}

function parseBundle(bytes: Buffer): VerificationBundle {
  try {
    const bundle = JSON.parse(bytes.toString("utf8")) as VerificationBundle;
    const version = bundle?.version;
    const instant = version === 2 ? proofTime : Date.parse;
    if ((version !== 1 && version !== 2)
      || !exactKeys(bundle, ["version", "repo", "issue", "issueRevision", "pull", "head", "plan", "integration", "observedAt", "expiresAt",
        "verifiedBy", "publicSafe", "files", "results", ...(version === 1 ? ["environment"] : [])]) || bundle.publicSafe !== true
      || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(bundle.repo) || !positive(bundle.issue) || !positive(bundle.pull)
      || !workerDigest.test(bundle.issueRevision) || !workerCommit.test(bundle.head) || !workerCommit.test(bundle.integration)
      || !exactKeys(bundle.plan, ["id", "version", "quality"]) || !text(bundle.plan.id, 200) || !positive(bundle.plan.version)
      || typeof bundle.repo !== "string"
      || !qualityBindingCurrent(bundle.plan.quality) || !text(bundle.verifiedBy, 120)
      || (bundle.version === 1 && !text(bundle.environment, 1000))
      || (bundle.version === 2 && (typeof bundle.head !== "string" || typeof bundle.integration !== "string"))
      || !text(bundle.observedAt, 64) || !text(bundle.expiresAt, 64)
      || !(instant(bundle.expiresAt) > instant(bundle.observedAt))
      || !Array.isArray(bundle.files) || !bundle.files.length || bundle.files.length > 16
      || new Set(bundle.files.map(file => file.path)).size !== bundle.files.length
      || bundle.files.some(file => !exactKeys(file, ["path", "sha256"]) || !safePath.test(file.path) || !workerDigest.test(file.sha256))
      || !Array.isArray(bundle.results) || !bundle.results.length || bundle.results.length > 32
      || new Set(bundle.results.map(row => row.criterion)).size !== bundle.results.length
      || (bundle.version === 1 ? bundle.results.some(row => !exactKeys(row, resultFields))
        : bundle.results.some(row => !validReplay(row, bundle)))
      || bundle.results.some(row => !row
        || !/^AC-\d+$/.test(row.criterion) || !workerDigest.test(row.criterionDigest)
        || !["pass", "partial", "fail"].includes(row.outcome) || !text(row.facts, 4000)
        || !Array.isArray(row.files) || !row.files.length || new Set(row.files).size !== row.files.length
        || row.files.some(path => !bundle.files.some(file => file.path === path)))) throw invalid();
    return bundle;
  } catch { throw invalid(); }
}

function replayFacts(row: ReplayResult, head: string) {
  const relation = row.testedCommit === head ? "同提交运行" : "仅集成后代运行";
  return [
    `验收项：${row.criterion}；验收摘要：${row.criterionDigest}；运行结果：${row.outcome}；实际事实：${row.facts}`,
    `运行方式：${row.runType}；实际受检提交：${row.testedCommit}；提交关系：${relation}`,
    `环境：${row.environment}`,
    ...(row.commands.length ? row.commands.map(command => `脱敏命令：${command}`) : ["无命令记录。"]),
    `覆盖程度：${row.coverage}；覆盖范围：${row.scope}；局限：${row.limitations}`,
    ...(row.source ? [`来源：${row.source}`] : []),
    ...(row.runType === "substitute" ? ["替身结果只覆盖清单注明的模拟范围。"] : []),
  ];
}

// 配置只由启动参数/.env 提供；PR、模型输出和 HTTP 请求均没有写入此入口的能力。
function loadVerificationBundle(config: unknown, workspace: string, now: () => number) {
  const checked = checkedConfig(config);
  let bundle: VerificationBundle;
  let root: string;
  try {
    const bytes = readOrdinaryFile(checked.path, 128 * 1024);
    if (sha256Hex(bytes) !== checked.sha256) throw invalid();
    bundle = parseBundle(bytes);
    root = realpathSync(dirname(checked.path));
    const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "core.hooksPath=/dev/null", ...args], {
      encoding: "utf8", timeout: evidenceGitTimeoutMs(), maxBuffer: 4096, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
    }).trim();
    if (git("cat-file", "-t", bundle.head) !== "commit" || git("cat-file", "-t", bundle.integration) !== "commit") throw invalid();
    git("merge-base", "--is-ancestor", bundle.head, bundle.integration);
  } catch { throw invalid(); }
  let materialCache: { signature: string; valid: boolean } | undefined;
  const materialSignature = () => JSON.stringify([checked.path, ...bundle.files.map(file => join(root, file.path))].map(path => {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isFile() || realpathSync(path) !== path) throw invalid();
    return [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
  }));
  const materialsCurrent = (force: boolean) => {
    try {
      const signature = materialSignature();
      if (!force && signature === materialCache?.signature) return materialCache.valid;
      let total = 0;
      const valid = sha256Hex(readOrdinaryFile(checked.path, 128 * 1024)) === checked.sha256 && bundle.files.every(file => {
        const path = join(root, file.path);
        if (relative(root, path) !== file.path) return false;
        const bytes = readOrdinaryFile(path, 8 * 1024 * 1024);
        total += bytes.length;
        return total <= 32 * 1024 * 1024 && sha256Hex(bytes) === file.sha256;
      }) && materialSignature() === signature;
      materialCache = { signature, valid };
      return valid;
    } catch { return false; }
  };
  if (!materialsCurrent(true)) throw invalid();
  const observer = {
    observe(repo: string, claim: Claim, scope: DeliveryReviewScope | undefined, force = false): VerificationObservation | undefined {
      if (bundle.repo.toLowerCase() !== repo.toLowerCase() || bundle.issue !== claim.number) return;
      const approval = claim.approval;
      const matches = scope && approval && bundle.pull === claim.pull?.number && bundle.head === claim.pull.head
        && bundle.issueRevision === approval.issueRevision && isDeepStrictEqual(bundle.plan,
          { id: approval.planId, version: approval.version, quality: approval.quality })
        && materialsCurrent(force)
        && bundle.results.every(row => scope.criteria.some(criterion => criterion.criterion === row.criterion
          && verificationCriterionDigest(criterion) === row.criterionDigest));
      // 材料核验可能耗时，完成后再以同一个时间点确定有效期。
      const at = now();
      const current = matches && at >= Date.parse(bundle.observedAt) && at < Date.parse(bundle.expiresAt);
      const version = `${current ? "verified" : "inactive"}:${checked.sha256}`;
      if (!current) return { version };
      const verification = { digest: checked.sha256, integration: bundle.integration, observedAt: bundle.observedAt, expiresAt: bundle.expiresAt };
      const evidence: DeliveryEvidence[] = bundle.results.map(row => {
        const replay = "testedCommit" in row ? row : undefined;
        // 受检版本和运行方式限制通过资格，保留原始运行结论供两侧复核。
        const referenceOnly = replay && (replay.testedCommit !== bundle.head || replay.runType === "substitute");
        const outcome = replay?.coverage === "partial" && row.outcome === "pass" ? "partial" : row.outcome;
        return { id: `verification:run:${checked.sha256}:${row.criterion}`,
          kind: "verification", criteria: [row.criterion], outcome,
          ...(referenceOnly ? { supportsPass: false as const } : {}),
          text: scrubAuditText([
            `维护者核验：${bundle.verifiedBy}；实际运行：${bundle.observedAt}；有效期：${bundle.expiresAt}`,
            ...(bundle.version === 1 ? [`环境：${bundle.environment}；集成提交：${bundle.integration}（Git 祖先包含业务头 ${bundle.head}）。`,
              `验收项：${row.criterion}；结论：${row.outcome}；实际事实：${row.facts}`]
              : [`集成提交：${bundle.integration}；PR 头：${bundle.head}。`]),
            ...(replay ? replayFacts(replay, bundle.head) : []),
            ...row.files.map(path => `公开证据：${path}；SHA-256 ${bundle.files.find(file => file.path === path)?.sha256}`),
            ...(bundle.version === 1 ? ["这些是集成运行事实；图片和视频原件未发送给模型，不证明单独业务提交的运行结果。"] : []),
          ].join("\n")),
        };
      });
      return { version, verification, evidence, ...(bundle.version === 2 ? { replay: true } : {}) };
    },
  };
  return { repo: bundle.repo, issue: bundle.issue, observer };
}

export type TrustedVerification = ReturnType<typeof loadVerificationBundle>["observer"];

const verificationBinding = (repo: string, issue: number) => `${repo.toLowerCase()}#${issue}`;

export function loadTrustedVerifications(config: TrustedVerificationConfigs, workspace: string, now = Date.now): TrustedVerification {
  const items: readonly unknown[] = Array.isArray(config) ? config : [config];
  if (!items.length) throw emptyGroup();
  const byIssue = new Map<string, { position: number; observer: TrustedVerification }>();
  for (const [index, item] of items.entries()) {
    const position = index + 1;
    const loaded = (() => {
      try { return loadVerificationBundle(item, workspace, now); } catch { throw invalidItem(position); }
    })();
    const binding = verificationBinding(loaded.repo, loaded.issue);
    const prior = byIssue.get(binding);
    if (prior) throw Error(`运行验收包第 ${position} 项与第 ${prior.position} 项的工单绑定重复。`);
    byIssue.set(binding, { position, observer: loaded.observer });
  }
  return {
    observe(repo, claim, scope, force) {
      return byIssue.get(verificationBinding(repo, claim.number))?.observer.observe(repo, claim, scope, force);
    },
  };
}
