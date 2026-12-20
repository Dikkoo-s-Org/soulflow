import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCodeWorkerConfig } from "../../src/config/runtime.mts";
import { describeIsolationEvidence, diagnoseIsolationFailure, readIsolationEvidence, validIsolationDiagnostics, type IsolationEvidence } from "../../src/execution/isolation-evidence.mts";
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
  const hidden = { step: "quality", outcome: "exit", exitCode: 2, diagnosticsIncomplete: true,
    diagnosticsIncompleteReasons: ["outside-scope"] };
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
    assert.deepEqual(read([invalid], [...files, "src/../private.mts"]),
      { ...hidden, diagnosticsIncompleteReasons: ["parse-failed"] });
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
      diagnostics: ["src/worker.mts:21:2 TS2322"], diagnosticsIncompleteReasons: ["outside-scope"] });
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
    isolation: { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true,
      diagnosticsIncompleteReasons: ["outside-scope"] } });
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
  const hidden = { ...incomplete, diagnosticsIncompleteReasons: ["outside-scope"] };
  const located = { ...incomplete, diagnostics: [`${path}:2:14 TS2322`] };
  for (const [name, stdout, expected] of [
    ["混合越界", `${outside}\n${approved}`, { ...located, ...hidden }],
    ["全部越界", outside, hidden],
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
      diagnostics: [`${expected} JSCPD:NEW ?`], diagnosticsIncompleteReasons: ["outside-scope"] });
    assert.deepEqual(readIsolationEvidence(evidence), evidence);
    assert.equal(readIsolationEvidence({ ...evidence, diagnosticsIncomplete: undefined }), undefined);
  }
  assert.deepEqual(read([]), { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true,
    diagnosticsIncompleteReasons: ["outside-scope"] });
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
    const reasons = stdout.includes("SOUFLOW_DIAGNOSTICS_INCOMPLETE") ? undefined
      : [stdout === marker(Array(17).fill(pair)) ? "count-limit" : "parse-failed"];
    assert.deepEqual(diagnoseIsolationFailure({ code: 1, stdout }, false, signal, 512, paths),
      { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true,
        ...(reasons ? { diagnosticsIncompleteReasons: reasons } : {}) });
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

test("[AC-1] [Issue #546] 过滤去重后独立核对条数和字节预算，保留安全位置及有序原因", () => {
  const path = "src/worker.mts";
  const signal = new AbortController().signal;
  const raw = (line: number, file = path) => `${file}(${line},1): error TS2322: PRIVATE_DETAIL`;
  const read = (rows: string[], limit = 4096) => diagnoseIsolationFailure({ code: 2, stdout: rows.join("\n") },
    false, signal, limit, [path]);
  const rows = Array.from({ length: 17 }, (_, index) => raw(index + 1));
  const retained = Array.from({ length: 16 }, (_, index) => `${path}:${index + 1}:1 TS2322`);
  const bytes = Buffer.byteLength(JSON.stringify(retained));
  const exit = { step: "quality", outcome: "exit", exitCode: 2 } as const;
  const partial = { ...exit, diagnosticsIncomplete: true } as const;
  assert.deepEqual(read(rows), { ...partial, diagnostics: retained, diagnosticsIncompleteReasons: ["count-limit"] });
  assert.deepEqual(read([...rows.slice(0, 16), raw(1)], bytes), { ...exit, diagnostics: retained });
  const outside = raw(3, "src/private.mts");
  assert.deepEqual(read([raw(1), outside, raw(2), outside, raw(3)]), { ...partial,
    diagnostics: retained.slice(0, 3), diagnosticsIncompleteReasons: ["outside-scope"] });
  assert.deepEqual(read([...Array<string>(40).fill(outside), raw(1), raw(1)], 64), { ...partial,
    diagnostics: retained.slice(0, 1), diagnosticsIncompleteReasons: ["outside-scope"] });
  const small = Buffer.byteLength(JSON.stringify(retained.slice(0, 1)));
  assert.deepEqual(read([raw(100000), raw(1)], small), { ...partial, diagnostics: retained.slice(0, 1),
    diagnosticsIncompleteReasons: ["byte-limit"] });
  const global = "error TS18003: PRIVATE_DETAIL";
  const malformed = "SOUFLOW_DIAGNOSTIC src/worker.mts:bad:1 TS2322 PRIVATE_DETAIL";
  assert.deepEqual(read([global]), { ...partial, diagnosticsIncompleteReasons: ["no-location"] });
  assert.deepEqual(read([malformed]), { ...partial, diagnosticsIncompleteReasons: ["parse-failed"] });
  const both = read(rows, bytes);
  assert.equal(Buffer.byteLength(JSON.stringify(both.diagnostics)), bytes);
  assert.deepEqual(both, { ...partial, diagnostics: retained, diagnosticsIncompleteReasons: ["count-limit", "byte-limit"] });
  const mixed = read([global, malformed, outside, ...rows, ...rows, outside, global], bytes);
  assert.deepEqual(mixed, { ...partial, diagnostics: retained,
    diagnosticsIncompleteReasons: ["count-limit", "byte-limit", "outside-scope", "parse-failed", "no-location"] });
  assert.deepEqual(readIsolationEvidence(mixed, bytes), mixed);
  assert.doesNotMatch(JSON.stringify(mixed) + describeIsolationEvidence(mixed), /private\.mts|PRIVATE_DETAIL|error TS18003:/);
});

