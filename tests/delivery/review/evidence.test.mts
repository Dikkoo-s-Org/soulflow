import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFocusedTests } from "../../../src/execution/issue/validation-output.mts";
import { deliveryValidationEvidence, missingReviewEvidence } from "../../../src/workbench/issue/validation-evidence.mts";
import { type DeliveryReviewPacket, deliveryReviewEligibility, reviewDelivery } from "../../../src/planning/delivery-review.mts";
import { packet, code, requirements, runReviews, expectedReceipt, editReply } from "./fixtures.mts";

test("额外属性使该侧结论缺席，另一侧的完整回执决定整体状态", async t => {
  const cases = [
    ["implementation", "实现顶层", []],
    ["implementation", "实现引文", ["evidence", 0]],
    ["requirements", "需求顶层", []],
    ["requirements", "需求验收项", ["criteria", 0]],
    ["requirements", "需求引文", ["criteria", 0, "evidence", 0]],
  ] as const;
  for (const [axis, label, path] of cases) {
    const invalid = editReply(axis === "implementation" ? code() : requirements(), path, item => { item.extra = true; });
    for (const status of ["pass", "block"] as const) {
      await t.test(`${label}多一个属性，对侧 ${status}`, async () => {
        const overall = status === "pass" ? "incomplete" : "block";
        if (axis === "implementation") {
          const valid = requirements(status);
          assert.deepEqual(await runReviews(invalid, valid), expectedReceipt(overall, undefined, valid));
        } else {
          const valid = code(status);
          assert.deepEqual(await runReviews(valid, invalid), expectedReceipt(overall, valid));
        }
      });
    }
  }
});

test("缺少必填说明或引文为数字时只保留合法侧", async t => {
  for (const axis of ["implementation", "requirements"] as const) {
    const isCode = axis === "implementation";
    const raw = isCode ? code() : requirements();
    const findingPath = isCode ? [] : ["criteria", 1];
    const quotePath = [...findingPath, "evidence", isCode ? 0 : 1];
    const review = (reply: string) => isCode ? runReviews(reply, requirements()) : runReviews(code(), reply);
    const incomplete = isCode ? expectedReceipt("incomplete", undefined, requirements()) : expectedReceipt("incomplete", code());
    await t.test(`${axis} 缺少 summary`, async () => {
      const missing = editReply(raw, findingPath, item => { delete item.summary; });
      assert.deepEqual(await review(missing), incomplete);
    });
    await t.test(`${axis} 同一引文的字符串有效、数字无效`, async () => {
      const valid = editReply(raw, quotePath, item => { item.quote = "403"; });
      assert.deepEqual(await review(valid), expectedReceipt("pass", isCode ? valid : code(), isCode ? requirements() : valid));
      const numeric = editReply(valid, quotePath, item => { item.quote = 403; });
      assert.deepEqual(await review(numeric), incomplete);
    });
  }
});

test("实现和需求分别复核，同一快照上任一维度拦截都不能通过", async () => {
  for (const [implementation, product] of [["pass", "pass"], ["block", "pass"], ["pass", "block"]] as const) {
    const seen: DeliveryReviewPacket[] = [];
    const receipt = await reviewDelivery(packet, async (axis, snapshot) => {
      seen.push(snapshot);
      return axis === "implementation" ? code(implementation) : requirements(product);
    }, new AbortController().signal);
    assert.deepEqual(seen, [packet, packet]);
    assert.notEqual(seen[0], seen[1]);
    const status = implementation === "pass" && product === "pass" ? "pass" : "block";
    assert.deepEqual(receipt, expectedReceipt(status, code(implementation), requirements(product)));
  }
});

test("引用其它验收项的测试或不存在的代码时保留可信的一侧，不能标记通过", async () => {
  const signal = new AbortController().signal;
  const wrongTest = await reviewDelivery(packet, async axis => axis === "implementation" ? code() : requirements("pass", true), signal);
  assert.deepEqual(wrongTest, expectedReceipt("incomplete", code()));
  const falseCode = await reviewDelivery(packet, async axis => axis === "implementation" ? code().replace("return deny()", "return allow()") : requirements(), signal);
  assert.deepEqual(falseCode, expectedReceipt("incomplete", undefined, requirements()));
});

