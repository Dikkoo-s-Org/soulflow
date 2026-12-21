import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { scrubAuditText } from "../../audit/redaction.mts";
import { codeEditFileHardLimit, runtimeTimeout } from "../../config/runtime.mts";
import { deliveryPath, readEditableFile, type readEditableFiles } from "../local-code-changes.mts";
import type { CodeWork } from "./protocol.mts";

const exec = promisify(execFile);
type Sources = Awaited<ReturnType<typeof readEditableFiles>>;

export function nativeEnabled(work: Pick<CodeWork, "repo" | "issue" | "revision">, env = process.env) {
  // 设备所有者明确允许读取指定公开源码。工单正文与模型输出无权开启命令执行。
  return env.SOULFLOW_NATIVE_CODEX_TARGET === `${work.repo}#${work.issue}@${work.revision}`;
}

export async function openNativeWorkspace(target: string, workspace: string, image: string, sources: Sources) {
  const root = await realpath(workspace);
  const scratch = await realpath(await mkdtemp(join(target, "native-")));
  if ([root, scratch].some(path => /[,"\r\n]/.test(path)) || !image || image.startsWith("-")) {
    throw Error("隔离工作区参数无效。");
  }
  const mounts = ["--mount", `type=bind,source=${root},target=/workspace,readonly`];
  for (const [path, source] of sources) {
    if (!deliveryPath.test(path)) throw Error("设备编辑路径无效。");
    const file = join(scratch, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, source.content, { flag: "wx", mode: 0o600 });
    mounts.push("--mount", `type=bind,source=${file},target=/workspace/${path}`);
  }
  const uid = process.getuid?.() || 65534;
  const cleanup = runtimeTimeout("SOULFLOW_DOCKER_CLEANUP_TIMEOUT_MS");
  // 不给模型宿主终端。每条命令在新容器运行，不保留后台进程、临时文件或修改过的工具。
  async function run(command: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const name = `souflow-native-${randomUUID()}`;
    const args = ["run", "--rm", "--name", name, "--pull=never", "--network=none", "--read-only",
      "--user", String(uid), "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=128",
      "--memory=2g", "--cpus=2", "--ulimit", `fsize=${codeEditFileHardLimit}`,
      "--tmpfs", "/tmp:exec,size=128m", "--tmpfs", "/workspace/.git:ro,size=1m", "--workdir", "/workspace",
      "-e", "HOME=/tmp", "-e", "npm_config_cache=/tmp/npm-cache", ...mounts, "--entrypoint", "/bin/sh", image, "-c", command];
    try {
      const { stdout, stderr } = await exec("docker", args, { signal, maxBuffer: 512 * 1024 });
      return feedback(0, stdout, stderr);
    } catch (error) {
      const failed = error as { code?: number | string; stdout?: string; stderr?: string };
      if (signal.aborted || typeof failed.code !== "number" || failed.code === 125) {
        await exec("docker", ["rm", "-f", name], { timeout: cleanup }).catch(() => undefined);
        throw Error("隔离命令中断，未接受工作区变更。");
      }
      return feedback(failed.code, failed.stdout ?? "", failed.stderr ?? "");
    }
  }
  async function proposal() {
    // 只有进程结束后读取的真实副本可以进入原补丁验证链，不接受模型自报的文件或测试结果。
    const edits = [];
    for (const [path, source] of sources) {
      const { content } = await readEditableFile(scratch, path);
      if (source.content !== content) edits.push({ path, before: source.content, after: content });
    }
    return JSON.stringify({ report: "原生 Codex 隔离工作区变更，测试结果以独立检查为准。", edits });
  }
  return { run, proposal };
}

function feedback(exit: number, stdout: string, stderr: string) {
  const text = scrubAuditText(stdout + (stderr ? `\n${stderr}` : ""));
  const excerpt = text.length > 16000 ? `${text.slice(0, 8000)}\n…输出中段已省略…\n${text.slice(-8000)}` : text;
  return `exit=${exit}\n${excerpt}`;
}
