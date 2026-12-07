import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { scrubAuditText } from "../../audit/redaction.mts";
import { runtimeTimeout } from "../../config/runtime.mts";
import { IssueDeliveryFailed } from "../../delivery/execution-contracts.mts";
import { diagnoseIsolationFailure, readAssertionDiagnostics } from "../isolation-evidence.mts";
import { readEditableFile } from "../local-code-changes.mts";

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
  const diagnostics = fileURLToPath(new URL("../quality-diagnostics.mjs", import.meta.url));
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

export async function isolatedIssueCheck(workspace: string, image: string, timeoutMs: number, signal: AbortSignal, install: boolean, hardcoding = false) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const runner = fileURLToPath(new URL("../isolated-issue-check.sh", import.meta.url));
  try {
    const { stdout } = await runIssueContainer(workspace, image, deadline, install,
      install ? ["npm", "ci", "--ignore-scripts"] : ["sh", runnerPath, ...(hardcoding ? ["--hardcoding"] : [])],
      ["--mount", `type=bind,source=${runner},target=${runnerPath},readonly`]);
    return install ? [] : passingAcceptanceTests(stdout);
  } catch (error) {
    const isolation = diagnoseIsolationFailure(error, install, deadline);
    throw new IssueDeliveryFailed({ stage: install ? "dependencies" : "tests",
      reason: !install && isolation.outcome === "exit" ? "check-failed" : "unavailable", isolation });
  }
}

export async function isolatedTestAssertionDiagnostics(workspace: string, image: string, timeoutMs: number,
  signal: AbortSignal, revision: string, approvedFiles: readonly string[]) {
  if (!/^[a-f0-9]{40}$/.test(revision)) return;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  let argumentsForNode: string[];
  try {
    const { stdout } = await exec("git", ["-C", workspace, "show", `${revision}:package.json`],
      { maxBuffer: 64 * 1024, signal: deadline, env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" } });
    if ((await readEditableFile(workspace, "package.json")).content !== stdout) return;
    const { scripts } = JSON.parse(stdout) as { scripts?: Record<string, unknown> };
    if (scripts?.check !== "npm run typecheck && npm run lint && npm test" || typeof scripts.test !== "string"
      || ["precheck", "postcheck", "pretest", "posttest"].some(name => Object.hasOwn(scripts, name))) return;
    // 只识别仓库使用的标准 Node 测试命令，将已识别参数直接传给 Node。
    const command = /^node (?:(--experimental-strip-types) )?--test (["'])(tests\/\*\*\/\*\.test\.mts)\2$/.exec(scripts.test);
    if (!command?.[3] || command[0] !== scripts.test) return;
    argumentsForNode = ["node", ...(command[1] ? ["--experimental-strip-types"] : []), "--test",
      `--test-reporter=${diagnosticsPath}`, "--test-reporter-destination=stdout", command[3]];
  } catch { return; }
  try { await runIssueContainer(workspace, image, deadline, false, argumentsForNode); }
  catch (error) {
    const failed = error as { code?: unknown; killed?: unknown; stdout?: unknown } | null;
    if (deadline.aborted || failed?.code !== 1 || failed.killed || typeof failed.stdout !== "string") return;
    return readAssertionDiagnostics(failed.stdout, approvedFiles);
  }
}
