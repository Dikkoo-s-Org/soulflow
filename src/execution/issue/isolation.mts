import { gitSha1Pattern } from "../../connections/git/object-id.mts";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { scrubAuditText } from "../../audit/redaction.mts";
import { runtimeTimeout } from "../../config/runtime.mts";
import { IssueDeliveryFailed } from "../../delivery/execution-contracts.mts";
import { deliveryTestPath, type DeliveryValidation, type RepositoryJestCheck } from "../../delivery/validation.mts";
import { diagnoseIsolationFailure, fullCheckAssertionEvidence, readAssertionDiagnostics } from "../isolation-evidence.mts";
import { readEditableFile } from "../local-code-changes.mts";
import { readFocusedTests, readJestTests, readSkippedTests } from "./validation-output.mts";

const exec = promisify(execFile);
const runnerPath = "/souflow-issue-check.sh";
const diagnosticsPath = "/quality-diagnostics.mjs";

export function passingAcceptanceTests(output: string) {
  const lines = output.split(/\r?\n/);
  const names = lines.flatMap((line, index) => {
    const result = /^( *)ok \d+ - (.{1,240})$/.exec(line);
    if (!result) return [];
    const [, indent, name] = result;
    if (!name || !/\bAC-\d+\b/.test(name) || /\s+#\s*(?:SKIP|TODO)\b/i.test(name)
      || /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(name)) return [];
    // 套件和父测试的汇总行也可能显示 ok，即使子用例都跳过。只接受 Node TAP 的实际叶子用例回执。
    const childIndent = `${indent}    `;
    const previous = lines[index - 1];
    if (previous?.startsWith(childIndent) && /^1\.\.\d+$/.test(previous.slice(childIndent.length))) return [];
    const detail = `${indent}  `;
    if (lines[index + 1] !== `${detail}---` || !lines[index + 2]?.startsWith(`${detail}duration_ms: `)
      || lines[index + 3] !== `${detail}type: 'test'` || lines[index + 4] !== `${detail}...`) return [];
    return [scrubAuditText(name)];
  });
  return [...new Set(names)].slice(0, 48);
}

async function runIssueContainer(workspace: string, image: string, signal: AbortSignal, install: boolean,
  command: readonly string[], mounts: readonly string[] = []) {
  const name = `souflow-${randomUUID()}`;
  const cleanupTimeout = runtimeTimeout("SOULFLOW_DOCKER_CLEANUP_TIMEOUT_MS");
  const diagnostics = fileURLToPath(new URL("./quality-diagnostics.mjs", import.meta.url));
  // 安装只针对合并后的锁文件，补丁应用后的检查使用无网络、只读工作区。
  try {
    return await exec("docker", ["run", "--rm", "--name", name, "--pull=never", "--cap-drop=ALL",
      "--security-opt=no-new-privileges", "--pids-limit=256", "--tmpfs", "/tmp:exec",
      "--mount", `type=bind,source=${workspace},target=/workspace${install ? "" : ",readonly"}`,
      "--workdir", "/workspace", "-e", "npm_config_cache=/tmp/npm-cache",
      ...(!install ? ["--network=none", "--mount", `type=bind,source=${diagnostics},target=${diagnosticsPath},readonly`, ...mounts] : []),
      image, ...command], { maxBuffer: 2 * 1024 * 1024, signal });
  } finally { await exec("docker", ["rm", "-f", name], { timeout: cleanupTimeout }).catch(() => undefined); }
}

export function issueCheckFailure(error: unknown, install: boolean, deadline: AbortSignal, files: readonly string[] = []) {
  const isolation = diagnoseIsolationFailure(error, install, deadline, undefined, files);
  return new IssueDeliveryFailed({
    stage: install ? "dependencies" : "tests",
    reason: !install && isolation.outcome === "exit" ? "check-failed" : "unavailable",
    isolation,
  });
}

type AssertionCheck = { revision: string; approvedFiles: readonly string[] };

