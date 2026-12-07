import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { currentDevelopmentPlan, maxArtifactTextLength } from "../../src/planning/conversation/flow.mts";
import { passingQualityReview, qualityReviewOutput, validation } from "../fixtures/planning-quality.mts";
import { type Snapshot, start, withAuditWriteBlocked } from "../fixtures/workbench/demo.mts";

test("revises a plan without reusing the old dispatch confirmation or changing an active code run", { timeout: 10000 }, async t => {
  const repo = await mkdtemp(join(tmpdir(), "souflow-code-workbench-"));
  const file = "docs/guide.md";
  await mkdir(join(repo, "docs"));
  await writeFile(join(repo, file), "初始文档\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("add", "docs");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
  const terminal = { finished: Promise.resolve("completed" as const), close() {} };
  let executions = 0;
  let rejected = true;
  const splitPrompts: string[] = [];
  let finishExecution!: () => void;
  const executionGate = new Promise<"completed">(resolve => { finishExecution = () => resolve("completed"); });
  const executedDirs = new Set<string>();
  const { post, read } = await start(t, [repo, options => ({
    ...terminal, answerQuestions: () => false,
    output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, `示例${field}`]))),
  })], { async qualityReviewer(packet) {
    if (!rejected) return passingQualityReview(packet, new AbortController().signal);
    return JSON.stringify({ ...qualityReviewOutput(packet), scope: { status: "block", summary: "工单超出本次范围",
      evidence: [{ ref: "request", quote: "更新使用指引" }] } });
  }, dispatchAdapters: {
    split(options) {
      splitPrompts.push(options.prompt);
      const code = options.prompt.includes("拆成本地代码工单");
      const fields = { id: "T1", title: "整理指引", instructions: "更新使用步骤", criteria: ["AC-1"], dependsOn: [], sources: [file] };
      return { ...terminal, answerQuestions: () => false,
        output: () => JSON.stringify({ tickets: [code ? { ...fields, editPaths: [file], validation } : fields] }) };
    },
    execute(options) {
      executions += 1;
      executedDirs.add(join(options.workspace, "..", ".."));
      return { finished: executionGate, close: finishExecution, output: () => JSON.stringify({ report: `已核对 ${file}`,
        ...(options.prompt.includes("文本替换") ? { edits: [{ path: file, before: "初始文档", after: "已更新" }] } : {}),
      }) };
    },
  } });
  t.after(async () => {
    for (const dir of executedDirs) await rm(dir, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  });
  async function waitFor<T>(find: (snapshot: Snapshot) => T | undefined): Promise<T> {
    for (let index = 0; index < 100; index++) {
      const value = find(await read());
      if (value !== undefined) return value;
      await delay(20);
    }
    throw Error("等待派发状态超时");
  }
  assert.equal((await post("/api/workflows", { prompt: "更新使用指引" })).status, 200);
  const flow = await waitFor(snapshot => snapshot.flows.find(item => item.status === "ready"));
  const base = `/api/workflows/${flow.id}/local-dispatch`;
  const revise = `/api/workflows/${flow.id}/plan/revise`;
  const original = currentDevelopmentPlan(flow);
  const draft = flow.outputs.flatMap(output => output.artifacts).find(artifact => artifact.kind === "ticket-drafts");
  assert.ok(original && draft);
  assert.equal((await post(`${base}/prepare`, { kind: "invalid" })).status, 422);
  assert.equal((await post(`${base}/prepare`)).status, 200);
  const report = await waitFor(snapshot => snapshot.dispatches.find(run => run.kind === "report" && run.status === "ready"));
  assert.equal(report.quality, undefined);
  assert.equal((await post(`${base}/prepare`, { kind: "code" })).status, 200);
  const blocked = await waitFor(snapshot => snapshot.dispatches.find(run => run.kind === "code" && run.status === "failed"));
  assert.match(blocked.error ?? "", /工单超出本次范围/);
  assert.deepEqual(blocked.quality?.checks.scope.evidence, [{ ref: "request", quote: "更新使用指引" }]);
  assert.equal((await post(`${base}/start`, { id: blocked.id })).status, 409);
  assert.equal(executions, 0);
  rejected = false;
  assert.equal((await post(`${base}/prepare`, { kind: "code" })).status, 200);
  const code = await waitFor(snapshot => snapshot.dispatches.find(run => run.kind === "code" && run.status === "ready"));
  assert.equal(code.quality?.checks.scope.status, "pass");
  assert.deepEqual(code.quality?.documents.find(item => item.kind === original.kind),
    { kind: original.kind, id: original.id, version: original.version });
  assert.equal(executions, 0);
  assert.deepEqual(code.jobs[0]?.editPaths, [file]);
  assert.equal((await post(`${base}/start`, { id: "stale" })).status, 409);
  assert.equal((await post(revise, { version: 1, text: "新计划" }, "https://example.test")).status, 403);
  assert.equal((await post(revise, { version: 1, text: " " })).status, 422);
  assert.equal((await post(revise, { version: 1, text: "超".repeat(maxArtifactTextLength + 1) })).status, 422);
  assert.equal((await post(revise, { version: 1, text: original.sections[0]?.text })).status, 422);
  const revised = await Promise.all([
    post(revise, { version: 1, text: "只更新使用步骤" }),
    post(revise, { version: 1, text: "只更新使用步骤" }),
  ]);
  assert.deepEqual(revised.map(response => response.status).sort(), [200, 409]);
  const [updated] = (await read()).flows;
  assert.ok(updated);
  const current = currentDevelopmentPlan(updated);
  assert.equal(current?.version, 2);
  assert.equal(current?.id, original.id);
  assert.deepEqual(current?.replaces, { id: original.id, version: 1 });
  assert.deepEqual(current?.upstream, original.upstream);
  assert.equal(current?.sections[0]?.text, "只更新使用步骤");
  assert.deepEqual(updated.planHistory, [original, draft]);
  assert.ok(updated.outputs.every(output => output.artifacts.every(artifact => artifact.kind !== "ticket-drafts")));

  assert.equal((await post(`${base}/start`, { id: code.id })).status, 409);
  assert.equal((await post(`${base}/start`, { id: report.id })).status, 409);
  assert.equal(executions, 0);
  assert.equal((await post(`${base}/prepare`, { kind: "code" })).status, 200);
  const newCode = await waitFor(snapshot => snapshot.dispatches.find(run => run.kind === "code" && run.plan.version === 2 && run.status === "ready"));
  assert.notEqual(newCode.id, code.id);
  assert.match(splitPrompts.at(-1) ?? "", /只更新使用步骤/);
  assert.equal((await post(`${base}/start`, { id: newCode.id })).status, 200);
  assert.equal((await post(revise, { version: 2, text: "另一个新版" })).status, 409);
  finishExecution();
  const finished = await waitFor(snapshot => snapshot.dispatches.find(run => run.id === newCode.id && run.status === "finished"));
  assert.equal(executions, 1);
  assert.deepEqual(finished.jobs[0]?.changedFiles, [file]);
  assert.ok(finished.jobs[0]?.patchPath);
  assert.equal(await readFile(join(repo, file), "utf8"), "初始文档\n");
  assert.equal((await read()).dispatches.find(run => run.id === report.id)?.status, "ready");
  assert.equal((await read()).dispatches.find(run => run.id === code.id)?.status, "ready");
  assert.equal((await post(revise, { version: 2, text: "保留已交付记录的新计划" })).status, 200);
  assert.equal((await post(`${base}/start`, { id: newCode.id })).status, 409);
  assert.deepEqual((await read()).flows[0]?.planHistory, [original, draft, current]);
});

