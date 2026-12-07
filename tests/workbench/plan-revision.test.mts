import assert from "node:assert/strict";
import { execFileSync, } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { currentDevelopmentPlan, } from "../../src/planning/conversation/flow.mts";
import { createPlanRevision } from "../../src/workbench/plan-revision.mts";
import { qualityReviewOutput, validation } from "../fixtures/planning-quality.mts";
import { type Snapshot, start, withAuditWriteBlocked } from "../fixtures/workbench/demo.mts";

test("复核拦截后只有原发起者能在同一对话重规划，旧批次无法启动", { timeout: 10000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-replan-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const file = "docs/guide.md";
  await mkdir(join(repo, "docs"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  async function revision(text: string) {
    await writeFile(join(repo, file), text);
    git("add", file);
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", text);
    return git("rev-parse", "HEAD").toString().trim();
  }
  const oldBase = await revision("旧指引");
  const keys = { implementer: "a".repeat(32), reviewer: "b".repeat(32), second: "c".repeat(32) };
  const credential = (actor: keyof typeof keys) => `Basic ${Buffer.from(`${actor}:${keys[actor]}`).toString("base64")}`;
  const terminal = { finished: Promise.resolve("completed" as const), close() {}, answerQuestions: () => false };
  const server = await start(t, [repo, options => ({ ...terminal,
    output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, `正文 ${field}`]))),
  })], { members: { implementer: keys.implementer, reviewer: keys.reviewer, additionalImplementers: { second: keys.second } },
    project: { planPath: file }, dispatchAdapters: {
      split: () => ({ ...terminal, output: () => JSON.stringify({ tickets: [{ id: "T1", title: "修改指引", instructions: "补齐测试",
        criteria: ["AC-1"], dependsOn: [], sources: [], editPaths: [file], validation }] }) }),
      execute: () => assert.fail("旧批次不得启动"),
    }, async qualityReviewer(packet) {
      return JSON.stringify({ ...qualityReviewOutput(packet), scope: { status: "block", summary: "缺少前置登录入口",
        evidence: [{ ref: "request", quote: "更新使用指引" }] } });
    },
  }, join(repo, "audit.sqlite"));
  const post = (actor: keyof typeof keys, path: string, body?: object) => server.post(path, body, server.url, credential(actor));
  const read = (actor: keyof typeof keys = "implementer") => server.read(credential(actor));
  async function waitFor<T>(find: (snapshot: Snapshot) => T | undefined): Promise<T> {
    for (let index = 0; index < 100; index++) {
      const value = find(await read());
      if (value !== undefined) return value;
      await delay(20);
    }
    throw Error("等待重规划超时");
  }
  assert.equal((await post("implementer", "/api/workflows", { prompt: "更新使用指引" })).status, 200);
  const flow = await waitFor(state => state.flows.find(item => item.status === "ready"));
  assert.equal(flow.requestedBy, "implementer");
  assert.equal(flow.project?.repository?.revision, oldBase);
  const entry = `/api/workflows/${flow.id}`;
  assert.equal((await post("implementer", `${entry}/local-dispatch/prepare`, { kind: "code" })).status, 200);
  const run = await waitFor(state => state.dispatches.find(item => item.status === "failed"));
  async function checkMonitorHistory() {
    const response = await fetch(`${server.url}/api/dispatch-status`, { headers: { authorization: credential("implementer") } });
    assert.equal(response.status, 200);
    const status = await response.json() as { waiting: { batchId: string }[]; jobs: {
      batchId: string; ticketId: string; planVersion: number; status: string; blockedByBatch?: boolean; waitingOn: string[];
    }[] };
    assert.equal(status.waiting.some(job => job.batchId === run.id), false);
    const history = status.jobs.find(job => job.batchId === run.id && job.ticketId === "T1");
    assert.ok(history);
    assert.equal(history.status, "blocked");
    assert.equal(history.blockedByBatch, true);
    assert.equal(history.planVersion, 1);
    assert.deepEqual(history.waitingOn, []);
  }
  await checkMonitorHistory();
  assert.equal((await read()).flows[0]?.canReplan, true);
  assert.equal((await read("second")).flows[0]?.canReplan, undefined);
  assert.equal((await post("second", `${entry}/replan`)).status, 409);
  assert.equal((await read("reviewer")).flows[0]?.canReplan, undefined);
  assert.equal((await post("reviewer", `${entry}/replan`)).status, 403);

  await t.test("批次锁定、已提交或已验收时跳过候选复核", () => {
    for (const [githubLocked, localRunning, decision, expectedReads] of [
      [false, false, "returned", 1],
      [true, false, undefined, 0],
      [false, true, undefined, 0],
      [false, false, "submitted", 0],
      [false, false, "accepted", 0],
    ] as const) {
      let reads = 0;
      const planRevision = createPlanRevision({
        flows: { list: () => [flow], reviseDocument: () => assert.fail("资格判断不应保存修订") },
        dispatch: { list: () => [], isRunning: () => localRunning },
        acceptance: { decision: () => decision },
        issuePlanning: {
          locks: () => githubLocked,
          replanFeedback: () => {
            reads++;
            return undefined;
          },
        },
        replanEnabled: true,
        record: () => true,
      });
      assert.equal(planRevision.replanFeedback(flow, "implementer"), undefined);
      assert.equal(reads, expectedReads);
    }
  });

  const newBase = await revision("已有登录证据");
  assert.equal((await post("implementer", `${entry}/replan`)).status, 200);
  const updated = await waitFor(state => state.flows.find(item => item.status === "ready" && currentDevelopmentPlan(item)?.version === 2));
  assert.equal(updated.id, flow.id);
  assert.equal(updated.project?.repository?.revision, newBase);
  assert.equal(updated.replan?.batchId, run.id);
  assert.equal(updated.canReplan, undefined);
  assert.equal((await post("implementer", `${entry}/replan`)).status, 409);
  await checkMonitorHistory();
  assert.equal((await post("implementer", `${entry}/local-dispatch/start`, { id: run.id })).status, 409);
});

