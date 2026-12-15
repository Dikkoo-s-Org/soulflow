import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import postgres from "postgres";
import { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { runtimeTimeout } from "../../../src/config/runtime.mts";

export async function withLab<T>(run: (sql: postgres.Sql, repo: string, other: string) => Promise<T>) {
  // 不接受现有工作台或数据库地址。数据库随一次试验销毁，宿主进程不设置知识库环境变量。
  const name = `souflow-replay-${randomUUID()}`;
  const password = randomBytes(24).toString("hex");
  const docker = (...args: string[]) => execFileSync("docker", args, {
    env: { ...process.env, POSTGRES_PASSWORD: password }, encoding: "utf8", timeout: runtimeTimeout("SOULFLOW_DOCKER_CLEANUP_TIMEOUT_MS"),
  }).trim();
  const root = mkdtempSync(join(tmpdir(), "souflow-replay-"));
  const servers = [];
  let sql: postgres.Sql | undefined;
  let container: string | undefined;
  try {
    container = docker("run", "--pull=never", "--rm", "-d", "--name", name, "--tmpfs", "/var/lib/postgresql:rw",
      "-e", "POSTGRES_PASSWORD", "-e", "POSTGRES_DB=souflow_knowledge", "-p", "127.0.0.1::5432", "pgvector/pgvector:pg18");
    const host = docker("port", container, "5432/tcp");
    if (!/^127\.0\.0\.1:\d+$/.test(host)) throw Error("无法确定临时库端口");
    for (let i = 0; ; i++) {
      try { docker("exec", container, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"); break; }
      catch (error) { if (i >= 50) throw error; await delay(200); }
    }
    const uri = new URL(`postgres://${host}/souflow_knowledge`);
    uri.username = "postgres";
    uri.password = password;
    sql = postgres(uri.href, { max: 1 });
    await sql`CREATE EXTENSION vector`;
    await sql.file(new URL("../setup.sql", import.meta.url));
    const origins = [];
    for (const project of ["target", "other"]) {
      const workspace = join(root, project);
      const githubRepo = `fixture/${project}`;
      execFileSync("git", ["init", "-q", workspace]);
      execFileSync("git", ["-C", workspace, "remote", "add", "origin", `https://github.com/${githubRepo}.git`]);
      const server = createWorkbenchServer(undefined, [workspace], undefined, {
        knowledgeDatabase: uri.href, project: { githubRepo },
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      servers.push(server);
      const address = server.address();
      if (!address || typeof address === "string") throw Error("获取隔离工作台地址失败");
      origins.push(`http://${address.address}:${address.port}`);
    }
    const [target, other] = origins;
    if (!target || !other) throw Error("缺少对照仓库");
    return await run(sql, target, other);
  } finally {
    try {
      await Promise.all(servers.map(async server => {
        const closed = once(server, "workbenchClosed");
        server.close();
        await closed;
      }));
      await sql?.end();
    } finally {
      if (container) docker("stop", container);
      rmSync(root, { recursive: true, force: true });
    }
  }
}