test("同一个文件的两处有效引文可并存，重复同一引文仍会被拦截", async () => {
  const signal = new AbortController().signal;
  const excerpt = { ref: "src/devices.mts", quote: "return deny()" };
  const withQuotes = (quote: string) => JSON.stringify({ ...JSON.parse(code()), evidence: [excerpt, { ...excerpt, quote }] });
  const distinct = await reviewDelivery(packet, async axis => axis === "implementation" ? withQuotes("isRevoked") : requirements(), signal);
  assert.equal(distinct.status, "pass");
  const duplicate = await reviewDelivery(packet, async axis => axis === "implementation" ? withQuotes(excerpt.quote) : requirements(), signal);
  assert.equal(duplicate.status, "incomplete");
});

test("同一 PR 的新提交或验收版本变化产生不同的复核标识", async () => {
  const run = async () => undefined;
  const signal = new AbortController().signal;
  const first = await reviewDelivery(packet, run, signal);
  const head = await reviewDelivery({ ...packet, key: { ...packet.key, head: "e".repeat(40) } }, run, signal);
  const plan = await reviewDelivery({ ...packet, key: { ...packet.key, plan: { ...packet.key.plan, version: 3 } } }, run, signal);
  assert.equal(new Set([first.packetId, head.packetId, plan.packetId]).size, 3);
});

const evidenceIssue = 494;
const focusedPath = "tests/focused.test.mjs";
const secondPath = "tests/second.test.mjs";
const evidenceScope = { request: packet.request, criteria: packet.criteria.filter(item => item.criterion === "AC-1"),
  files: [focusedPath, secondPath] };

