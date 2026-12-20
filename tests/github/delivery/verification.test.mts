import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createGitHubDelivery, } from "../../../src/connections/github/delivery.mts";
import { type DeliveryTracker, issueRevision, type IssueDetail, type IssuePull } from "../../../src/connections/issue-tracker.mts";
import {
  passingAcceptanceTests } from "../../../src/execution/issue/deliver.mts";
import { type Claim, createIssueDispatch } from "../../../src/workbench/issue/dispatch.mts";
import { repairFromReceipt } from "../../../src/workbench/issue/repair/proposal.mts";
import type { CheckedIssue } from "../../../src/delivery/execution-contracts.mts";
import { readSkippedTests } from "../../../src/execution/issue/validation-output.mts";
import { deliveryValidationEvidence } from "../../../src/workbench/issue/validation-evidence.mts";
import { spec } from "./fixtures.mts";

test("同一个 PR 合并后仍能复核合并前的差异", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-pr-comparison-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "--template=", "--initial-branch=main");
  await writeFile(join(workspace, "file.txt"), "开始\n");
  git("add", "file.txt");
  git("commit", "-qm", "baseline");
  const initial = git("rev-parse", "HEAD");
  git("switch", "-qc", "feat/review");
  await writeFile(join(workspace, "file.txt"), "本批交付\n");
  git("commit", "-qam", "implement feature");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/2/head", head);
  git("switch", "-q", "main");
  await writeFile(join(workspace, "unrelated.txt"), "独立改动\n");
  git("add", "unrelated.txt");
  git("commit", "-qm", "advance target branch");
  let base = git("rev-parse", "HEAD");
  let merge: string | null = null;
  const repo = "example/repo";
  const publisher = createGitHubDelivery(repo, async ([endpoint]) => {
    assert.equal(endpoint, `repos/${repo}/pulls/2`);
    return JSON.stringify({ head: { sha: head, repo: { full_name: repo } }, base: { sha: base, repo: { full_name: repo } },
      merged: merge !== null, merge_commit_sha: merge });
  }, async () => ({ ...process.env, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.${pathToFileURL(workspace)}.insteadOf`,
    GIT_CONFIG_VALUE_0: `https://github.com/${repo}.git`, GIT_CONFIG_KEY_1: "protocol.file.allow", GIT_CONFIG_VALUE_1: "always" }));
  const pull = { number: 2, state: "OPEN", head, url: `https://github.com/${repo}/pull/2` };
  assert.ok(publisher.reviewChanges);
  const signal = AbortSignal.timeout(10_000);
  const before = await publisher.reviewChanges(pull, signal);
  assert.equal(before.mergeBase, initial);
  assert.deepEqual(before.files.map(file => file.path), ["file.txt"]);
  await t.test("PR 复核接受配置的精确差异字节上限，超出时拒绝", async t => {
    const original = process.env;
    t.after(() => { process.env = original; });
    const bytes = before.files.reduce((sum, file) => sum + Buffer.byteLength(file.path) + Buffer.byteLength(file.diff), 0);
    process.env = { ...original, SOULFLOW_GITHUB_PR_DIFF_MAX_BYTES: String(bytes) };
    assert.ok(publisher.reviewChanges);
    assert.deepEqual(await publisher.reviewChanges(pull, AbortSignal.timeout(10_000)), before);
    process.env.SOULFLOW_GITHUB_PR_DIFF_MAX_BYTES = String(bytes - 1);
    await assert.rejects(publisher.reviewChanges(pull, AbortSignal.timeout(10_000)), /PR 差异超出完整复核范围/);
  });
  git("merge", "--no-ff", "--no-edit", "feat/review");
  merge = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-qm", "advance after merge");
  base = git("rev-parse", "HEAD");
  await assert.rejects(publisher.reviewChanges(pull, signal), /PR 提交或关联仓库已变化/);
  assert.deepEqual(await publisher.reviewChanges({ ...pull, state: "MERGED", mergeCommit: merge }, signal), before);
});

test("实际通过的验收测试回执去重，排除跳过的用例和汇总行", async t => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, ["--test-reporter=tap", "--input-type=module", "-e", `
    import { describe, it, test } from "node:test";
    test("[AC-1] 撤销后重连被拒绝", () => {});
    test("[AC-1] 撤销后重连被拒绝", () => {});
    test.skip("[AC-2] 同一工单只创建一次", () => {});
    test.todo("[AC-3] 返回版本");
    test("普通测试", () => {});
    describe("[AC-4] 套件没有通过的子用例", () => {
      it.skip("[AC-5] 未验证的子用例", () => {});
    });
    describe("[AC-6] 套件名不能给无关用例赋予编号", () => {
      describe("嵌套套件", () => {
        it("[AC-7] 嵌套验收检查已通过", () => {});
        it("无关用例", () => {});
      });
    });
    test("[AC-8] 父测试没有通过的子用例", async t => {
      await t.test("跳过的子用例", { skip: true }, () => {});
    });
  `], { encoding: "utf8", env });
  assert.match(output, /ok \d+ - \[AC-4\] 套件没有通过的子用例/);
  assert.match(output, /ok \d+ - \[AC-8\] 父测试没有通过的子用例/);
  assert.deepEqual(passingAcceptanceTests(output), ["[AC-1] 撤销后重连被拒绝", "[AC-7] 嵌套验收检查已通过"]);
  const directory = await mkdtemp(join(tmpdir(), "souflow-test-receipt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const empty = join(directory, "AC-9-empty.test.mjs");
  await writeFile(empty, "export const noTests = true;");
  const fileSummary = execFileSync(process.execPath, ["--test", "--test-reporter=tap", empty], { encoding: "utf8", env });
  assert.match(fileSummary, /ok \d+ - .*AC-9-empty\.test\.mjs/);
  assert.deepEqual(passingAcceptanceTests(fileSummary), []);
});

test("[AC-1] [Issue #566] 从同一次真实 Node TAP 独立核对全量统计、父测试、套件和跳过明细", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const tap = execFileSync(process.execPath, ["--test-reporter=tap", "--input-type=module", "-e", `
    import { describe, test } from "node:test";
    test("普通通过", () => {});
    test("父测试", async t => { await t.test("子测试", () => {}); });
    describe("正常套件", () => {
      test("套件内通过", () => {});
      test("条件跳过", { skip: "缺少设备" }, () => {});
      test.todo("待办用例");
    });
    describe("跳过套件", { skip: "未配置环境" }, () => {});
  `], { encoding: "utf8", env });
  // 从原始输出逐个读取字段，耗时也取自同一进程。
  const field = (name: string) => {
    const rows = tap.split(/\r?\n/).filter(line => line.startsWith(`# ${name} `));
    assert.equal(rows.length, 1, name);
    return Number(rows[0]?.split(" ")[2]);
  };
  const counts = { tests: field("tests"), suites: field("suites"), pass: field("pass"), fail: field("fail"),
    cancelled: field("cancelled"), skipped: field("skipped"), todo: field("todo"), duration_ms: field("duration_ms") };
  assert.equal(counts.pass, 4);
  assert.equal(counts.skipped, 1);
  assert.equal(counts.todo, 1);
  assert.equal(counts.tests, counts.pass + counts.skipped + counts.todo);
  assert.ok(counts.suites > 0 && Number.isFinite(counts.duration_ms) && counts.duration_ms >= 0);
  const expected = { fullCheckCounts: counts, skippedTotal: 1, skipped: [
    { name: "条件跳过", reason: "缺少设备" }, { name: "跳过套件", reason: "未配置环境", suite: true },
  ] };
  assert.deepEqual(readSkippedTests(tap), expected);
  assert.deepEqual(readSkippedTests(tap.replace(/\r?\n/g, "\r\n")), expected);
  const mixed = `> npm run check\n前置检查完成\n${tap}`;
  assert.deepEqual(readSkippedTests(mixed), expected);
  assert.doesNotMatch(JSON.stringify(readSkippedTests(mixed)), /前置检查完成|父测试|普通通过|待办用例/);
});