for (const outcome of ["approved", "rejected", "tampered-before", "tampered-after"] as const) {
  test(`code successors use only reviewed upstream patches (${outcome})`, { timeout: 10000 }, async t => {
    const repo = await mkdtemp(join(tmpdir(), "souflow-dependency-workbench-"));
    const guide = "docs/guide.md";
    const rules = "docs/rules.md";
    await mkdir(join(repo, "docs"));
    await Promise.all([writeFile(join(repo, guide), "原始指引\n"), writeFile(join(repo, rules), "原始规则\n")]);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    git("add", "docs");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--no-gpg-sign", "-qm", "fixture");
    const terminal = { finished: Promise.resolve("completed" as const), close() {} };
    const steps = [
      { id: "T1", dependsOn: [], path: guide, before: "原始指引", after: "已核准指引" },
      { id: "T2", dependsOn: [], path: rules, before: "原始规则", after: "已核准规则" },
      { id: "T3", dependsOn: ["T2", "T1"], path: guide, before: "已核准指引", after: "汇总指引" },
      { id: "T4", dependsOn: ["T3", "T1"], path: rules, before: "已核准规则", after: "最终规则" },
    ];
    const directories = new Set<string>();
    const started: string[] = [];
    const members = outcome === "rejected" || outcome === "approved"
      ? { implementer: "i".repeat(32), reviewer: "r".repeat(32) } : undefined;
    const auditPath = outcome === "approved" ? join(repo, "audit.sqlite") : undefined;
    const identity = (actor: "implementer" | "reviewer") => members
      ? `Basic ${Buffer.from(`${actor}:${members[actor]}`).toString("base64")}` : undefined;
    const reviewer = identity("reviewer");
    const launch = () => start(t, [repo, options => ({
      ...terminal, answerQuestions: () => false,
      output: () => JSON.stringify(Object.fromEntries(((options.outputSchema?.required ?? []) as string[]).map(field => [field, `示例${field}`]))),
    })], { ...(members ? { members } : {}), dispatchAdapters: {
      split() {
        return { ...terminal, answerQuestions: () => false, output: () => JSON.stringify({
          tickets: [steps[3], steps[2], steps[1], steps[0]].map(step => ({
            id: step?.id, title: step?.id, instructions: "更新两份说明", criteria: ["AC-1"],
            dependsOn: step?.dependsOn, sources: [guide, rules], editPaths: [step?.path], validation,
          })),
        }) };
      },
      execute(options) {
        directories.add(join(options.workspace, "..", ".."));
        const input = JSON.parse(options.prompt.split("\n\n").at(-1) ?? "{}");
        const step = steps.find(item => item.id === input.title);
        assert.ok(step);
        started.push(step.id);
        assert.equal(input.editableFiles[0]?.text, `${step.before}\n`);
        if (step.id === "T3" || step.id === "T4") assert.equal(input.evidence[1]?.text, "已核准规则\n");
        if (step.id === "T4") assert.equal(input.evidence[0]?.text, "汇总指引\n");
        return { ...terminal, output: () => JSON.stringify({ report: step.id, edits: [step] }) };
      },
    } }, auditPath);
    let server = await launch();
    const read = () => server.read(identity("reviewer"));
    const post = (path: string, body: object, origin = server.url) =>
      server.post(path, body, origin, identity(path.startsWith("/api/decisions/") ? "reviewer" : "implementer"));
    t.after(async () => {
      for (const directory of directories) await rm(directory, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    });
    async function waitFor<T>(find: (snapshot: Snapshot) => T | undefined): Promise<T> {
      for (let index = 0; index < 100; index++) {
        const value = find(await read());
        if (value !== undefined) return value;
        await delay(20);
      }
      throw Error("等待依赖工单超时");
    }
    assert.equal((await post("/api/workflows", { prompt: "按依赖更新指引和规则" })).status, 200);
    const flow = await waitFor(snapshot => snapshot.flows.find(item => item.status === "ready"));
    const path = `/api/workflows/${flow.id}/local-dispatch`;
    const reviewPath = (id: string) => `/api/decisions/${id}/answer`;
    assert.equal((await post(`${path}/prepare`, { kind: "code" })).status, 200);
    const run = await waitFor(snapshot => snapshot.dispatches.find(item => item.status !== "preparing"));
    assert.equal(run.status, "ready", run.error);
    assert.equal((await post(`${path}/start`, { id: run.id })).status, 200);
    let pending = await waitFor(snapshot => snapshot.requests.length === 2 ? snapshot : undefined);
    assert.deepEqual([...started].sort(), ["T1", "T2"]);
    const monitor = async () => {
      const response = await fetch(`${server.url}/api/dispatch-status`, reviewer ? { headers: { authorization: reviewer } } : undefined);
      assert.equal(response.status, 200);
      const { jobs } = await response.json() as { jobs: {
        batchId: string; ticketId: string; status: string; reviewing: boolean; waitingOn: string[];
      }[] };
      return jobs.filter(job => job.batchId === run.id);
    };
    if (auditPath) {
      const previousCards = pending.requests.map(card => card.id).sort();
      await server.close();
      server = await launch();
      pending = await read();
      assert.equal(pending.dispatches[0]?.id, run.id);
      assert.equal(pending.dispatches[0]?.status, "paused");
      assert.deepEqual(pending.requests.map(card => card.id).sort(), previousCards);
      assert.deepEqual([...started].sort(), ["T1", "T2"]);
    }
    const monitored = await monitor();
    assert.deepEqual(monitored.find(job => job.ticketId === "T3")?.waitingOn, ["T2", "T1"]);
    assert.deepEqual(monitored.filter(job => job.reviewing).map(job => job.ticketId).sort(), ["T1", "T2"]);
    const first = pending.requests.find(card => card.title.includes("T1"));
    const second = pending.requests.find(card => card.title.includes("T2"));
    assert.ok(first && second);
    const firstPatch = pending.dispatches[0]?.jobs.find(job => job.id === "T1")?.patchPath;
    assert.ok(firstPatch);
    assert.equal((await post(reviewPath(first.id), { review: "通过此版本" }, "https://example.test")).status, 403);
    if (members) {
      assert.equal((await server.post(reviewPath(first.id), { review: "通过此版本" }, server.url, identity("implementer"))).status, 403);
    }
    assert.equal((await post(reviewPath(first.id), { review: "模型自行批准" })).status, 422);
    assert.equal((await post(`/api/workflows/${flow.id}/plan/revise`, { version: 1, text: "改版" })).status, 409);
    if (outcome === "tampered-after") {
      assert.equal((await post(reviewPath(first.id), { review: "通过此版本" })).status, 200);
      await writeFile(firstPatch, "通过后被替换的补丁");
    }
    assert.equal((await post(reviewPath(second.id), { review: "通过此版本" })).status, 200);
    assert.equal((await post(reviewPath(second.id), { review: "通过此版本" })).status, 409);
    assert.deepEqual([...started].sort(), ["T1", "T2"]);
    if (auditPath) {
      await withAuditWriteBlocked(auditPath, async () => {
        assert.equal((await post(reviewPath(first.id), { review: "通过此版本" })).status, 503);
        const snapshot = await read();
        assert.ok(snapshot.requests.some(card => card.id === first.id && card.status === "pending"));
        assert.equal(snapshot.dispatches[0]?.jobs.find(job => job.id === "T3")?.status, "queued");
        assert.deepEqual([...started].sort(), ["T1", "T2"]);
      });
    }
    if (outcome === "tampered-before") await writeFile(firstPatch, "通过前被替换的补丁");
    if (outcome === "approved") {
      const repeated = await Promise.all([
        post(reviewPath(first.id), { review: "通过此版本" }),
        post(reviewPath(first.id), { review: "通过此版本" }),
      ]);
      assert.deepEqual(repeated.map(response => response.status).sort(), [200, 409]);
      if (auditPath) {
        assert.deepEqual([...started].sort(), ["T1", "T2"]);
        assert.equal((await post(`${path}/start`, { id: run.id })).status, 200);
      }
      const third = await waitFor(snapshot => snapshot.requests.find(card => card.title.includes("T3")));
      assert.deepEqual(started.slice(2), ["T3"]);
      assert.equal((await post(reviewPath(third.id), { review: "通过此版本" })).status, 200);
    } else if (outcome !== "tampered-after") {
      assert.equal((await post(reviewPath(first.id), { review: outcome === "rejected" ? "不通过" : "通过此版本" })).status,
        outcome === "tampered-before" ? 409 : 200);
    }
    const final = await waitFor(snapshot => snapshot.dispatches.find(item => item.status === "finished" || item.status === "failed"));
    assert.equal(final.status, outcome === "approved" ? "finished" : "failed");
    assert.equal((await monitor()).find(job => job.ticketId === "T4")?.status, outcome === "approved" ? "ready" : "blocked");
    assert.deepEqual(started.slice(2), outcome === "approved" ? ["T3", "T4"] : []);
    assert.equal(final.jobs.find(job => job.id === "T4")?.status, outcome === "approved" ? "ready" : "blocked");
    assert.match(final.jobs.find(job => job.id === "T3")?.error ?? "", outcome === "tampered-after" ? /前置补丁/ : /^$/);
    const persisted = JSON.parse(await readFile(join(final.directory ?? "", "run.json"), "utf8"));
    assert.equal(persisted.status, final.status);
    if (outcome === "approved") {
      const upstream = final.jobs.find(job => job.id === "T4")?.artifact?.upstream ?? [];
      assert.deepEqual(upstream.map(item => item.ticketId).sort(), ["T1", "T2", "T3"]);
      assert.ok(upstream.every(item => final.jobs.some(job => job.id === item.ticketId && job.artifact?.id === item.artifactId
        && job.artifact.patchSha256 === item.patchSha256 && job.artifact.review === "accepted")));
    }
    await Promise.all([guide, rules].map(async (file, index) => {
      assert.equal(await readFile(join(repo, file), "utf8"), `${steps[index]?.before}\n`);
    }));
    const audit = await (await fetch(`${server.url}/api/audit`, reviewer ? { headers: { authorization: reviewer } } : undefined)).json();
    const reviews = audit.recent.filter((entry: { kind: string }) => entry.kind === "dispatch.reviewed");
    assert.equal(reviews.length, outcome === "approved" ? 3 : 2);
    if (members) assert.ok(reviews.every((entry: { details: { actor: string } }) => entry.details.actor === "reviewer"));
    assert.ok(reviews.every((entry: { subject: string; details: { patchSha256: string } }) =>
      entry.subject === run.id && /^[a-f0-9]{64}$/.test(entry.details.patchSha256)));
  });
}

test("loads local environment settings at startup and keeps the file off HTTP", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "souflow-env-"));
  const auditPath = join(dir, "from-dotenv.sqlite");
  await writeFile(join(dir, ".env"), [
    "SOULFLOW_DEMO_PORT=0",
    "SOULFLOW_DEMO_MAX_CONCURRENT=1",
    "SOULFLOW_PROMPT_MAX_LENGTH=8000",
    "SOULFLOW_ANSWER_MAX_LENGTH=6",
    "SOULFLOW_AUDIT_REPEAT_CLICK_MS=600",
    "SOULFLOW_AUDIT_QUICK_RETURN_MS=1500",
    "SOULFLOW_AUDIT_INSIGHT_MIN_COUNT=1",
    `SOULFLOW_AUDIT_DB="${auditPath}"`,
    "OPENAI_API_KEY=synthetic-test-value",
  ].join("\n"), { mode: 0o600 });
  const entry = fileURLToPath(new URL("../../src/workbench/demo-server.mts", import.meta.url));
  const child = spawn(process.execPath, ["--experimental-strip-types", entry], {
    cwd: dir, env: { SOULFLOW_DEMO_MAX_CONCURRENT: "2" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    try {
      await closed;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const lines = createInterface({ input: child.stdout });
  const first = await Promise.race([once(lines, "line", { signal: t.signal }), closed.then(() => [])]);
  const origin = /^souflow 决策收件箱 (http:\/\/127\.0\.0\.1:\d+)/.exec(String(first[0]))?.[1];
  assert.ok(origin, "the demo server should announce its bound address");
  assert.ok((await stat(auditPath)).isFile());
  const envResponse = await fetch(`${origin}/.env`);
  assert.equal(envResponse.status, 404);
  assert.doesNotMatch(await envResponse.text(), /synthetic-test-value/);
  const snapshot = await (await fetch(`${origin}/api/decisions`)).json() as Snapshot;
  assert.deepEqual(snapshot.inputLimits, { promptMaxLength: 8000, answerMaxLength: 6 });
  const report = await fetch(`${origin}/api/audit`);
  assert.equal(report.status, 200);
  assert.deepEqual((await report.json()).thresholds, { repeatClickMs: 600, quickReturnMs: 1500, insightMinCount: 1 });
  const firstCard = snapshot.requests[0];
  assert.ok(firstCard);
  const post = (path: string, body: object) => fetch(origin + path, {
    method: "POST", headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const submit = (prompt: string) => post("/api/workflows", { prompt });
  const widePrompt = "界".repeat(snapshot.inputLimits.promptMaxLength);
  const overLimit = await submit(widePrompt + "外");
  assert.equal(overLimit.status, 422);
  assert.match((await overLimit.json()).error, /8000/);
  assert.equal((await submit(widePrompt)).status, 200);
  assert.equal((await submit("验证配置的流程上限")).status, 200);
  assert.equal((await submit("第三个流程")).status, 409);
  const answer = (genre: string) => post(`/api/decisions/${firstCard.id}/answer`, { language: "TypeScript", genre });
  assert.equal((await answer("🎮🎮🎮外")).status, 422);
  assert.equal((await answer("🎮🎮🎮")).status, 200);
});
