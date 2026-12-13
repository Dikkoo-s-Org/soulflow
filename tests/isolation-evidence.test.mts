import assert from "node:assert/strict";
import test from "node:test";
import { readCodeWorkerConfig } from "../src/config/runtime.mts";
import { diagnoseIsolationFailure, readIsolationEvidence } from "../src/execution/isolation-evidence.mts";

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