test("two authenticated members return a code delivery and accept only the revised batch", { timeout: 10000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-member-workbench-"));
  const runDirectories = new Set<string>();
  t.after(async () => {
    await Promise.all([...runDirectories, repo].map(path => rm(path, { recursive: true, force: true })));
  });
  const file = "docs/guide.md";
  const auditPath = join(repo, "audit.sqlite");
  await mkdir(join(repo, "docs"));
  await writeFile(join(repo, file), "草稿\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("add", "docs");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const terminal = { finished: Promise.resolve("completed" as const), close() {}, answerQuestions: () => false };
  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32) };
  const credential = (member: keyof typeof members) => `Basic ${Buffer.from(`${member}:${members[member]}`).toString("base64")}`;
  const launch = () => start(t, [repo, options => ({
    ...terminal,
    output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, `示例${field}`]))),
  })], { members, dispatchAdapters: {
    split(options) {
      const revised = options.prompt.includes("补齐验收步骤");
      return { ...terminal, output: () => JSON.stringify({ tickets: [{
        id: "T1", title: "编写指引", instructions: revised ? "修改后交付" : "提交初稿",
        criteria: ["AC-1"], dependsOn: [], sources: [], editPaths: [file], validation,
      }] }) };
    },
    execute(options) {
      runDirectories.add(join(options.workspace, "..", ".."));
      return { ...terminal, output: () => JSON.stringify({ report: "交付指引",
        edits: [{ path: file, before: "草稿", after: options.prompt.includes("修改后交付") ? "带验收步骤的指引" : "初稿" }],
      }) };
    },
  } }, auditPath);
  let server = await launch();
  const write = async (actor: keyof typeof members, path: string, payload?: object) => (await server.post(path, payload, server.url, credential(actor))).status;
  async function waitFor<T>(find: (snapshot: Snapshot) => T | undefined): Promise<T> {
    for (let index = 0; index < 100; index++) {
      const value = find(await server.read(credential("reviewer")));
      if (value !== undefined) return value;
      await delay(20);
    }
    throw Error("等待批次状态超时");
  }
  const noIdentity = await fetch(server.url);
  assert.equal(noIdentity.status, 401);
  assert.match(noIdentity.headers.get("www-authenticate") ?? "", /^Basic /);
  assert.equal((await fetch(`${server.url}/api/decisions`)).status, 401);
  assert.equal((await fetch(`${server.url}/api/audit`)).status, 401);
  assert.equal((await fetch(`${server.url}/api/dispatch-status`)).status, 401);
  for (const actor of ["implementer", "reviewer"] as const) {
    const monitor = await fetch(`${server.url}/api/dispatch-status`, { headers: { authorization: credential(actor) } });
    assert.equal(monitor.status, 200);
  }
  assert.equal((await server.post("/api/workflows", { prompt: "跳过登录" })).status, 401);
  assert.equal((await server.post("/api/workflows", { prompt: "交换密钥" }, server.url,
    `Basic ${Buffer.from(`implementer:${members.reviewer}`).toString("base64")}`)).status, 401);
  assert.equal(await write("reviewer", "/api/workflows", { prompt: "越权创建" }), 403);
  assert.equal(await write("implementer", "/api/workflows", { prompt: "更新使用指引" }), 200);
  const flow = await waitFor(snapshot => snapshot.flows.find(item => item.status === "ready"));
  const dispatch = `/api/workflows/${flow.id}/local-dispatch`;
  const revise = `/api/workflows/${flow.id}/plan/revise`;
  const note = { note: "已核对交付" };
  assert.equal(await write("reviewer", `${dispatch}/prepare`, { kind: "code" }), 403);
  assert.equal(await write("reviewer", revise, { version: 1, text: "越权改写" }), 403);
  async function finish(version: number) {
    assert.equal(await write("implementer", `${dispatch}/prepare`, { kind: "code" }), 200);
    const ready = await waitFor(snapshot => snapshot.dispatches.find(run => run.plan.version === version && run.status === "ready"));
    assert.equal(await write("implementer", `${dispatch}/start`, { id: ready.id }), 200);
    return waitFor(snapshot => snapshot.dispatches.find(run => run.id === ready.id && run.status === "finished"));
  }
  const first = await finish(1);
  const old = `/api/acceptance/${first.id}`;
  assert.equal(await write("reviewer", `${old}/submit`, note), 403);
  assert.equal(await write("reviewer", `${old}/accept`, note), 409);
  assert.equal(await write("implementer", `${old}/submit`, { note: " " }), 422);
  const firstSubmit = await Promise.all([write("implementer", `${old}/submit`, note), write("implementer", `${old}/submit`, note)]);
  assert.deepEqual(firstSubmit.sort(), [200, 409]);
  assert.equal(await write("implementer", `${old}/return`, note), 403);
  assert.equal(await write("implementer", `${old}/accept`, note), 403);
  assert.equal(await write("implementer", revise, { version: 1, text: "试图换掉待验收版本" }), 409);
  assert.equal(await write("reviewer", `${old}/return`, { note: "补齐验收步骤" }), 200);
  assert.equal(await write("reviewer", `${old}/accept`, note), 409);
  assert.equal(await write("implementer", `${old}/submit`, note), 409);
  assert.equal(await write("implementer", `${dispatch}/prepare`, { kind: "report" }), 409);
  assert.equal(await write("implementer", `${dispatch}/start`, { id: first.id }), 409);
  assert.equal(await write("implementer", revise, { version: 1, text: "补齐验收步骤" }), 200);
  assert.equal(await write("implementer", `${dispatch}/start`, { id: first.id }), 409);
  const second = await finish(2);
  const next = `/api/acceptance/${second.id}`;
  assert.notEqual(first.jobs[0]?.artifact?.patchSha256, second.jobs[0]?.artifact?.patchSha256);
  assert.equal(await write("implementer", `${next}/submit`, note), 200);
  await server.close();
  server = await launch();
  const restored = await waitFor(snapshot => snapshot.dispatches.find(run => run.id === second.id));
  assert.deepEqual(restored.acceptance?.map(receipt => [receipt.actor.id, receipt.decision]), [["implementer", "submitted"]]);
  assert.equal(await write("implementer", `${next}/accept`, note), 403);
  const patch = second.jobs[0]?.patchPath;
  assert.ok(patch);
  const originalPatch = await readFile(patch);
  await writeFile(patch, "被替换的文件");
  assert.equal(await write("reviewer", `${next}/accept`, note), 409);
  await writeFile(patch, originalPatch);
  await withAuditWriteBlocked(auditPath, async () => {
    assert.equal(await write("reviewer", `${next}/accept`, note), 503);
    const stuck = await waitFor(snapshot => snapshot.dispatches.find(run => run.id === second.id));
    assert.deepEqual(stuck.acceptance?.map(receipt => receipt.decision), ["submitted"]);
  });
  assert.equal(await write("reviewer", `${next}/accept`, note), 200);
  assert.equal(await write("reviewer", `${next}/return`, note), 409);
  assert.equal(await write("implementer", revise, { version: 2, text: "试图换掉已验收版本" }), 409);
  const audit = await (await fetch(`${server.url}/api/audit`, { headers: { authorization: credential("reviewer") } })).json();
  assert.deepEqual(audit.recent.filter((event: { kind: string }) => event.kind === "acceptance.decided")
    .map((event: { subject: string; details: { decision: string; actor: { id: string } } }) => [event.subject, event.details.decision, event.details.actor.id]),
  [[second.id, "accepted", "reviewer"], [second.id, "submitted", "implementer"],
    [first.id, "returned", "reviewer"], [first.id, "submitted", "implementer"]]);
  assert.doesNotMatch(JSON.stringify(audit), new RegExp(`${members.implementer}|${members.reviewer}`));
});

