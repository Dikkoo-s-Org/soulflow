import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { scrubAuditText } from "../../audit/redaction.mts";
import { codeEditFileHardLimit, runtimeTimeout } from "../../config/runtime.mts";
import { deliveryPath, readEditableFile, type readEditableFiles } from "../local-code-changes.mts";
import type { CodeWork } from "./protocol.mts";
import { offlineContainerArgs } from "../offline-container.mts";

const exec = promisify(execFile);
type Sources = Awaited<ReturnType<typeof readEditableFiles>>;

export function nativeEnabled(work: Pick<CodeWork, "repo" | "issue" | "revision">, env = process.env) {
  // 设备所有者明确允许读取指定公开源码。工单正文与模型输出无权开启命令执行。
  const target = `${work.repo}#${work.issue}@${work.revision}`;
  return env.SOULFLOW_NATIVE_CODEX_TARGET?.split(",").includes(target) ?? false;
}

export async function openNativeWorkspace(target: string, workspace: string, image: string, sources: Sources) {
  const uid = process.getuid?.();
  if (!uid) throw Error("原生开发需要非 root 用户运行设备。");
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
  const cleanup = runtimeTimeout("SOULFLOW_DOCKER_CLEANUP_TIMEOUT_MS");
  // 不给模型宿主终端。每条命令在新容器运行，不保留后台进程、临时文件或修改过的工具。
  async function run(command: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const name = `souflow-native-${randomUUID()}`;
    const args = ["create", "--rm", "--name", name, "--pull=never", ...offlineContainerArgs, "--read-only",
      "--user", String(uid), "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=128",
      "--memory=2g", "--cpus=2", "--ulimit", `fsize=${codeEditFileHardLimit}`,
      "--tmpfs", "/tmp:exec,size=128m", "--tmpfs", "/workspace/.git:ro,size=1m", "--workdir", "/workspace",
      "-e", "HOME=/tmp", "-e", "npm_config_cache=/tmp/npm-cache", ...mounts, "--entrypoint", "/bin/sh", image, "-c", command];
    try {
      // 创建期间还没有用户进程。等容器注册完再响应取消，避免清理先于创建、迟到的命令仍会启动。
      await exec("docker", args, { timeout: cleanup }).catch(() => { throw Error("无法创建隔离容器。"); });
      signal.throwIfAborted();
      const { stdout, stderr } = await exec("docker", ["start", "-a", name], { signal, maxBuffer: 512 * 1024 });
      return feedback(0, stdout, stderr);
    } catch (error) {
      const failed = error as { code?: number | string; stdout?: string; stderr?: string };
      // start -a 的非零状态也可能来自连接中断，先确认命令不能再改写副本。
      const finished = typeof failed.code === "number" && failed.code !== 125 && !signal.aborted
        && await exec("docker", ["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.State}}"], { timeout: cleanup })
          .then(({ stdout }) => ["", "exited", "removing"].includes(stdout.trim()), () => false);
      if (typeof failed.code !== "number" || !finished || signal.aborted) {
        await exec("docker", ["rm", "-f", name], { timeout: cleanup }).catch(async () => {
          const { stdout } = await exec("docker", ["ps", "-aq", "--filter", `name=^/${name}$`], { timeout: cleanup });
          if (stdout.trim()) throw Error("隔离容器清理失败，请检查设备。");
        });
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