function runFocusedFixture(t: TestContext, body: string) {
  const cwd = mkdtempSync(join(tmpdir(), "souflow-review-evidence-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "tests"));
  writeFileSync(join(cwd, focusedPath), `import test, { describe } from "node:test";\n${body}`);
  const reporter = fileURLToPath(new URL("../../../src/execution/issue/acceptance-reporter.mjs", import.meta.url));
  // 子进程需要独立测试运行器，继承父进程标记会让 Node 跳过嵌套执行。
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", `--test-reporter=${reporter}`, focusedPath], { cwd, env, encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

function currentEvidence(output: string, expected = [focusedPath], reported = expected) {
  const head = packet.key.head;
  return deliveryValidationEvidence({ head, passingTests: [], validation: {
    commands: [{ step: "focused", exitCode: 0 }], testFiles: reported, skipped: [], ...readFocusedTests(output, reported),
  } }, head, evidenceScope, new Set(expected), evidenceIssue);
}

test("[AC-2] [Issue #494] 实际叶子事件按工单归属并单列无关跳过", t => {
  assert.equal(evidenceScope.criteria.length, 1);
  const run = runFocusedFixture(t, `
    test("[AC-1] [Issue #494] 父用例", async t => {
      await t.test("[AC-1] [Issue #494] 实际通过的叶子", () => {});
      await t.test("[AC-9] [Issue #494] 范围外对照", { skip: true }, () => {});
    });
  `);
  assert.equal(run.status, 0, run.stderr);
  const result = currentEvidence(run.stdout);
  assert.equal(result.diagnostic, undefined);
  assert.equal(result.counts.get("AC-1"), 1);
  assert.equal(result.unrelatedSkipped, 1);
  assert.match(result.evidence.find(item => item.kind === "verification" && item.criteria.includes("AC-1"))?.text ?? "", /实际通过的叶子/u);
});

test("[AC-2] [Issue #494] 同项通过无法抵消必测跳过或待办", t => {
  for (const option of ["skip", "todo"]) {
    const run = runFocusedFixture(t, `
      test("[AC-1] [Issue #494] 通过的场景", () => {});
      test("[AC-1] [Issue #494] 尚未验证的场景", { ${option}: "需要设备" }, () => {});
    `);
    assert.equal(run.status, 0, run.stderr);
    const result = currentEvidence(run.stdout);
    assert.equal(result.counts.get("AC-1"), undefined);
    assert.ok(result.evidence.some(item => item.kind === "verification" && item.outcome === "partial" && item.criteria.includes("AC-1")));
    const missing = missingReviewEvidence(evidenceScope, [{ criterion: "AC-1", passedTests: 0 }], [result], evidenceIssue);
    assert.match(missing[0]?.items.join("\n") ?? "", /必测用例跳过或待办，请补跑/u);
  }
});

test("[AC-2] [Issue #494] 套件标题、错绑和身份不明的跳过无法提供通过依据", t => {
  const wrong = runFocusedFixture(t, `
    describe("[AC-1] [Issue #494] 套件", () => {
      test("无编号叶子", () => {});
      test("[AC-1] [Issue #493] 其他工单的叶子", () => {});
    });
  `);
  assert.equal(wrong.status, 0, wrong.stderr);
  const mismatched = currentEvidence(wrong.stdout);
  assert.equal(mismatched.counts.get("AC-1"), undefined);
  assert.match(mismatched.problems.get("AC-1") ?? "", /标注不匹配/u);
  const mixed = runFocusedFixture(t, `
    test("AC-1 旧用例", () => {});
    test("[AC-1] [Issue #493] 其他工单", () => {});
    test("[AC-1] [Issue #494] 本单用例", () => {});
  `);
  assert.equal(currentEvidence(mixed.stdout).counts.get("AC-1"), 1);
  const unknown = runFocusedFixture(t, `
    test("[AC-1] [Issue #494] 完整对照", () => {});
    test("归属不明的用例", { skip: true }, () => {});
  `);
  assert.equal(unknown.status, 0, unknown.stderr);
  const evidence = currentEvidence(unknown.stdout);
  assert.equal(evidence.counts.get("AC-1"), undefined);
  assert.match(evidence.diagnostic ?? "", /验收归属不明/u);
});

test("[AC-2] [Issue #494] 旧报告、删减明细、漏跑文件及失败运行被拦截", t => {
  const complete = runFocusedFixture(t, `
    test("[AC-1] [Issue #494] 完整对照", () => {});
    test("[AC-9] [Issue #494] 对照跳过", { skip: true }, () => {});
  `);
  assert.equal(complete.status, 0, complete.stderr);
  const { events, ...legacy } = JSON.parse(complete.stdout) as { events: unknown[] };
  assert.ok(events.length > 1);
  assert.equal(currentEvidence(complete.stdout).counts.get("AC-1"), 1);
  const failed = runFocusedFixture(t, `
    test("[AC-1] [Issue #494] 实际通过", () => {});
    test("[AC-1] [Issue #494] 实际失败", () => { throw Error("fixture failed"); });
  `);
  assert.equal(failed.status, 1);
  const old = JSON.parse(complete.stdout);
  for (const evidence of [currentEvidence(JSON.stringify({ passed: old.passed, nodeVersion: old.nodeVersion })),
    currentEvidence(JSON.stringify(legacy)),
    currentEvidence(JSON.stringify({ ...legacy, events: events.slice(0, -1) })), currentEvidence(failed.stdout),
    currentEvidence(complete.stdout, [focusedPath, secondPath], [focusedPath]),
    currentEvidence(complete.stdout, [focusedPath, secondPath])]) {
    assert.ok(evidence.diagnostic);
    assert.equal(evidence.counts.get("AC-1"), undefined);
  }
});

test("[AC-2] [Issue #494] 错仓回执、PR 文案、评论和绿色 CI 无法提供逐项通过依据", async () => {
  const signal = new AbortController().signal;
  const review = async (axis: "implementation" | "requirements") => axis === "implementation" ? code() : requirements();
  const accepted = await reviewDelivery(packet, review, signal);
  assert.equal(accepted.status, "pass");
  assert.equal(deliveryReviewEligibility({ ...packet.key, repo: "other/repository" }, accepted).eligible, false);
  for (const text of ["PR 文案称验收完成", "评论称验收完成", "GitHub CI SUCCESS"]) {
    const snapshot = { ...packet, evidence: [...packet.evidence.filter(item => item.kind !== "verification"),
      { id: "verification:generic", kind: "verification" as const, criteria: [], text }] };
    assert.equal((await reviewDelivery(snapshot, review, signal)).status, "incomplete");
  }
});