const fullCheckTail = ["1..1", "# tests 3", "# suites 1", "# pass 1", "# fail 0", "# cancelled 0",
  "# skipped 1", "# todo 1", "# duration_ms 12.75"].join("\n");

test("[AC-1] [Issue #566] 拒绝重复、残缺、错序、混入日志及数值矛盾的全量统计", () => {
  const parse = (text: string) => readSkippedTests(text).fullCheckCounts;
  const expected = { tests: 3, suites: 1, pass: 1, fail: 0, cancelled: 0, skipped: 1, todo: 1, duration_ms: 12.75 };
  assert.deepEqual(parse(fullCheckTail), expected);
  assert.deepEqual(parse(`    1..2\n${fullCheckTail}\n`), expected);
  assert.deepEqual(parse(fullCheckTail.replace("12.75", "0")), { ...expected, duration_ms: 0 });
  const rows = fullCheckTail.split("\n");
  const rejected = ["", "旧输出\n# skipped 1\n", `${fullCheckTail}\n${fullCheckTail}`,
    `# pass 1\n${fullCheckTail}`, `1..2\n${fullCheckTail}`, `TAP version 13\nTAP version 13\n${fullCheckTail}`,
    `${fullCheckTail}\n额外日志`, `${fullCheckTail}\n\n`, `${fullCheckTail} `, `${fullCheckTail}\r`,
    fullCheckTail.replace("# pass 1", "    # pass 1"), fullCheckTail.replace("1..1", "    1..1"),
    fullCheckTail.replace("# suites 1\n# pass 1", "# pass 1\n# suites 1"),
    fullCheckTail.replace("# pass 1", "# pass 1\n日志"), fullCheckTail.replace("# tests 3", "# tests 4"),
    fullCheckTail.replace("# pass 1", "# pass 0").replace("# fail 0", "# fail 1"),
    fullCheckTail.replace("# pass 1", "# pass 0").replace("# cancelled 0", "# cancelled 1"),
    fullCheckTail.replace("# tests 3", `# tests ${Number.MAX_SAFE_INTEGER}`).replace("# pass 1", `# pass ${Number.MAX_SAFE_INTEGER}`),
  ];
  for (const [index, row] of rows.entries()) {
    rejected.push(rows.filter((_, i) => i !== index).join("\n"), fullCheckTail.replace(row, `${row}\n${row}`));
    if (index === 0) continue;
    const label = row.slice(0, row.lastIndexOf(" "));
    const values = ["-1", "+1", "NaN", "Infinity", "1e2", "0x10", "", "1 ", "9".repeat(400)];
    if (label !== "# duration_ms") values.push("0.5", String(Number.MAX_SAFE_INTEGER + 1));
    for (const value of values) rejected.push(fullCheckTail.replace(row, `${label} ${value}`));
  }
  for (const text of rejected) assert.equal(parse(text), undefined, text);
});

