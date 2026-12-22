import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  startCodexCommandAttempt, startCodexQuestionAttempt, startCodexReadOnlyTask, startCodexWorkspaceTask, startPublicLookup,
} from "../../src/execution/codex/attempt.mts";
import { researchExperienceInput } from "../../src/workbench/frozen-planning-sources.mts";

async function fresh(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "souflow-context-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("[AC-1] [Issue #631] 每种线程都显式关闭个人记忆读取、生成和导入", async t => {
  const workspace = await fresh(t);
  const file = join(workspace, "thread.json");
  const command = [process.execPath, "--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    import { writeFileSync } from "node:fs";
    const send = value => console.log(JSON.stringify(value));
    for await (const line of createInterface({ input: process.stdin })) {
      const { method, id, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: {} });
      if (method === "config/read") send({ id, result: { config: { features: { memories: true } } } });
      if (method === "configRequirements/read") send({ id, result: { requirements: null } });
      if (method === "thread/start") {
        writeFileSync(process.argv[1], JSON.stringify(params), { flag: "wx" });
        send({ id, result: { thread: { id: "t" }, model: params.model ?? "fixture" } });
      }
      if (method === "turn/start") {
        send({ id, result: { turn: { id: "r" } } });
        send({ method: "turn/completed", params: { threadId: "t", turn: { id: "r", status: "completed" } } });
      }
    }
  `, file] as const;
  const options = { workspace, command, model: "fixture", onEvent() {}, prompt: "测试" };
  for (const start of [
    () => startCodexCommandAttempt(options),
    () => startCodexQuestionAttempt(options),
    () => startCodexReadOnlyTask(options),
    () => startCodexReadOnlyTask({ ...options, untrustedContext: "review" }),
    () => startCodexWorkspaceTask(options, async () => "ok"),
    () => startPublicLookup("公开问题", () => {}, command),
  ]) {
    const attempt = start();
    t.after(attempt.close);
    assert.equal(await attempt.finished, "completed");
    const request = JSON.parse(await readFile(file, "utf8"));
    await rm(file);
    assert.equal(request.config?.features?.memories, false, request.sandbox);
    assert.equal(request.config.features.external_agent_memory_import, false);
    assert.equal(request.config.memories.use_memories, false);
    assert.equal(request.config.memories.generate_memories, false);
    if (request.baseInstructions) assert.equal(request.config.web_search, "live");
    else assert.match(request.developerInstructions, /企业知识库/);
  }
});

test("[AC-2][AC-3] [Issue #631] 本地模型端只收到本轮交接的企业资料，个人记忆不随阶段或检索结果恢复", {
  skip: process.env.SOULFLOW_TEST_NATIVE_CODEX !== "1" && "需设置 SOULFLOW_TEST_NATIVE_CODEX=1",
  timeout: 30_000,
}, async t => {
  const root = await fresh(t);
  const workspace = join(root, "project");
  const home = join(root, "home");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(join(home, "memories"), { recursive: true });
  const personal = "PERSONAL_NOTE_631";
  const experience = "ENTERPRISE_EVIDENCE_631";
  await writeFile(join(home, "memories", "memory_summary.md"), personal);
  await writeFile(join(home, "config.toml"), "[features]\nmemories = true\n");
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
  });

  // 使用独立的本机假模型，确认最终请求。拒绝后不产生任何模型工具调用。
  const requests: string[] = [];
  const provider = createServer(async (req, res) => {
    if (req.url !== "/v1/responses") return res.writeHead(404).end();
    let input = "";
    req.setEncoding("utf8");
    for await (const part of req) input += part;
    requests.push(input);
    res.writeHead(400, { "Content-Type": "application/json" }).end('{"error":{"message":"fixture stopped"}}');
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  t.after(() => { provider.close(); });
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const command = [
    "codex", "--disable", "apps", "--disable", "plugins", "--disable", "hooks",
    "-c", 'model_provider="souflow_fixture"',
    "-c", `model_providers.souflow_fixture={name="fixture",base_url="http://127.0.0.1:${address.port}/v1",requires_openai_auth=false,request_max_retries=0,stream_max_retries=0}`,
    "app-server", "--stdio",
  ] as const;
  const repo = "fixture/project";
  const path = "src/public.mts";
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${repo}.git`);
  await writeFile(join(workspace, path), `export const marker = "${experience}";\n`);
  git("add", path);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "public");
  const revision = git("rev-parse", "HEAD");
  const permission = { id: "entry", version: 3, path, revision, repositoryId: "17" };
  t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL) => new URL(String(url)).pathname === `/repos/${repo}`
    ? Response.json({ private: false, visibility: "public", id: 17, full_name: repo, default_branch: "trunk" })
    : Response.json({ object: { type: "commit", sha: revision } }));
  const options = { workspace, model: "gpt-6.1-sol", command, prompt: `检查 ${path}`, onEvent() {} };
  const excerpt = async (_signal: AbortSignal, send: (text: string) => void) => send("APPROVED_EXCERPT_633");
  const research = (active: boolean) => startCodexQuestionAttempt({ ...options, excerpt,
    lateUntrustedContext: (base, signal, send) => researchExperienceInput(workspace, {
      repo, recommendResearchPaths: async () => [permission],
      async sendCurrent(_, handoff) { await handoff(() => active ? [permission] : []); },
    }, {
      prompt: options.prompt, project: { plan: { status: "unconfigured" },
        github: { status: "read", repo }, repository: { revision, commits: [] } },
    }, base, signal, send),
  });
  const modes = {
    command: () => startCodexCommandAttempt({ ...options, excerpt }),
    planning: () => startCodexQuestionAttempt({ ...options, excerpt, lateContextPurpose: "planning",
      lateUntrustedContext: async () => {}, outputSchema: { type: "object", properties: {}, additionalProperties: false } }),
    lookup: () => startPublicLookup("公开取证", () => {}, command),
    local: () => startCodexReadOnlyTask({ ...options, excerpt }),
    research: () => research(true),
    revoked: () => research(false),
    unavailable: () => startCodexQuestionAttempt({ ...options, lateUntrustedContext: async () => { throw Error("offline"); } }),
    review: () => startCodexReadOnlyTask(options),
    device: () => startCodexWorkspaceTask({ ...options, excerpt, untrustedContext: JSON.stringify({
      regressionCheck: { previouslyChangedFiles: ["src/paired.mts"] },
    }) }, async () => "ok"),
  };
  for (const [mode, start] of Object.entries(modes)) {
    const task = start();
    t.after(task.close);
    assert.equal(await task.finished, "failed");
    assert.equal(requests.length, 1, mode);
    const request = requests.pop();
    assert.ok(request);
    assert.ok(request.includes(mode === "lookup" ? "公开取证" : options.prompt), mode);
    assert.equal(request.includes("APPROVED_EXCERPT_633"), ["planning", "revoked", "device", "local"].includes(mode), mode);
    assert.equal(request.includes("planningSourceUse"), false, mode);
    assert.equal(request.includes(personal), false, mode);
    assert.equal(request.includes("memories/MEMORY.md"), false, mode);
    assert.equal(request.includes(experience), mode === "research", mode);
    assert.equal(request.includes("src/paired.mts"), mode === "device", mode);
    assert.equal(request.includes("workspace_shell"), mode === "device", mode);
  }
});