test("两名成员不能覆盖同版 PRD，旧开发计划不可派发，改版关系可在重启后回读", async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-document-revision-"));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const file = "docs/guide.md";
  await mkdir(join(repo, "docs"));
  await writeFile(join(repo, file), "设备接入说明\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("add", file);
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const credentials = { implementer: "a".repeat(32), reviewer: "b".repeat(32), second: "c".repeat(32) };
  const auth = (actor: keyof typeof credentials) => `Basic ${Buffer.from(`${actor}:${credentials[actor]}`).toString("base64")}`;
  const terminal = { finished: Promise.resolve("completed" as const), close() {}, answerQuestions: () => false };
  const launch = () => start(t, [repo, options => ({ ...terminal,
    output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[])
      .map(field => [field, `原版 ${field}`]))),
  })], { members: { implementer: credentials.implementer, reviewer: credentials.reviewer,
    additionalImplementers: { second: credentials.second } }, dispatchAdapters: {
    split: () => ({ ...terminal, output: () => JSON.stringify({ tickets: [{
      id: "T1", title: "核验接入说明", instructions: "核对引导内容", criteria: ["AC-1"], dependsOn: [], sources: [file],
    }] }) }),
    execute: () => assert.fail("旧批次不得启动"),
  } }, join(repo, "audit.sqlite"));
  let server = await launch();
  const send = (actor: keyof typeof credentials, path: string, body: object) => server.post(path, body, server.url, auth(actor));
  const read = async () => (await server.read(auth("implementer"))).flows[0];
  assert.equal((await send("implementer", "/api/workflows", { prompt: "新增设备绑定" })).status, 200);
  let flow = await read();
  for (let index = 0; flow?.status !== "ready" && index < 100; index++) {
    await delay(20);
    flow = await read();
  }
  assert.equal(flow?.status, "ready");
  const entry = `/api/workflows/${flow.id}`;
  const prdPath = `${entry}/prd/revise`;
  const planPath = `${entry}/plan/revise`;
  const originalPlan = currentDevelopmentPlan(flow);
  const originalPrd = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "prd");
  assert.ok(originalPlan && originalPrd);
  const dispatchPath = `${entry}/local-dispatch`;
  assert.equal((await send("implementer", `${dispatchPath}/prepare`, { kind: "report" })).status, 200);
  let batch = (await server.read(auth("implementer"))).dispatches[0];
  for (let index = 0; batch?.status === "preparing" && index < 100; index++) {
    await delay(20);
    batch = (await server.read(auth("implementer"))).dispatches[0];
  }
  assert.equal(batch?.status, "ready");
  assert.equal((await send("reviewer", prdPath, { version: 1, text: "越权写入" })).status, 403);
  const options = ["# 第一个成员保存", "# 第二个成员保存"];
  const results = await Promise.all(options.map((value, index) =>
    send(index === 0 ? "implementer" : "second", prdPath, { version: 1, text: value })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  const won = options[results.findIndex(result => result.status === 200)];
  assert.equal((await send("implementer", `${dispatchPath}/prepare`, { kind: "report" })).status, 409);
  assert.equal((await send("implementer", `${dispatchPath}/start`, { id: batch.id })).status, 409);
  assert.equal((await send("implementer", planPath, { version: 1, prdVersion: 1, text: "旧版表单" })).status, 409);
  assert.equal((await send("implementer", planPath, { version: 1, text: "缺少 PRD 版本" })).status, 409);
  await server.close();
  server = await launch();
  const afterRestart = await read();
  assert.ok(afterRestart);
  assert.equal(currentDevelopmentPlan(afterRestart), undefined);
  assert.equal(afterRestart.planHistory?.find(item => item.kind === "prd")?.sections[0]?.text, originalPrd.sections[0]?.text);
  const prd = afterRestart.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "prd");
  assert.deepEqual(prd?.upstream, originalPrd.upstream);
  assert.deepEqual(prd?.replaces, { id: originalPrd.id, version: 1 });
  assert.equal(prd?.sections[0]?.text, won);
  const text = "# 与第二版 PRD 对齐的计划";
  assert.equal((await send("implementer", planPath, { version: 1, prdVersion: 2, text })).status, 200);
  const revised = await read();
  assert.ok(revised);
  const newPlan = currentDevelopmentPlan(revised);
  assert.deepEqual(newPlan?.upstream, originalPlan.upstream.map(parent => parent.id === originalPrd.id ? { ...parent, version: 2 } : parent));
  assert.equal(newPlan?.sections[0]?.text, text);
  assert.deepEqual(newPlan?.replaces, { id: originalPlan.id, version: 1 });
  assert.equal(revised.planHistory?.find(item => item.kind === "development-plan")?.upstream[0]?.version, 1);
  assert.equal(revised.planHistory?.find(item => item.kind === "ticket-drafts")?.upstream[0]?.version, 1);
});