test("[AC-1] [Issue #566] 汇总失效仍保留跳过原因、套件、脱敏和三十二条上限", () => {
  const secret = ["password", "fixture-sensitive-value"].join("=");
  const details = Array.from({ length: 34 }, (_, index) => [
    `ok ${index + 1} - ${index === 0 ? secret : `用例${index}`} # SKIP${index === 1 ? "" : ` ${secret}`}`,
    "  ---", "  duration_ms: 0.1", `  type: '${index === 0 ? "suite" : "test"}'`, "  ...",
  ].join("\n")).join("\n");
  const old = readSkippedTests(`${details}\n# skipped 33\n`);
  assert.equal(old.skipped.length, 32);
  assert.equal(old.skippedTotal, 33);
  assert.equal(old.skipped[0]?.suite, true);
  assert.equal(old.skipped[1]?.reason, "声明跳过，未提供原因");
  assert.equal(old.skipped[31]?.name, "用例31");
  assert.doesNotMatch(JSON.stringify(old), /fixture-sensitive-value/);
  assert.deepEqual(readSkippedTests(`${details}\n${fullCheckTail.replace("# skipped 1", "# skipped 33")}`), old);
  assert.deepEqual(readSkippedTests(`${details}\n# skipped 33\n# skipped 33`), { skipped: old.skipped });
});

