import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { diagnoseIsolationFailure, readIsolationEvidence, validIsolationDiagnostics, type IsolationEvidence } from "../../src/execution/isolation-evidence.mts";
import { createIssueDeveloper, IssueDeliveryFailed, IssueDeliverySourcesChanged } from "../../src/execution/issue/deliver.mts";
import { focusedIssueCheckFailure, issueCheckFailure } from "../../src/execution/issue/isolation.mts";

test("[AC-1] [Issue #453] 混合诊断只披露精确获批的安全位置并保留原退出分类", () => {
  const signal = new AbortController().signal;
  const files = ["src/worker.mts", "tests/worker.test.mts"];
  const raw = "src/worker.mts(3,4): error TS2322: private detail";
  const structured = "SOUFLOW_DIAGNOSTIC src/worker.mts:5:6 TS2345";
  const biome = "SOUFLOW_DIAGNOSTIC tests/worker.test.mts:7:8 BIOME:warning:lint/suspicious/noExplicitAny";
  const outside = [
    "src/private.mts(1,2): error TS2322: private detail",
    "SOUFLOW_DIAGNOSTIC src/worker.mts.extra.mts:3:4 TS2345",
    "SOUFLOW_DIAGNOSTIC tests/private.test.mts:5:6 BIOME:error:lint/suspicious/noExplicitAny",
  ];
  const read = (lines: string[], approved?: readonly string[]) =>
    diagnoseIsolationFailure({ code: 2, stdout: lines.join("\n") }, false, signal, 512, approved);
  const hidden = { step: "quality", outcome: "exit", exitCode: 2, diagnosticsIncomplete: true };
  const diagnostics = ["src/worker.mts:3:4 TS2322", "src/worker.mts:5:6 TS2345",
    "tests/worker.test.mts:7:8 BIOME:warning:lint/suspicious/noExplicitAny"];
  assert.deepEqual(read([...outside, raw, structured, biome, raw, structured,
    "SOUFLOW_DIAGNOSTIC src/worker.mts:3:4 TS2322"], files), { ...hidden, diagnostics });
  assert.deepEqual(read(outside, files), hidden);
  assert.deepEqual(read([raw, structured, biome], []), hidden);
  assert.deepEqual(read([raw, structured, biome]), { step: "quality", outcome: "exit", exitCode: 2, diagnostics });
  for (const invalid of [
    "src/../private.mts(1,2): error TS2322: detail",
    "SOUFLOW_DIAGNOSTIC src/../private.mts:1:2 TS2322",
    "src/worker.mts(0,2): error TS2322: detail",
    "src/worker.mts(1,9007199254740992): error TS2322: detail",
    "SOUFLOW_DIAGNOSTIC src/worker.mts:1:0 TS2322",
    "SOUFLOW_DIAGNOSTIC src/worker.mts:9007199254740992:2 BIOME:error:lint/suspicious/noExplicitAny",
    "SOUFLOW_DIAGNOSTIC src/worker.mts:1:2 TS2322 private detail",
  ]) {
    assert.deepEqual(read([invalid], [...files, "src/../private.mts"]), hidden);
  }
  const duplicate = 'SOUFLOW_JSCPD [["src/worker.mts:1-3","src/worker.mts:5-7"]]';
  assert.deepEqual(diagnoseIsolationFailure({ code: 1, stdout: duplicate }, false, signal, 512),
    { ...hidden, exitCode: 1 });
});

test("[AC-1] [Issue #453] 越界项不占用十六条或字节预算，合规项仍受原上限约束", () => {
  const signal = new AbortController().signal;
  const approved = "src/worker.mts";
  const allowed = "src/worker.mts(21,2): error TS2322: detail";
  const many = Array.from({ length: 16 }, (_, index) => `src/other.mts(${index + 1},1): error TS2345: detail`);
  const large = "SOUFLOW_DIAGNOSTIC src/other.mts:1:2 BIOME:error:lint/suspicious/noExplicitAny";
  for (const [prefix, limit] of [[many, 1024], [[large], 80]] as const) {
    const error = { code: 1, stdout: [...prefix, allowed].join("\n") };
    const result = diagnoseIsolationFailure(error, false, signal, limit, [approved]);
    assert.deepEqual(result, { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true,
      diagnostics: ["src/worker.mts:21:2 TS2322"] });
    const bounded = diagnoseIsolationFailure(error, false, signal, limit, [approved, "src/other.mts"]);
    assert.equal(bounded.diagnosticsIncomplete, true);
    assert.equal(bounded.diagnostics?.length, prefix.length);
    assert.equal(bounded.diagnostics?.includes("src/worker.mts:21:2 TS2322"), false);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded.diagnostics)) <= limit);
  }
});

