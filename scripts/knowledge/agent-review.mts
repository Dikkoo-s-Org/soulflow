import { execFileSync } from "node:child_process";
import { delegatedReview } from "../../src/knowledge/config.mts";
import { parseCommand } from "../../src/knowledge/entries.mts";
import { localGitTimeoutMs, workbenchLoopback } from "../../src/config/runtime.mts";

function local(key: string) {
  return execFileSync("git", ["config", "--local", "--no-includes", "--get-all", key],
    { encoding: "utf8", timeout: localGitTimeoutMs(), stdio: ["ignore", "pipe", "ignore"] }).trim();
}

async function run(args: string[]) {
  const repo = local("souflow.knowledgeReviewRepo").toLowerCase();
  const port = local("souflow.knowledgePort");
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !await delegatedReview(process.cwd(), repo)) {
    throw Error();
  }
  const [decision, id, raw, reason] = args;
  const command = args.length === 0 ? { action: "agent-queue" }
    : args.length === 4 && raw && /^[1-9]\d*$/.test(raw)
      ? parseCommand({ action: "agent-review", decision, id, version: Number(raw), reason }) : undefined;
  if (!command) throw Error();
  const origin = `http://${workbenchLoopback}:${Number(port)}`;
  const response = await fetch(origin + "/api/knowledge", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ repo, ...command }),
  });
  if (!response.ok) {
    console.error("代审请求未完成，HTTP %d。请重新核对委托与当前版本。", response.status);
    process.exitCode = 1;
    return;
  }
  const result = await response.json();
  if (result.repo !== repo) throw Error();
  // 只输出索引或回执，不能把正文和来源带到命令日志。
  if (command.action === "agent-queue") {
    console.log(JSON.stringify(result.items.map(({ id, version, available }: {
      id: string; version: number; available: boolean;
    }) => ({ id, version, available }))));
  } else {
    const { id, version, status, author } = result.entry;
    console.log(JSON.stringify({ id, version, status, author }));
  }
}

run(process.argv.slice(2)).catch(() => {
  console.error("请核对本仓库的本机委托、端口和参数。结果不明时先回读历史，不要重复代审。");
  process.exitCode = 1;
});