test("隔离检查保留 TAP 回执，自选报告格式的子测试不受影响", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-check-reporter-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  // 子进程可以重设旧版脚本使用的变量，外层仍须调用自己选定的 Node。
  await writeFile(join(workspace, "package.json"), JSON.stringify({ scripts: {
    check: "SOUFLOW_CHECK_NODE=/does-not-exist npm test", test: "node --test",
  } }));
  await writeFile(join(workspace, "receipt.test.mjs"), `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { test } from "node:test";
    test("[AC-1] 保留测试回执", () => {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const output = execFileSync(process.execPath, ["--test-reporter=tap", "--input-type=module", "-e",
        "import { test } from 'node:test'; test('child', () => {});"], { env, encoding: "utf8" });
      assert.match(output, /ok 1 - child/);
    });
    test.skip("[AC-2] 此项跳过", () => {});
  `);
  const script = fileURLToPath(new URL("../../../src/execution/issue/isolated-issue-check.sh", import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync("sh", [script], { cwd: workspace, encoding: "utf8", env });
  assert.match(output, /TAP version/);
  assert.deepEqual(passingAcceptanceTests(output), ["[AC-1] 保留测试回执"]);
});

const fullCheckHead = "a".repeat(40);
const fullCheckPath = "tests/selected.test.mts";
const checkCommand = { step: "check", exitCode: 0 } as const;

function reviewFullCheck(changes: Record<string, unknown> = {}, head = fullCheckHead) {
  const validation = { ...readSkippedTests(fullCheckTail), commands: [checkCommand], testFiles: [], passed: [], ...changes };
  const checked = JSON.parse(JSON.stringify({ head: fullCheckHead, passingTests: [], validation })) as CheckedIssue;
  const scope = { request: "核对全量统计", files: [fullCheckPath], criteria: ["AC-1", "AC-2"].map(criterion =>
    ({ criterion, text: "验收要求", procedure: "检查运行记录", expected: "通过" })) };
  return deliveryValidationEvidence(checked, head, scope, new Set([fullCheckPath]), 566);
}

function fullCheckCommands(result: ReturnType<typeof reviewFullCheck>) {
  const command = result.evidence.find(item => item.id === "verification:commands");
  assert.ok(command?.kind === "verification");
  assert.deepEqual(command.criteria, []);
  return command.text;
}

test("[AC-2] [Issue #566] 同头全检回执往返后仅在成功且无冲突的命令证据中展示完整统计", () => {
  const result = reviewFullCheck();
  const text = fullCheckCommands(result);
  assert.match(text, /Node 全量通过 1 个，失败 0 个，取消 0 个，跳过 1 个，待办 1 个，共 3 个测试用例，套件 1 个，耗时 12\.75 ms。/);
  assert.match(text, /npm run check，退出码 0/);
  assert.match(text, /全量跳过 1 个测试用例，套件另列/);
  assert.doesNotMatch(text, /Node 专项通过/);
  assert.equal(result.evidence.length, 1);
  assert.equal(result.counts.size, 0);
  assert.ok(result.diagnostic);
  assert.deepEqual(reviewFullCheck({}, "b".repeat(40)).evidence, []);
  const failed = { step: "check", exitCode: 1 };
  const jest = { step: "jest", exitCode: 0 };
  const hidden = (changes: Record<string, unknown>) => {
    const command = fullCheckCommands(reviewFullCheck(changes));
    assert.doesNotMatch(command, /Node 全量通过/);
    return command;
  };
  assert.match(hidden({ commands: [failed] }), /npm run check，退出码 1/);
  assert.match(hidden({ commands: [checkCommand, failed] }), /npm run check，退出码 0/);
  assert.match(hidden({ commands: [jest, checkCommand] }), /Jest --runInBand --runTestsByPath/);
  assert.match(hidden({ fullCheckCounts: undefined }), /全量跳过 1 个测试用例/);
  for (const commands of [[], [failed, checkCommand], [checkCommand, checkCommand], [jest],
    [{ step: "focused", exitCode: 0 }], [{ step: "check", exitCode: "0" }]]) hidden({ commands });
  hidden({ repositoryJest: { repo: "fixture/reports", packagePath: "tests", testFile: "selected.test.js", passed: 1 } });
  for (const skippedTotal of [undefined, null, "1", 0, 2]) hidden({ skippedTotal });
  const counts = result.validation?.fullCheckCounts;
  assert.ok(counts);
  for (const [key, value] of Object.entries(counts)) {
    for (const invalid of [undefined, String(value), null, -1]) hidden({ fullCheckCounts: { ...counts, [key]: invalid } });
    if (key !== "duration_ms") {
      for (const invalid of [0.5, Number.MAX_SAFE_INTEGER + 1]) hidden({ fullCheckCounts: { ...counts, [key]: invalid } });
    }
  }
  for (const invalid of [null, [], {}, { ...counts, tests: 4 }, { ...counts, pass: 0, fail: 1 },
    { ...counts, pass: 0, cancelled: 1 }, { ...counts, tests: Number.MAX_SAFE_INTEGER, pass: Number.MAX_SAFE_INTEGER },
    { ...counts, duration_ms: Number.POSITIVE_INFINITY }]) hidden({ fullCheckCounts: invalid });
});

test("[AC-2] [Issue #566] 全量统计不改变专项工单归属，也不能抵消必测跳过和待办", () => {
  const own = { path: fullCheckPath, name: "[AC-1] [Issue #566] 当前工单" };
  const foreign = { path: fullCheckPath, name: "[AC-2] [Issue #565] 其他工单同编号" };
  for (const status of ["passed", "skipped", "todo"] as const) {
    const events = [own, foreign].map((row, index) => ({ ...row, line: index + 1, column: 1, kind: "leaf", status: "passed" }));
    if (status !== "passed") events.push({ ...own, name: "[AC-1] [Issue #566] 必测分支", line: 3, column: 1, kind: "leaf", status });
    const focusedCounts = { passed: 2, failed: 0, skipped: Number(status === "skipped"), todo: Number(status === "todo") };
    const scoped = { commands: [{ step: "focused", exitCode: 0 }, checkCommand], testFiles: [fullCheckPath],
      passed: [own, foreign], focusedCounts, focusedRun: { counts: { ...focusedCounts, suites: 0 }, events } };
    const result = reviewFullCheck(scoped);
    const legacy = reviewFullCheck({ ...scoped, fullCheckCounts: undefined });
    const commands = fullCheckCommands(result);
    assert.match(commands, /Node 全量通过 1 个/);
    assert.match(commands, /Node 专项通过 2 个/);
    assert.doesNotMatch(fullCheckCommands(legacy), /Node 全量通过/);
    assert.deepEqual(result.counts, legacy.counts);
    assert.deepEqual(result.requiredSkipped, legacy.requiredSkipped);
    assert.deepEqual(result.problems, legacy.problems);
    assert.deepEqual(result.evidence.filter(item => item.id !== "verification:commands"),
      legacy.evidence.filter(item => item.id !== "verification:commands"));
    assert.equal(result.counts.has("AC-2"), false);
    assert.equal(result.counts.get("AC-1") ?? 0, status === "passed" ? 1 : 0);
    assert.equal(result.requiredSkipped.has("AC-1"), status !== "passed");
    assert.equal(result.evidence.some(item => item.kind === "verification" && item.outcome === "partial"
      && item.criteria.includes("AC-1")), status !== "passed");
  }
});

test("交付复核按当前头和工单版本保存，旧提交回执保留为历史", async t => {
  const originalHead = "a".repeat(40);
  const nextHead = "b".repeat(40);
  const hash = "c".repeat(64);
  const mergeBase = "d".repeat(40);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const initialPull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head: originalHead, baseName: "main" };
  const issue: IssueDetail = { number: 47, title: "核对重连", body: "保存重连状态", url: "https://github.com/a/b/issues/47",
    state: "OPEN", assignees: ["member"], pulls: [initialPull] };
  let remotePull = initialPull;
  let body = issue.body;
  let linked = true;
  let scopeCurrent = true;
  let networkFailure = false;
  let stored: Claim = { ...issue, pull: initialPull, target: { branch: "feat/47-123456789abc", head: originalHead },
    requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: issueRevision(issue), quality } };
  const tracker: DeliveryTracker = {
    repo: "a/b", candidates: async () => [], account: async () => "member", assign: async () => assert.fail(),
    read: async () => ({ ...issue, body, pulls: linked ? [remotePull] : [] }),
    delivery: { checkout: async () => assert.fail(), publish: async () => assert.fail(), find: async () => remotePull,
      reviewChanges: async () => assert.fail("测试只替换复核器") },
  };
  const seen: string[] = [];
  const open = () => createIssueDispatch(tracker, { load: () => [stored], save(_id, item) { stored = structuredClone(item); return true; } },
    async () => assert.fail(), () => true, 1, new Map(), {
      specs: new Map(), conversation: true, pollMs: 60_000, prepare: async () => assert.fail(),
      reviewScopeCurrent: () => scopeCurrent,
      async review(claim) {
        const head = claim.pull?.head;
        assert.ok(head);
        seen.push(head);
        if (networkFailure) throw Error("临时网络失败");
        return { packetId: head, key: { repo: tracker.repo, issue: issue.number, issueRevision: issueRevision(issue), pull: initialPull.number,
          head, mergeBase, plan: { id: "plan", version: 1, quality } }, ...(head === originalHead ? {
          status: "block" as const, implementation: { status: "block" as const, summary: "缺少失败测试", evidence: [] },
          requirements: { criteria: [] },
        } : { status: "incomplete" as const }) };
      },
    });
  const run = async (service: ReturnType<typeof open>) => {
    await service.refresh();
    await setImmediate();
    assert.deepEqual(service.reviewStatus("flow", "other"), []);
    return service.reviewStatus("flow", "member")[0];
  };
  const first = open();
  try { assert.deepEqual((await run(first))?.reviews.map(item => [item.status, item.current]), [["block", true]]); }
  finally { await first.close(); }
  const restored = open();
  try {
    await run(restored);
    assert.deepEqual(seen, [originalHead]);
    scopeCurrent = false;
    assert.equal(restored.reviewStatus("flow", "member")[0]?.reviews[0]?.current, false);
    scopeCurrent = true;
    linked = false;
    assert.equal((await run(restored))?.reviews[0]?.current, false);
    linked = true;
    remotePull = { ...initialPull, head: nextHead };
    await t.test("[AC-2] [Issue #383] 换提交后重核失败保留历史，恢复后只标记新回执且隔离其他成员", async () => {
      networkFailure = true;
      const failed = await run(restored);
      assert.ok(failed);
      assert.equal(failed.unavailable, true);
      assert.equal(failed.reviewFailed, true);
      assert.equal(failed.issueUrl, "https://github.com/a/b/issues/47");
      assert.equal(failed.planVersion, 1);
      assert.deepEqual(failed.reviews.map(row => [row.key.head, row.current]), [[originalHead, false]]);
      assert.equal(failed.reviews[0]?.evidenceSummary, undefined);
      assert.deepEqual(restored.reviewStatus("flow", "other"), []);
      networkFailure = false;
      const recovered = await run(restored);
      assert.equal(recovered?.reviewFailed, undefined);
      assert.deepEqual(recovered?.reviews.map(item => [item.status, item.current]), [["block", false], ["incomplete", true]]);
    });
    body = "已经修改过的工单";
    const updated = await run(restored);
    assert.equal(updated?.unavailable, true);
    assert.equal(updated?.reviews.some(item => item.current), false);
    assert.deepEqual(seen, [originalHead, nextHead, nextHead]);
  } finally { await restored.close(); }
});