test("[AC-2] [Issue #546] 原因回读复制排序并拒绝矛盾，旧回执保持原有形状", () => {
  const exit = { step: "quality", outcome: "exit", exitCode: 2 } as const;
  const incomplete = { ...exit, diagnosticsIncomplete: true } as const;
  const diagnostics = Array.from({ length: 16 }, (_, index) => `src/worker.mts:${index + 1}:1 TS2322`);
  const reasons = ["count-limit", "byte-limit", "outside-scope", "parse-failed", "no-location"];
  const input = { ...incomplete, diagnostics, diagnosticsIncompleteReasons: [...reasons].reverse() };
  const restored = readIsolationEvidence(input, 4096);
  assert.ok(restored);
  assert.notEqual(restored.diagnosticsIncompleteReasons, input.diagnosticsIncompleteReasons);
  assert.deepEqual(restored.diagnosticsIncompleteReasons, reasons);
  assert.deepEqual(readIsolationEvidence(JSON.parse(JSON.stringify(restored)), 4096), restored);
  assert.equal(describeIsolationEvidence(restored), ["隔离质量检查", "命令失败", "退出码 2", "诊断条数达到上限",
    "诊断超过字节预算", "文件不在许可范围", "诊断解析失败", "没有可披露位置", ...diagnostics].join(" · "));
  const legacy: IsolationEvidence[] = [exit, incomplete, { ...incomplete, diagnostics: diagnostics.slice(0, 1) }];
  for (const old of legacy) {
    const saved = readIsolationEvidence(JSON.parse(JSON.stringify(old)));
    assert.ok(saved);
    assert.equal(saved.diagnosticsIncompleteReasons, undefined);
    assert.doesNotMatch(describeIsolationEvidence(saved), /诊断条数|字节预算|许可范围|解析失败|没有可披露/);
    assert.deepEqual(saved, old);
  }
  for (const invalid of [null, false, "byte-limit", {}, [], [null], ["unknown"], ["PRIVATE_DETAIL"],
    ["byte-limit", "byte-limit"], [...reasons, "extra"]]) {
    assert.equal(readIsolationEvidence({ ...incomplete, diagnosticsIncompleteReasons: invalid }), undefined);
  }
  const valid = { ...incomplete, diagnosticsIncompleteReasons: ["byte-limit"] };
  for (const change of [{ diagnosticsIncomplete: undefined }, { diagnosticsIncomplete: false }, { step: "dependencies" },
    { outcome: "timeout", exitCode: undefined }, { outcome: "cancelled", exitCode: undefined }, { outcome: "infrastructure" },
    { exitCode: undefined }, { exitCode: 0 }, { exitCode: 125 }, { exitCode: 1.5 },
    { diagnosticsIncompleteReasons: ["count-limit"] },
    { diagnosticsIncompleteReasons: ["count-limit"], diagnostics: diagnostics.slice(0, 15) }]) {
    assert.equal(readIsolationEvidence({ ...valid, ...change }), undefined);
  }
});

test("[AC-1] [Issue #546] 查重沿用整份报告条数和字节上限，正常报告保留成对位置", () => {
  const signal = new AbortController().signal;
  const pair = ["src/worker.mts:1-6", "src/worker.mts:8-13"];
  const read = (json: string, limit: number) => diagnoseIsolationFailure({ code: 1, stdout: `SOUFLOW_JSCPD ${json}` },
    false, signal, limit, ["src/worker.mts"]);
  const exit = { step: "quality", outcome: "exit", exitCode: 1 } as const;
  const diagnostics = [pair.join(" JSCPD:NEW ")];
  const bytes = Buffer.byteLength(JSON.stringify(diagnostics));
  assert.deepEqual(read(JSON.stringify([pair]), bytes), { ...exit, diagnostics });
  for (const [json, limit, reason] of [
    [JSON.stringify(Array(17).fill(pair)), 4096, "count-limit"],
    [JSON.stringify([pair]), bytes - 1, "byte-limit"],
    ["x".repeat(16 * 1024 + 1), 4096, "byte-limit"],
  ] as const) {
    const evidence = read(json, limit);
    assert.deepEqual(evidence, { ...exit, diagnosticsIncomplete: true, diagnosticsIncompleteReasons: [reason] });
    assert.deepEqual(readIsolationEvidence(JSON.parse(JSON.stringify(evidence)), limit), evidence);
  }
});

