import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runJscpd } from "jscpd";
import { reportNewClones } from "./quality/duplicates.mjs";
import { inspectSources, regressions } from "./quality/regressions.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const baselinePath = "scripts/quality/baseline.json";
const baseline = JSON.parse(readFileSync(join(root, baselinePath), "utf8"));
const base = process.env.SOULFLOW_QUALITY_BASE_REVISION;
const git = (args, env = process.env) => execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();

// PR 的合并结果以目标分支为第一父提交。首次引入清单后，普通 PR 只能减少已登记点位。
if (base && git(["ls-tree", base, "--", baselinePath])) {
  const prior = JSON.parse(git(["show", `${base}:${baselinePath}`]));
  const added = regressions(baseline.map(key => ({ key })), prior);
  for (const { key } of added) process.stderr.write(`历史清单新增点位：${key}\n`);
  if (added.length) process.exitCode = 1;
}

const folder = join(root, "src");
const files = readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && /\.[cm]?[jt]sx?$/i.test(entry.name))
  .map(entry => {
    const absolute = join(entry.parentPath, entry.name);
    return { path: relative(root, absolute).replaceAll("\\", "/"), content: readFileSync(absolute, "utf8") };
  }).sort((a, b) => a.path.localeCompare(b.path));
const findings = inspectSources(files);
const fresh = regressions(findings, baseline);
const obsolete = regressions(baseline.map(key => ({ key })), findings.map(({ key }) => key));
for (const { site, message } of fresh) process.stderr.write(`${site} ${message}\n`);
for (const { key } of obsolete) process.stderr.write(`已消除的点位，请从历史清单移除：${key}\n`);
if (fresh.length || obsolete.length) process.exitCode = 1;
process.stdout.write(`代码质量检查：${fresh.length} 处新增违规，${findings.length - fresh.length} 处已登记历史点位。\n`);

// 设备检查挂载只读源码。把基准签出到独立 Git 目录，避免给原仓库写入 worktree 元数据。
const revision = git(["rev-parse", "--verify", "--end-of-options", `${base || "HEAD"}^{commit}`]);
const scratchEnv = { ...process.env };
for (const key of git(["rev-parse", "--local-env-vars"]).split("\n")) delete scratchEnv[key];
const scratch = mkdtempSync(join(tmpdir(), "souflow-copy-baseline-"));
try {
  const checkout = join(scratch, "checkout");
  const baselineFile = join(scratch, "clones.json");
  const config = join(root, "scripts/quality/jscpd.json");
  git(["clone", "--shared", "--no-checkout", "--no-tags", "--quiet", "--", root, checkout], scratchEnv);
  git(["-C", checkout, "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", revision], scratchEnv);
  const snapshot = runJscpd(["src", "--config", config, "--baseline", baselineFile, "--update-baseline",
    "--reporters", "silent"], { cwd: checkout, env: scratchEnv, stdio: "inherit" });
  if (snapshot.error) throw snapshot.error;
  if (snapshot.status !== 0) throw Error("无法生成重复代码检查基准。");
  const copies = runJscpd(["src", "--config", config, "--baseline", baselineFile,
    "--fail-on-new-clones", "0", "--reporters", "console,json", "--output", scratch], { cwd: root, stdio: "inherit" });
  if (copies.error) throw copies.error;
  if (copies.status !== 0) {
    const mixed = process.exitCode === 1;
    process.exitCode = 1;
    if (copies.status === 1 && !mixed) reportNewClones(join(scratch, "jscpd-report.json"), files);
    else process.stdout.write("SOUFLOW_DIAGNOSTICS_INCOMPLETE\n");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