test("[AC-1] [Issue #383] 同一对话逐单展示只读补证文字，保留普通结论且不从引文和历史推断通过", async () => {
  const { renderDeliveryReviews } = await import(new URL("../../../src/workbench/public/quality-details.mjs", import.meta.url).href);
  class Element {
    tag: string;
    content: string;
    constructor(tag: string, content = "") {
      this.tag = tag;
      this.content = content;
    }
    dataset: Record<string, string> = {};
    children: Element[] = [];
    value = "";
    href = "";
    readOnly = false;
    append(...children: Element[]) { this.children.push(...children); }
    replaceChildren() { this.children = []; }
    all(): Element[] { return [this, ...this.children.flatMap(child => child.all())]; }
    addEventListener() { assert.fail("选取补证文字不应注册发送或审批操作"); }
  }
  const node = (tag: string, _className?: string, content?: string) => new Element(tag, content);
  const details = node("details");
  const entries = [47, 48].map((number, index) => {
    const head = (index ? "b" : "a").repeat(40);
    const key = { issue: number, pull: number + 6, head, plan: { version: index + 1 },
      verification: { integration: (index ? "d" : "c").repeat(40), observedAt: "2026-11-28T09:00:00Z", expiresAt: "2026-11-29T09:00:00Z" } };
    const finding = { status: "pass", summary: "模型声称全部通过", evidence: [{ ref: "verification:77", quote: "来源不明" }] };
    return { number, pull: key.pull, head, issueUrl: `https://github.com/a/b/issues/${number}`,
      reviews: [{ key, status: "pass", current: false, verificationExpired: true,
        ...(index ? { evidenceSummary: { commands: [], unattributed: false,
          criteria: [{ criterion: "AC-1", description: "历史工单要求", passedTests: 3, outcome: "pass" }] } } : {}) },
        { key, current: true, status: "block", implementation: finding, requirements: { criteria: [{ ...finding, criterion: "AC-1" }] },
          evidenceSummary: { testAttribution: "issue-and-criterion-id", commands: [{ step: "check", exitCode: 0 }], unattributed: true, skipped: 2,
            criteria: [{ criterion: "AC-1", description: `工单要求${number}`, passedTests: index, outcome: index ? "partial" : "fail" },
              { criterion: "AC-2", description: "尚未运行", passedTests: 0 }] } }] };
  });
  renderDeliveryReviews(details, node, "flow", entries, () => assert.fail());
  const elements = details.all();
  const texts = elements.filter(item => item.tag === "textarea");
  assert.equal(texts.length, 2);
  for (const [index, text] of texts.entries()) {
    const entry = entries[index];
    assert.ok(entry);
    assert.equal(text.readOnly, true);
    assert.ok(text.value.includes(entry.issueUrl));
    assert.ok(text.value.includes(`Issue #${entry.number} · PR #${entry.pull} · 计划 v${index + 1}`));
    assert.ok(text.value.includes(entry.head));
    assert.ok(text.value.includes((index ? "d" : "c").repeat(40)));
    assert.ok(text.value.includes(`AC-1 · 验收要求摘要 · 工单要求${entry.number}`));
    assert.ok(text.value.includes(index ? "部分完成" : "失败"));
    assert.match(text.value, /有效期至 2026-11-29T09:00:00.000Z/);
    const tests = `标注本工单和该编号的通过用例 ${index} 个`;
    const integration = index ? "部分完成" : "失败";
    assert.ok(text.value.includes(`${tests}\n受控集成结果 · ${integration} · 需补齐或修复后重新核验`));
    assert.ok(text.value.includes(`[AC-1] [Issue #${entry.number}]`));
    assert.doesNotMatch(text.value, /工单归属需核对/);
    assert.match(text.value, /AC-2 · 验收要求摘要 · 尚未运行\n标注本工单和该编号的通过用例 0 个\n缺少该项受控集成证明/);
    assert.doesNotMatch(text.value, /当前专项通过|历史工单要求|同编号通过用例 3 个/);
    assert.match(text.value, /维护者请核对原工单/);
    assert.match(text.value, /既有受控清单/);
    assert.doesNotMatch(text.value, /模型声称|verification:77|来源不明/);
    assert.ok(!text.value.includes(`工单要求${index ? 47 : 48}`));
  }
  assert.deepEqual(elements.filter(item => item.tag === "a").map(item => item.href), entries.map(entry => entry.issueUrl));
  const content = elements.map(item => item.content).join("\n");
  assert.match(content, /npm run check · 退出码 0/);
  assert.match(content, /历史 · 证明已过期/);
  assert.match(content, /此回执未记录依据摘要/);
  assert.match(content, /历史工单要求\n同编号通过用例 3 个 · 工单归属需核对\n受控集成结果 · 通过/);
  assert.doesNotMatch(content, /(?:当前|当时)专项通过/);
  assert.match(content, /模型声称全部通过/);
  assert.match(content, /代码与测试质量/);
  assert.match(content, /需求与验收/);
  assert.equal(elements.some(item => item.tag === "button"), false);
  const failed = entries.map(entry => ({ ...entry, reviewFailed: true, verificationInactive: true,
    reviews: entry.reviews.map(review => ({ ...review, current: false })) }));
  renderDeliveryReviews(details, node, "flow", failed, () => assert.fail());
  const drafts = details.all().filter(item => item.tag === "textarea");
  assert.equal(drafts.length, 2);
  for (const draft of drafts) {
    assert.match(draft.value, /本轮复核失败/);
    assert.match(draft.value, /受控证明已失效/);
    assert.doesNotMatch(draft.value, /工单要求|受控集成提交|同编号通过用例/);
  }
});