test("[AC-1] [Issue #453] 生产检查缺少范围时隐藏位置，专项诊断及断言只使用本次测试文件", () => {
  const signal = new AbortController().signal;
  const path = "tests/worker.test.mts";
  const error = { code: 1, stdout: [
    "src/worker.mts(1,2): error TS2322: detail",
    "tests/other.test.mts(3,4): error TS2345: detail",
    `SOUFLOW_DIAGNOSTIC ${path}:5:6 BIOME:error:lint/suspicious/noExplicitAny`,
  ].join("\n") };
  const missing = issueCheckFailure(error, false, signal).failure;
  assert.deepEqual(missing, { stage: "tests", reason: "check-failed",
    isolation: { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true } });
  const focused = focusedIssueCheckFailure(error, signal, [path]).failure;
  assert.deepEqual(focused, { ...missing, isolation: { ...missing.isolation,
    diagnostics: [`${path}:5:6 BIOME:error:lint/suspicious/noExplicitAny`] } });
  const assertion = (file: string) => focusedIssueCheckFailure({ code: 1,
    stdout: JSON.stringify([{ path: file, line: 9, column: 2 }]) }, signal, [path]).failure.isolation;
  assert.deepEqual(assertion(path)?.diagnostics, [`${path}:9:2 TEST:ERR_ASSERTION`]);
  assert.equal(assertion("tests/other.test.mts")?.diagnostics, undefined);
  assert.equal(issueCheckFailure(error, true, signal).failure.isolation?.diagnostics, undefined);
});

