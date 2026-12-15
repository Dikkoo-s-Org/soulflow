import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../../scripts/check-module-layout.mjs", import.meta.url));

export type Finding = { file: string; rule: string; suggestion: string; callers: string[]; status: string; exception?: string;
  references: { from: string; to: string; kind: string; line: number }[] };
export type Report = {
  findings: Finding[]; exceptions: Finding[]; warnings: string[];
  blindSpots: { file: string; kind: string; evidence: string; candidates?: string[] }[];
  coverage: { source: number; tests: number; scripts: number; assets: number };
  excluded: { outsideRoots: number; binaryOrLarge: number; linksOrSubmodules: number };
  elapsedMs: number;
};

export function repository(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "souflow-layout-evidence-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  const write = (file: string, text: string | Uint8Array = "export {};\n") => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const save = () => { git("add", "."); git("commit", "-qm", "fixture"); };
  const reportWithEnv = (env: NodeJS.ProcessEnv, ...args: string[]) => JSON.parse(execFileSync(process.execPath, [script, ...args, "--json"], { cwd, encoding: "utf8", env })) as Report;
  const report = (...args: string[]) => reportWithEnv(process.env, ...args);
  git("init", "-q", "--template=", "--initial-branch=main");
  return { cwd, git, write, save, report, reportWithEnv };
}

export const migration = new Map([
  ["tests/device-wait.test.mts", "tests/worker/device-wait.test.mts"],
  ["tests/discovered-issue-planning.test.mts", "tests/github/workbench/discovery-planning.test.mts"],
  ["tests/isolation-evidence.test.mts", "tests/quality/isolation-evidence.test.mts"],
  ["tests/issue-verification.test.mts", "tests/github/delivery/issue-verifier.test.mts"],
  ["tests/pre-pr-amendment.test.mts", "tests/github/workbench/pre-pr-amendment.test.mts"],
  ["tests/project-continuation.test.mts", "tests/conversation/project-continuation.test.mts"],
  ["tests/ticket-plan.test.mts", "tests/planning/tickets/plan.test.mts"],
  ["tests/vertical-ticket-planning.test.mts", "tests/planning/tickets/vertical.test.mts"],
  ["tests/github/issue-claim.test.mts", "tests/github/workbench/claim-recovery.test.mts"],
  ["tests/github/retry-display.test.mts", "tests/github/workbench/retry-display.test.mts"],
  ["tests/fixtures/patch-diagnostics.mts", "tests/patch/fixtures.mts"],
  ["tests/fixtures/github/delivery.mts", "tests/github/delivery/fixtures.mts"],
  ["tests/fixtures/github/workbench.mts", "tests/github/workbench/fixtures.mts"],
  ["tests/fixtures/workbench/demo.mts", "tests/workbench/fixtures/demo.mts"],
  ["tests/fixtures/workbench/page.mts", "tests/workbench/fixtures/page.mts"],
  ["tests/fixtures/workbench/element.mts", "tests/workbench/fixtures/element.mts"],
  ["src/workbench/public/github-issues.mjs", "src/workbench/public/issue/view.mjs"],
  ["src/workbench/public/remote-workers.mjs", "src/workbench/public/monitor/remote-workers.mjs"],
  ["src/execution/isolated-issue-check.sh", "src/execution/issue/isolated-issue-check.sh"],
  ["src/execution/quality-diagnostics.mjs", "src/execution/issue/quality-diagnostics.mjs"],
]);

// 固定路径取自 #503；调用图保留专用、跨目录共享和装配入口三类对照，不复制业务实现。
export function migrationGraph(moved: boolean) {
  const edges: [string, string][] = [];
  const target = (file: string) => moved ? migration.get(file) ?? file : file;
  const connect = (from: string, to: string) => edges.push([target(from), target(to)]);
  const testOwners = ["worker", "github/workbench", "quality", "github/delivery", "github/workbench", "conversation", "planning/tickets", "planning/tickets", "github/workbench", "github/workbench"];
  for (const [index, file] of [...migration.keys()].slice(0, 10).entries()) {
    const owner = testOwners[index];
    const module = `src/${owner}/behavior-${index}.mts`;
    connect(file, module);
    connect(`tests/${owner}/anchor.test.mts`, module);
  }
  connect("tests/patch/diagnostics.test.mts", "tests/fixtures/patch-diagnostics.mts");
  connect("tests/github/delivery/replay.test.mts", "tests/fixtures/github/delivery.mts");
  connect("tests/github/workbench/discovery.test.mts", "tests/fixtures/github/workbench.mts");
  connect("tests/github/retry-display.test.mts", "tests/fixtures/github/workbench.mts");
  connect("tests/workbench/page.test.mts", "tests/fixtures/workbench/page.mts");
  connect("tests/workbench/page.test.mts", "tests/fixtures/workbench/element.mts");
  connect("tests/workbench/session/fixtures.mts", "tests/fixtures/workbench/demo.mts");
  connect("tests/workbench/session/view.test.mts", "tests/workbench/session/fixtures.mts");
  // demo 同时服务根级能力测试，迁移到 workbench 内后应不再提出向 session 子目录归组。
  connect("tests/workbench/page.test.mts", "tests/fixtures/workbench/demo.mts");
  connect("src/workbench/public/app.mjs", "src/workbench/public/github-issues.mjs");
  connect("src/workbench/public/github-issues.mjs", "src/workbench/public/issue/usage.mjs");
  connect("src/workbench/public/monitor/view.mjs", "src/workbench/public/remote-workers.mjs");
  connect("src/execution/issue/isolation.mts", "src/execution/isolated-issue-check.sh");
  connect("src/execution/issue/isolation.mts", "src/execution/quality-diagnostics.mjs");
  connect("tests/workbench/page.test.mts", "tests/fixtures/shared.mts");
  connect("tests/patch/diagnostics.test.mts", "tests/fixtures/shared.mts");
  connect("src/workbench/public/monitor/view.mjs", "src/contracts/shared.mts");
  connect("src/execution/issue/isolation.mts", "src/contracts/shared.mts");
  const files = new Map<string, string>();
  for (const file of migration.keys()) files.set(target(file), "");
  for (const [from, to] of edges) {
    if (!files.has(to)) files.set(to, "");
    let path = relative(dirname(from), to).split("\\").join("/");
    if (!path.startsWith(".")) path = `./${path}`;
    const reference = to.endsWith(".sh") ? `new URL(${JSON.stringify(path)}, import.meta.url);\n` : `import ${JSON.stringify(path)};\n`;
    files.set(from, (files.get(from) ?? "") + reference);
  }
  files.set("src/workbench/public/souflow-worker.mjs", "console.log('standalone download');\n");
  return files;
}