async function isolatedCheckOutput(workspace: string, image: string, timeoutMs: number, signal: AbortSignal, install: boolean,
  hardcoding: boolean, assertions?: AssertionCheck, approvedFiles = assertions?.approvedFiles,
  fullCheck?: { script: string }) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const runner = fileURLToPath(new URL("./isolated-issue-check.sh", import.meta.url));
  // 主机已在专项前核对固定提交与工作区脚本，沿用同一份识别结果。
  const standard = fullCheck ?? (assertions && !install ? await standardIssueTest(workspace, assertions.revision, deadline) : undefined);
  try {
    const { stdout } = await runIssueContainer(workspace, image, deadline, install,
      install ? ["npm", "ci", "--ignore-scripts"] : ["sh", runnerPath, ...(hardcoding ? ["--hardcoding"] : []),
        ...(standard ? ["--assertions"] : [])],
      ["--mount", `type=bind,source=${runner},target=${runnerPath},readonly`]);
    return stdout;
  } catch (error) {
    const failure = issueCheckFailure(error, install, deadline, approvedFiles);
    const isolation = failure.failure.isolation;
    const failed = error as { stdout?: unknown; stderr?: unknown; signal?: unknown } | null;
    const stdout = failed?.stdout;
    if (standard && !deadline.aborted && isolation?.step === "quality" && isolation.outcome === "exit" && isolation.exitCode === 1
      && !isolation.diagnostics?.length && !isolation.diagnosticsIncomplete && typeof stdout === "string") {
      const observed = observedNodeTestFailure(stdout, standard.script);
      if (!observed) throw failure;
      if (fullCheck) {
        if (failed?.signal != null) throw failure;
        const evidence = fullCheckAssertionEvidence(stdout, failed?.stderr, observed, approvedFiles ?? []);
        throw new IssueDeliveryFailed({ ...failure.failure, isolation: { ...isolation, ...evidence } });
      }
      if (!assertions || observed.cancelled || !observed.failed) throw failure;
      const reports = stdout.match(/^SOUFLOW_ASSERTIONS [^\r\n]*$/gm);
      const report = reports?.length === 1 && reports[0];
      const diagnostics = report && stdout.trimEnd().endsWith(report)
        && readAssertionDiagnostics(report.slice("SOUFLOW_ASSERTIONS ".length), assertions.approvedFiles);
      if (diagnostics) throw new IssueDeliveryFailed({ ...failure.failure, isolation: { ...isolation, diagnostics } });
    }
    throw failure;
  }
}

export async function isolatedIssueCheck(workspace: string, image: string, timeoutMs: number, signal: AbortSignal,
  install: boolean, hardcoding = false, assertions?: AssertionCheck, approvedFiles = assertions?.approvedFiles) {
  const output = await isolatedCheckOutput(workspace, image, timeoutMs, signal, install, hardcoding, assertions, approvedFiles);
  return install ? [] : passingAcceptanceTests(output);
}