test("超长复核阻塞保留完整结论，禁止只授权部分修复", () => {
  const head = "a".repeat(40);
  const hash = "b".repeat(64);
  const quality = { policy: 1, flowDigest: hash, batchDigest: hash };
  const pull: IssuePull = { number: 53, url: "https://github.com/a/b/pull/53", state: "OPEN", head, baseName: "main" };
  const issue: IssueDetail = { number: 47, url: "https://github.com/a/b/issues/47", title: "交付", body: "检查所有验收",
    assignees: ["member"], pulls: [pull], state: "OPEN" };
  const revision = issueRevision(issue);
  const claim: Claim = { ...issue, pull, requestId: "approved", claimedBy: "member", account: "member", phase: "submitted", syncedAt: 0,
    target: { branch: "feat/47-original", head }, delivery: { ...spec, baseRevision: head },
    approval: { flowId: "flow", planId: "plan", version: 1, issueRevision: revision, quality } };
  const finding = { status: "block" as const, summary: "独立阻塞".repeat(120), evidence: [] };
  const result = repairFromReceipt("a/b", claim, {
    packetId: hash, key: { repo: "a/b", issue: 47, issueRevision: revision, pull: 53, head,
      mergeBase: head, plan: { id: "plan", version: 1, quality } },
    status: "block", implementation: finding,
    requirements: { criteria: Array.from({ length: 10 }, (_, index) => ({ ...finding, criterion: `AC-${index + 1}` })) },
  });
  assert.deepEqual(result, { reason: "复核问题超过单次续修的内容限制。请核对完整复核记录。" });
});