test("[AC-2] [Issue #453] 本机重试入口允许获批修改和新建文件的诊断继续，越界回执在开工前被拒绝", async t => {
  const modified = "src/worker.mts";
  const created = "tests/worker.test.mts";
  const readOnly = "src/execution/code-worker/pool.mts";
  const otherCreation = "tests/other.test.mts";
  const root = await mkdtemp(join(tmpdir(), "souflow-isolation-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events: string[] = [];
  type Monitor = Parameters<typeof createIssueDeveloper>[0];
  const monitor = {
    begin(_input: Parameters<Monitor["begin"]>[0]) {
      events.push("begin");
      return { finish(state: string) { events.push(state); } };
    },
  } as Monitor;
  const prepare = createIssueDeveloper(monitor, {
    root, image: "unused-test-image", timeoutMs: 1000, createFilesAllowed: [created, otherCreation],
  });
  type RetryInput = Parameters<typeof prepare>[0];
  const checkoutReached = new IssueDeliveryFailed({ stage: "checkout", reason: "unavailable" });
  const publisher: Pick<RetryInput["publisher"], "checkout"> = {
    async checkout() {
      events.push("checkout");
      throw checkoutReached;
    },
  };
  const signal = new AbortController().signal;
  const connected = {} as Parameters<typeof prepare>[1];
  const spec: Pick<RetryInput["spec"], "files" | "createFiles" | "sourcePaths" | "baseRevision" | "instructions"> = {
    files: [modified], createFiles: [created], sourcePaths: [readOnly], baseRevision: "a".repeat(40),
    instructions: "重试隔离质量检查失败的工单。",
  };
  const retry = (isolation: IsolationEvidence) => prepare({
    number: 453, flowId: "isolation-retry", planVersion: 1, branch: "issue-453", upstream: [],
    publisher: publisher as RetryInput["publisher"], spec: spec as RetryInput["spec"],
    previousFailure: { stage: "tests", reason: "check-failed", isolation },
  }, connected, signal);
  const evidence = { step: "quality", outcome: "exit", exitCode: 1, diagnostics: [
    "src/worker.mts:1:2 TS2322",
    "tests/worker.test.mts:3:4 BIOME:error:lint/suspicious/noExplicitAny",
  ] } as const;
  for (const line of ["src/private.mts:1:2 TS2322", "src/private.mts:3:4 BIOME:warning:lint/suspicious/noExplicitAny",
    `${readOnly}:5:6 TS2345`, `${otherCreation}:7:8 TEST:ERR_ASSERTION`]) {
    const mixed = { ...evidence, diagnostics: [...evidence.diagnostics, line], diagnosticsIncomplete: true as const };
    assert.deepEqual(readIsolationEvidence(mixed), mixed);
    await assert.rejects(retry(mixed), IssueDeliverySourcesChanged);
    assert.deepEqual(events, []);
    assert.deepEqual(await readdir(root), []);
  }

  await assert.rejects(retry(evidence), error => error === checkoutReached);
  assert.deepEqual(events, ["begin", "checkout", "failed"]);
});

test("[AC-2] [Issue #523] 混合越界、显式不完整和仅退出码回执逐例保留可证明的诊断", () => {
  const path = "tests/worker.test.mts";
  const approved = `${path}(2,14): error TS2322: SENSITIVE_DETAIL`;
  const outside = "tests/unapproved.test.mts(3,4): error TS2322: SENSITIVE_DETAIL";
  const signal = new AbortController().signal;
  const exit = { step: "quality", outcome: "exit", exitCode: 2 } as const;
  const incomplete = { ...exit, diagnosticsIncomplete: true } as const;
  const located = { ...incomplete, diagnostics: [`${path}:2:14 TS2322`] };
  for (const [name, stdout, expected] of [
    ["混合越界", `${outside}\n${approved}`, located],
    ["全部越界", outside, incomplete],
    ["显式不完整", `${approved}\nSOUFLOW_DIAGNOSTICS_INCOMPLETE`, located],
    ["仅退出码", "", exit],
  ] as const) {
    const failure = issueCheckFailure({ code: 2, stdout }, false, signal, [path]).failure;
    assert.deepEqual(failure, { stage: "tests", reason: "check-failed", isolation: expected }, name);
    const saved = JSON.stringify(failure);
    assert.doesNotMatch(saved, /unapproved\.test\.mts|SENSITIVE_DETAIL/, name);
    assert.deepEqual(readIsolationEvidence(JSON.parse(saved).isolation), expected, name);
  }
});

test("[AC-2] [Issue #453] 无名单回读兼容旧数据并独立解析跨路径 TS2322", () => {
  const evidence = diagnoseIsolationFailure({ code: 2,
    stdout: "src/example.mts(3,4): error TS2322: private detail" }, false, new AbortController().signal, 512);
  assert.deepEqual(evidence, { step: "quality", outcome: "exit", exitCode: 2,
    diagnostics: ["src/example.mts:3:4 TS2322"] });
  assert.deepEqual(readIsolationEvidence(evidence), evidence);
  assert.equal(validIsolationDiagnostics(evidence), true);
  assert.equal(validIsolationDiagnostics(evidence, ["src/worker.mts"]), false);
});

test("[AC-2] [Issue #451] 两端按授权独立筛选，越界位置在失败回执和重读结果中均不可见", () => {
  const left = "src/code/a.mts:1-8";
  const right = "src/b.mts:11-18";
  const report = `SOUFLOW_JSCPD ${JSON.stringify([[left, right]])}`;
  const read = (paths: string[]) => diagnoseIsolationFailure({ code: 1, stdout: report }, false, new AbortController().signal, 512, paths);
  for (const [file, expected] of [["src/code/a.mts", left], ["src/b.mts", right]] as const) {
    const evidence = read([file]);
    assert.deepEqual(evidence, { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true,
      diagnostics: [`${expected} JSCPD:NEW ?`] });
    assert.deepEqual(readIsolationEvidence(evidence), evidence);
    assert.equal(readIsolationEvidence({ ...evidence, diagnosticsIncomplete: undefined }), undefined);
  }
  assert.deepEqual(read([]), { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true });
  const full = read(["src/code/a.mts", "src/b.mts"]);
  for (const extension of ["tsx", "jsx", "cts", "cjs"]) {
    const stdout = `${report.replace("b.mts", `b.${extension}`)}\nSOUFLOW_ASSERTIONS null\n`;
    assert.deepEqual(diagnoseIsolationFailure({ code: 1, stdout }, false, new AbortController().signal, 512, ["src/code/a.mts"]),
      read(["src/code/a.mts"]));
  }
  assert.deepEqual(full.diagnostics, [`${left} JSCPD:NEW ${right}`]);
  assert.deepEqual(readIsolationEvidence(full), full);
  assert.equal(readIsolationEvidence({ ...full, exitCode: 2 }), undefined);
  assert.equal(readIsolationEvidence({ ...full, diagnostics: [...full.diagnostics, "src/b.mts:2:3 TS1234"] }), undefined);
});

test("[AC-2] [Issue #451] 损坏、混合、截断、重复或超限的查重报告不能改变退出判定", () => {
  const signal = new AbortController().signal;
  const paths = ["src/file.mts"];
  const pair = ["src/file.mts:1-6", "src/file.mts:2-7"];
  const marker = (rows: unknown) => `SOUFLOW_JSCPD ${JSON.stringify(rows)}`;
  const valid = marker([pair]);
  for (const stdout of [valid.slice(0, -1), `${valid}\n${valid}`, `${valid}\nSOUFLOW_DIAGNOSTICS_INCOMPLETE`,
    `${valid}\nSOUFLOW_ASSERTIONS [{"path":"tests/a.test.mts","line":1,"column":2}]`,
    `${valid}\nSOUFLOW_ASSERTIONS null\nSOUFLOW_ASSERTIONS null`,
    marker([]), marker(Array(17).fill(pair)), marker([[...pair, "extra"]]), marker([pair, null]),
    ...["src/../secret.mts:2-7", "src/file.mts:0-1", "src/file.mts:9-1", "src/file.mts:1-9007199254740992",
      "src/file.mts:1-6\nsecret", "tests/private.mts:1-6"].map(bad => marker([[pair[0], bad]]))]) {
    assert.deepEqual(diagnoseIsolationFailure({ code: 1, stdout }, false, signal, 512, paths),
      { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true });
  }
  const fail = { code: 1, stdout: valid };
  assert.equal(diagnoseIsolationFailure(fail, false, signal, 20, paths).diagnosticsIncomplete, true);
  assert.equal(diagnoseIsolationFailure(fail, true, signal, 512, paths).diagnostics, undefined);
  assert.equal(diagnoseIsolationFailure({ ...fail, code: 125 }, false, signal, 512, paths).outcome, "infrastructure");
  assert.equal(diagnoseIsolationFailure({ ...fail, code: 0 }, false, signal, 512, paths).diagnostics, undefined);
  assert.equal(diagnoseIsolationFailure({ code: 1, stderr: valid }, false, signal, 512, paths).diagnostics, undefined);
  assert.equal(diagnoseIsolationFailure({ code: 1, stdout: `SOUFLOW_DIAGNOSTIC ${pair.join(" JSCPD:NEW ")}` },
    false, signal, 512, paths).diagnostics, undefined);
});

test("AC-3 隔离失败仅保留限长、脱敏的检查诊断标题", () => {
  const limit = readCodeWorkerConfig({ SOULFLOW_CODE_WORKER_DIAGNOSTIC_MAX_BYTES: "512" }).diagnosticMaxBytes;
  const error = Object.assign(new Error("检查失败"), {
    code: 2,
    stdout: [
      "src/example.mts(3,4): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  const token = 'ghp_12345678901234567890';",
      "src/secret.mts(4,5): error TS2345: Authorization: Bearer ghp_12345678901234567890",
    ].join("\n"),
    stderr: "ordinary output that may contain source text",
  });
  const evidence = diagnoseIsolationFailure(error, false, new AbortController().signal, limit);
  assert.equal(evidence.step, "quality");
  assert.equal(evidence.outcome, "exit");
  assert.equal(evidence.exitCode, 2);
  assert.equal(evidence.diagnostics?.length, 2);
  assert.match(evidence.diagnostics?.[0] ?? "", /TS2322/);
  assert.equal(evidence.diagnostics?.[0], "src/example.mts:3:4 TS2322");
  assert.doesNotMatch(JSON.stringify(evidence), /ghp_12345678901234567890|ordinary output|const token/);
  assert.deepEqual(readIsolationEvidence(evidence, limit), evidence);
  assert.ok(Buffer.byteLength(JSON.stringify(evidence.diagnostics)) <= limit);
});

test("AC-3 依赖安装、超时、取消与 Docker 基础设施错误分类准确且不保留安装输出", () => {
  const signal = new AbortController().signal;
  assert.deepEqual(diagnoseIsolationFailure(Object.assign(new Error(), { code: 1, stdout: "private npm output" }), true, signal),
    { step: "dependencies", outcome: "exit", exitCode: 1 });
  assert.deepEqual(diagnoseIsolationFailure(Object.assign(new Error(), { code: 125 }), false, signal),
    { step: "quality", outcome: "infrastructure", exitCode: 125 });
  assert.deepEqual(diagnoseIsolationFailure(Object.assign(new Error(), { killed: true }), false, signal),
    { step: "quality", outcome: "infrastructure" });

  const cancelled = new AbortController();
  cancelled.abort(new Error("cancelled"));
  assert.deepEqual(diagnoseIsolationFailure(new Error(), false, cancelled.signal),
    { step: "quality", outcome: "cancelled" });

  const timeout = new AbortController();
  timeout.abort(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
  assert.deepEqual(diagnoseIsolationFailure(new Error(), false, timeout.signal),
    { step: "quality", outcome: "timeout" });
});

test("AC-3 拒绝超长或与退出检查不一致的诊断回执", () => {
  assert.equal(readIsolationEvidence({ step: "quality", outcome: "exit", exitCode: 2,
    diagnostics: ["x".repeat(513) + " error TS2322:"] }, 512), undefined);
  assert.equal(readIsolationEvidence({ step: "dependencies", outcome: "exit", exitCode: 2,
    diagnostics: ["error TS2322: failure"] }), undefined);
  assert.equal(readIsolationEvidence({ step: "quality", outcome: "infrastructure", exitCode: 125,
    diagnostics: ["error TS2322: failure"] }), undefined);
});

test("AC-3 单条诊断超上限时继续保留后续合规诊断", () => {
  const long = `src/${"x".repeat(700)}.mts(1,1): error TS2322: detail`;
  const short = "src/valid.mts(2,3): error TS2345: detail";
  const error = Object.assign(new Error(), { code: 2, stdout: `${long}\n${short}` });
  const evidence = diagnoseIsolationFailure(error, false, new AbortController().signal, 256);
  assert.deepEqual(evidence.diagnostics, ["src/valid.mts:2:3 TS2345"]);
});

test("集成检查回执绑定原 PR 与实际候选头，兼容没有候选头的旧回执", () => {
  const reviewCheckout = { head: "a".repeat(40), base: "main", tree: "b".repeat(40), integrationRevision: "c".repeat(40) };
  const evidence = { step: "quality", outcome: "exit", exitCode: 1, reviewCheckout };
  assert.deepEqual(readIsolationEvidence(evidence), evidence);
  const candidateHead = "d".repeat(40);
  const integrated = { ...evidence, reviewCheckout: { ...reviewCheckout, candidateHead } };
  assert.deepEqual(readIsolationEvidence(integrated), integrated);
  assert.equal(readIsolationEvidence({ ...evidence, reviewCheckout: { ...reviewCheckout, candidateHead: "invalid" } }), undefined);
  assert.equal(readIsolationEvidence({ ...evidence,
    reviewCheckout: { ...reviewCheckout, integrationRevision: undefined, candidateHead } }), undefined);
});