export async function isolatedRepositoryJestCheck(workspace: string, options: {
  image: string; timeoutMs: number; signal: AbortSignal; revision: string; profile: RepositoryJestCheck;
}): Promise<{ passingTests: string[]; validation: DeliveryValidation }> {
  const { image, timeoutMs, signal, revision, profile } = options;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const dependencyWorkspace = await mkdtemp(join(tmpdir(), "souflow-jest-dependencies-"));
  let installing = true;
  try {
    if (!gitSha1Pattern.test(revision)) throw Error("缺少固定检查提交。");
    const root = await realpath(workspace);
    // 安装只挂载两份已经从固定提交核对过的材料，仓库源码不给安装进程写权限。
    for (const name of ["package.json", "package-lock.json"]) {
      const path = `${profile.packagePath}/${name}`;
      const options = { signal: deadline, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } };
      const { stdout: entry } = await exec("git", ["-C", workspace, "ls-tree", revision, "--", path], { ...options, encoding: "utf8" });
      const blob = /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry)?.[1];
      if (!blob) throw Error("固定提交缺少普通的专项包文件。");
      const { stdout } = await exec("git", ["-C", workspace, "cat-file", "blob", blob], { ...options, encoding: "buffer" });
      const localPath = join(root, path);
      if (await realpath(localPath) !== localPath) throw Error("专项验证的包文件不能是链接。");
      const file = await open(localPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size !== stdout.length || !stdout.equals(await file.readFile())) {
          throw Error("专项验证的包文件与固定提交不同。");
        }
      } finally { await file.close(); }
      await writeFile(join(dependencyWorkspace, name), stdout, { mode: 0o600 });
    }
    const path = `${profile.packagePath}/${profile.testFile}`;
    await readEditableFile(workspace, path);
    await runIssueContainer(dependencyWorkspace, image, deadline, true, ["npm", "ci", "--ignore-scripts"]);
    installing = false;
    const { stdout } = await runIssueContainer(join(workspace, profile.packagePath), image, deadline, false,
      ["node", "/node_modules/jest/bin/jest.js", "--config", '{"transform":{}}', "--no-cache", "--ci", "--json",
        "--runInBand", "--runTestsByPath", profile.testFile],
      ["--mount", `type=bind,source=${join(dependencyWorkspace, "node_modules")},target=/node_modules,readonly`]);
    const { names, skippedTotal } = readJestTests(stdout, profile.testFile);
    return { passingTests: [], validation: {
      commands: [{ step: "install", exitCode: 0 }, { step: "jest", exitCode: 0 }], testFiles: [path],
      passed: names.map(name => ({ path, name })), skipped: [], skippedTotal,
      repositoryJest: { ...profile, passed: names.length },
    } };
  } catch (error) {
    throw issueCheckFailure(error, installing, deadline);
  } finally {
    await rm(dependencyWorkspace, { recursive: true, force: true });
  }
}

async function standardIssueTest(workspace: string, revision: string, signal: AbortSignal) {
  if (!gitSha1Pattern.test(revision)) return;
  try {
    const { stdout } = await exec("git", ["-C", workspace, "show", `${revision}:package.json`],
      { maxBuffer: 64 * 1024, signal, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } });
    if ((await readEditableFile(workspace, "package.json")).content !== stdout) return;
    const { scripts } = JSON.parse(stdout) as { scripts?: Record<string, unknown> };
    if ((scripts?.check !== "npm run typecheck && npm run lint && npm test"
      && scripts?.check !== "npm run typecheck && npm run lint && npm run check:quality-regressions && npm test")
      || typeof scripts.test !== "string"
      || ["precheck", "postcheck", "pretest", "posttest"].some(name => Object.hasOwn(scripts, name))) return;
    // 只识别仓库使用的标准 Node 测试命令，将已识别参数直接传给 Node。
    const command = /^node (?:(--experimental-strip-types) )?--test (?:(--test-concurrency=2) )?(["'])(tests\/\*\*\/\*\.test\.mts)\3$/.exec(scripts.test);
    if (!command?.[4] || command[0] !== scripts.test) return;
    const [, stripTypes, concurrency, , glob] = command;
    return { script: scripts.test, node: ["node", ...(stripTypes ? [stripTypes] : []), "--test", ...(concurrency ? [concurrency] : [])], glob,
      hardcoding: scripts["check:hardcoding"] === "node scripts/check-hardcoding.mjs" };
  } catch { return; }
}

// 专项只消费同一次执行的完整报告；定位失败不会改变原隔离失败分类。
export function focusedIssueCheckFailure(error: unknown, deadline: AbortSignal, testFiles: readonly string[]) {
  const failure = issueCheckFailure(error, false, deadline, testFiles);
  const isolation = failure.failure.isolation;
  const failed = error as { code?: unknown; killed?: unknown; signal?: unknown; stdout?: unknown } | null;
  if (deadline.aborted || failed?.code !== 1 || failed.killed === true || failed.signal != null
    || isolation?.outcome !== "exit" || isolation.exitCode !== 1
    || isolation.diagnostics?.length || isolation.diagnosticsIncomplete || typeof failed.stdout !== "string") return failure;
  const diagnostics = readAssertionDiagnostics(failed.stdout, testFiles);
  return diagnostics ? new IssueDeliveryFailed({ ...failure.failure, isolation: { ...isolation, diagnostics } }) : failure;
}

export async function isolatedDeliveryCheck(workspace: string, image: string, timeoutMs: number, signal: AbortSignal,
  revision: string, changedFiles: readonly string[], legacyHardcoding = false,
  approvedFiles: readonly string[] = changedFiles): Promise<{ passingTests: string[]; validation?: DeliveryValidation }> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const standard = await standardIssueTest(workspace, revision, deadline);
  deadline.throwIfAborted();
  const commands: DeliveryValidation["commands"] = [{ step: "install", exitCode: 0 }];
  const testFiles = standard ? changedFiles.filter(path => deliveryTestPath.test(path)) : [];
  let focused: ReturnType<typeof readFocusedTests> = { passed: [] };
  if (standard && testFiles.length) {
    const reporter = fileURLToPath(new URL("./acceptance-reporter.mjs", import.meta.url));
    const reporterPath = "/souflow-acceptance-reporter.mjs";
    try {
      const { stdout } = await runIssueContainer(workspace, image, deadline, false,
        [...standard.node, `--test-reporter=${reporterPath}`, "--", ...testFiles],
        ["--mount", `type=bind,source=${reporter},target=${reporterPath},readonly`]);
      focused = readFocusedTests(stdout, testFiles);
      commands.push({ step: "focused", exitCode: 0 });
    } catch (error) {
      throw focusedIssueCheckFailure(error, deadline, testFiles);
    }
  }
  const hardcoding = !!standard?.hardcoding || legacyHardcoding;
  const output = await isolatedCheckOutput(workspace, image, timeoutMs, deadline, false, hardcoding, undefined, approvedFiles, standard);
  if (hardcoding) commands.push({ step: "hardcoding", exitCode: 0 });
  commands.push({ step: "check", exitCode: 0 });
  return { passingTests: [], validation: { commands, testFiles, ...focused, ...readSkippedTests(output),
    ...(testFiles.length && standard?.node.includes("--experimental-strip-types") ? { stripTypes: true } : {}) } };
}