test("项目文档 Markdown 支持常用格式，内嵌 HTML 与图片无法加载", async t => {
  const { url } = await start(t);
  const asset = await fetch(`${url}/vendor/markdown-it.mjs`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type") ?? "", /text\/javascript/);
  const markdownModule = new URL("../../src/workbench/public/archive/markdown.mjs", import.meta.url).href;
  const { createDocumentMarkdown } = await import(markdownModule);
  const { default: MarkdownIt } = await import("markdown-it/browser");
  const render = createDocumentMarkdown(MarkdownIt);
  const formatted = render(["# 概要", "", "- 步骤", "", "| 工单 |", "| --- |", "| 接入 |", "", "    code",
    "", "[文档](https://example.com)"].join("\n"));
  for (const fragment of ["<h1>概要</h1>", "<li>步骤</li>", "<table>", "<pre><code>code", 'href="https://example.com"']) {
    assert.ok(formatted.includes(fragment), fragment);
  }
  assert.equal(render("旧纯文本\n第二行"), "<p>旧纯文本<br>\n第二行</p>\n");
  const safe = render("<script>示例</script> <img src=x onerror=example> ![图片](https://example.com/image) [链接](javascript&#x3a;example) [外部](file:///etc/example)");
  assert.match(safe, /&lt;script&gt;示例&lt;\/script&gt;/);
  assert.doesNotMatch(safe, /<(?:script|img)\b|href="(?:javascript|file):/i);
});