test("[AC-2] [Issue #546] 查重隐藏越界端点并拒绝损坏和混合报告，说明只展示安全信息", () => {
  const signal = new AbortController().signal;
  const left = "src/worker.mts:1-6";
  const right = "src/private.mts:7-12";
  const pair = [left, right];
  const marker = (data: unknown) => `SOUFLOW_JSCPD ${JSON.stringify(data)}`;
  const report = marker([pair]);
  const sensitive = "PRIVATE_DETAIL sourceText private-command";
  const read = (stdout: string, files: readonly string[]) => diagnoseIsolationFailure({ code: 1, stdout }, false, signal, 512, files);
  const partial = read(report, ["src/worker.mts"]);
  for (const reasons of [["byte-limit"], ["outside-scope", "parse-failed"]]) {
    assert.equal(readIsolationEvidence({ ...partial, diagnosticsIncompleteReasons: reasons }), undefined);
  }
  const broken = "SOUFLOW_JSCPD broken\n";
  assert.deepEqual(read(broken + "error TS18003: hidden", []).diagnosticsIncompleteReasons, ["parse-failed", "no-location"]);
  assert.deepEqual(read(broken + "SOUFLOW_DIAGNOSTICS_INCOMPLETE", []).diagnosticsIncompleteReasons, ["parse-failed"]);
  const full = read(report, ["src/worker.mts", "src/private.mts"]);
  assert.deepEqual(readIsolationEvidence(JSON.parse(JSON.stringify(full))), full);
  assert.deepEqual(full.diagnostics, [`${left} JSCPD:NEW ${right}`]);
  assert.equal(full.diagnosticsIncompleteReasons, undefined);
  for (const [stdout, files, reason, visible] of [
    [report, ["src/worker.mts"], "outside-scope", `${left} JSCPD:NEW ?`],
    [report, [], "outside-scope", undefined],
    [marker(Array(17).fill(pair)), [], "count-limit", undefined],
    [marker([[left, sensitive]]), ["src/worker.mts"], "parse-failed", undefined],
    [`${report}\n${report}`, [], "parse-failed", undefined],
    [`${report}\nSOUFLOW_ASSERTIONS ${sensitive}`, [], "parse-failed", undefined],
  ] as const) {
    const evidence = read(stdout, files);
    const saved = JSON.stringify(evidence);
    const restored = readIsolationEvidence(JSON.parse(saved), 512);
    assert.ok(restored);
    for (const text of [saved, JSON.stringify(restored), describeIsolationEvidence(evidence), describeIsolationEvidence(restored)]) {
      assert.doesNotMatch(text, /private\.mts|PRIVATE_DETAIL|sourceText|private-command|SOUFLOW_JSCPD/);
    }
    assert.deepEqual(restored, evidence);
    assert.deepEqual(evidence, { step: "quality", outcome: "exit", exitCode: 1, diagnosticsIncomplete: true,
      diagnosticsIncompleteReasons: [reason], ...(visible ? { diagnostics: [visible] } : {}) });
  }
});

test("[AC-3] [Issue #546] 安装失败、超时、取消、基础设施错误及仅退出码均不新增诊断原因", () => {
  const signal = new AbortController().signal;
  const error = { code: 2, stdout: "error TS18003: PRIVATE_DETAIL" };
  assert.deepEqual(diagnoseIsolationFailure(error, true, signal), { step: "dependencies", outcome: "exit", exitCode: 2 });
  assert.deepEqual(diagnoseIsolationFailure({ code: 2 }, false, signal), { step: "quality", outcome: "exit", exitCode: 2 });
  assert.deepEqual(diagnoseIsolationFailure({ ...error, code: 125 }, false, signal),
    { step: "quality", outcome: "infrastructure", exitCode: 125 });
  for (const [name, outcome] of [["TimeoutError", "timeout"], ["AbortError", "cancelled"]] as const) {
    const controller = new AbortController();
    controller.abort(Object.assign(new Error(), { name }));
    assert.deepEqual(diagnoseIsolationFailure(error, false, controller.signal), { step: "quality", outcome });
  }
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