function observedNodeTestFailure(stdout: string, script: string) {
  const output = stdout.replaceAll("\r\n", "\n");
  const banner = `\n> ${script}\n\nTAP version 13\n`;
  const start = output.indexOf(banner);
  if (start < 0) return false;
  // 先确认原检查已经进入测试并产生失败汇总，断言定位由专用 reporter 提取。
  const summary = /^1\.\.[1-9]\d*\n# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms \d+(?:\.\d+)?$/m;
  const tap = output.slice(start + banner.length);
  const match = summary.exec(tap);
  if (!match || (match[3] === "0" && match[4] === "0")) return false;
  const counts = match.slice(1).map(Number);
  const consistent = counts.every(Number.isSafeInteger) && counts[0] === counts.slice(1).reduce((a, b) => a + b, 0);
  return { afterSummary: tap.slice(match.index + match[0].length), consistent,
    failed: Number(match[3]), cancelled: Number(match[4]) };
}

export async function isolatedTestAssertionDiagnostics(workspace: string, image: string, timeoutMs: number,
  signal: AbortSignal, revision: string, approvedFiles: readonly string[]) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const standard = await standardIssueTest(workspace, revision, deadline);
  if (!standard || deadline.aborted) return;
  const argumentsForNode = [...standard.node, `--test-reporter=${diagnosticsPath}`, "--test-reporter-destination=stdout", standard.glob];
  try { await runIssueContainer(workspace, image, deadline, false, argumentsForNode); }
  catch (error) {
    const failed = error as { code?: unknown; killed?: unknown; stdout?: unknown } | null;
    if (deadline.aborted || failed?.code !== 1 || failed.killed || typeof failed.stdout !== "string") return;
    return readAssertionDiagnostics(failed.stdout, approvedFiles);
  }
}
