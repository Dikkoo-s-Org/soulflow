import { DatabaseSync } from "node:sqlite";
import { isPositiveInteger, isRecord, uuidPattern } from "../../audit/checkpoint-validation.mts";
import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { validateGitHubRepo } from "../../connections/github/tracker.mts";
import { readIsolationEvidence, validIsolationDiagnostics } from "../../execution/isolation-evidence.mts";
import { sha256HexPattern } from "../../integrity/sha256.mts";

type Counts = { issues: Set<number>; attempts: number; locations: number };

function qualityFailure(row: Record<string, unknown>) {
  const { id, revision, issueRevision, files, receipt } = row;
  if (typeof id !== "string" || !uuidPattern.test(id)
    || typeof revision !== "string" || !gitSha1Pattern.test(revision)
    || typeof issueRevision !== "string" || !sha256HexPattern.test(issueRevision)
    || !Array.isArray(files) || !files.every(file => isRecord(file) && typeof file.path === "string")
    || !isRecord(receipt) || receipt.failureStage !== "tests") return;
  const isolation = readIsolationEvidence(receipt.isolation);
  if (!isolation?.diagnostics || isolation.reviewCheckout
    || !validIsolationDiagnostics(isolation, files.map(file => file.path))) return;
  // 只从已验证的位置提取诊断码。查重的两个端点共同构成一条诊断。
  const codes = new Map<string, number>();
  for (const line of isolation.diagnostics) {
    const code = line.split(" ")[1];
    if (!code) return;
    codes.set(code, (codes.get(code) ?? 0) + 1);
  }
  return { id, revision, issueRevision, codes, incomplete: isolation.diagnosticsIncomplete === true };
}

export function readRecurringDiagnostics(file: string, repo: string) {
  validateGitHubRepo(repo);
  const issues = new Set<number>();
  const counts = new Map<string, Counts>();
  const evidence = [];
  let attempts = 0, failed = 0, incomplete = 0, unlocated = 0;
  // 读取当前检查点，不启动工作台或迁移。主键 (area, id) 已将同一尝试的重复回执折叠。
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT id, version, payload FROM workbench_checkpoints
      WHERE area = ? AND json_extract(payload, '$.repo') = ? COLLATE NOCASE`);
    for (const { id, version, payload } of rows.iterate("remote-code", repo)) {
      if (version !== 1) throw Error("设备检查点版本不兼容。");
      if (typeof payload !== "string") continue;
      const row: unknown = JSON.parse(payload);
      if (!isRecord(row) || row.id !== id || !isPositiveInteger(row.issue)
        || typeof row.repo !== "string" || row.repo.toLowerCase() !== repo.toLowerCase()) continue;
      attempts++;
      issues.add(row.issue);
      if (row.state !== "failed") continue;
      failed++;
      const failure = qualityFailure(row);
      if (!failure) { unlocated++; continue; }
      const { codes, ...source } = failure;
      evidence.push({ ...source, issue: row.issue, codes: [...codes.keys()].sort() });
      if (source.incomplete) { incomplete++; continue; }
      for (const [code, matches] of codes) {
        const count = counts.get(code) ?? { issues: new Set<number>(), attempts: 0, locations: 0 };
        count.issues.add(row.issue);
        count.attempts++;
        count.locations += matches;
        counts.set(code, count);
      }
    }
  } finally { db.close(); }
  const candidates = [...counts].filter(([, count]) => count.issues.size > 1)
    .map(([code, count]) => ({ code, ...count, issues: [...count.issues].sort((a, b) => a - b) }))
    .sort((a, b) => b.issues.length - a.issues.length || a.code.localeCompare(b.code));
  evidence.sort((a, b) => a.issue - b.issue || a.id.localeCompare(b.id));
  return { repo, attempts, issues: issues.size, failed, unlocated, incomplete, candidates, evidence };
}
