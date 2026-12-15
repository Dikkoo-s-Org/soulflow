import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { migration, migrationGraph, repository } from "./fixtures.mts";

test("#503 的 20 项固定调用图迁移前被提示，迁移后原提示消失，公共夹具和下载程序保留", t => {
  const repo = repository(t);
  for (const [file, text] of migrationGraph(false)) repo.write(file, text);
  repo.save();
  const before = repo.report("--all");
  assert.equal(migration.size, 20);
  const detected = new Set(before.findings.map(finding => finding.file));
  assert.deepEqual([...migration.keys()].filter(file => !detected.has(file)), []);
  assert.equal(before.findings.some(finding => finding.file === "tests/fixtures/shared.mts"), false);
  assert.equal(before.findings.some(finding => finding.file === "src/contracts/shared.mts"), false);
  assert.equal(before.findings.some(finding => finding.file.endsWith("souflow-worker.mjs")), false);
  const fixture = before.findings.find(finding => finding.file === "tests/fixtures/workbench/demo.mts");
  assert.ok(fixture);
  assert.deepEqual(fixture.callers, ["tests/workbench/page.test.mts", "tests/workbench/session/view.test.mts"]);
  for (const file of migrationGraph(false).keys()) rmSync(join(repo.cwd, file));
  for (const [file, text] of migrationGraph(true)) repo.write(file, text);
  repo.save();
  const after = repo.report("--all");
  assert.deepEqual(after.findings.filter(finding => [...migration.values()].includes(finding.file)), []);
});

test("覆盖统计包含文本资产，排除外部目录和二进制，并列出动态加载、HTTP 和容器路径依据", t => {
  const repo = repository(t);
  repo.write("src/public/view.mjs", 'const name = "runtime"; import(name); fetch("/view.mjs"); const mount = "/runner.sh";\n');
  repo.write("src/execution/runner.sh", 'node "/view.mjs"\n');
  repo.write("src/public/style.css", 'body { background: url("./icon.svg"); }\n');
  repo.write("src/public/icon.svg", "<svg></svg>\n");
  repo.write("tests/smoke.test.mts");
  repo.write("scripts/check.mjs");
  repo.write("src/public/image.bin", new Uint8Array([0, 1, 2]));
  repo.write("docs/ignored.mts");
  repo.save();
  const report = repo.report("--all");
  assert.deepEqual(report.coverage, { source: 3, tests: 1, scripts: 1, assets: 1 });
  assert.deepEqual(report.excluded, { outsideRoots: 1, binaryOrLarge: 1, linksOrSubmodules: 0 });
  assert.ok(report.blindSpots.some(spot => spot.kind === "dynamic-load" && spot.evidence === "import(name)"));
  assert.ok(report.blindSpots.some(spot => spot.evidence === "/view.mjs" && spot.candidates?.includes("src/public/view.mjs")));
  assert.ok(report.blindSpots.some(spot => spot.evidence === "/runner.sh"));
});

test("例外保留理由可回读，过期记录提示复核，增量修改标注已有问题", t => {
  const repo = repository(t);
  repo.write("scripts/check-a.mjs");
  repo.write("scripts/check-b.mjs");
  repo.write("scripts/check-c.mjs");
  repo.write("scripts/quality/layout/exceptions.json", JSON.stringify({ exceptions: [
    { rule: "prefix-group", file: "scripts/check-a.mjs", reason: "保持独立命令入口" },
    { rule: "dedicated-fixture", file: "tests/fixtures/gone.mts", reason: "历史例外" },
  ] }));
  repo.save();
  const all = repo.report("--all");
  assert.equal(all.exceptions.length, 1);
  assert.equal(all.exceptions[0]?.exception, "保持独立命令入口");
  assert.equal(all.findings.length, 2);
  assert.equal(all.warnings.length, 1);
  repo.write("scripts/check-b.mjs", "export const changed = true;\n");
  repo.save();
  const incremental = repo.report("HEAD^");
  assert.equal(incremental.findings.length, 1);
  assert.equal(incremental.findings[0]?.status, "existing");
});

test("纯类型导入保留方向，字符串里的示例导入不算调用，分叉目录不会拼成虚假的共同归属", t => {
  const repo = repository(t);
  repo.write("src/front/view.mts", 'import type { Model } from "./issue/model.mts";\nexport {};\n');
  repo.write("src/front/issue/model.mts", "export type Model = string;\n");
  repo.write("src/contracts/shared.mts", "export {};\n");
  repo.write("src/front/issue/use.mts", 'import "../../contracts/shared.mts";\n');
  repo.write("src/other/use.mts", 'import "../contracts/shared.mts";\n');
  repo.write("tests/fixtures/public.mts");
  repo.write("tests/one/same/a.test.mts", 'import "../../fixtures/public.mts";\n');
  repo.write("tests/two/same/b.test.mts", 'import "../../fixtures/public.mts";\n');
  repo.write("tests/examples/guide.test.mts", 'const example = \'import "../fixtures/public.mts";\';\n');
  repo.write("tests/examples/paths.test.mts", 'const samplePath = "tests/fixtures/public.mts";\n');
  repo.save();
  const report = repo.report("--all");
  const view = report.findings.find(finding => finding.file === "src/front/view.mts");
  assert.ok(view);
  assert.deepEqual(view.references, [{ kind: "type-import", from: "src/front/view.mts", to: "src/front/issue/model.mts", line: 1 }]);
  assert.equal(report.findings.some(finding => finding.file === "src/contracts/shared.mts"), false);
  assert.equal(report.findings.some(finding => finding.file === "tests/fixtures/public.mts"), false);
  assert.ok(report.blindSpots.some(spot => spot.kind === "unclassified-reference" && spot.file === "tests/examples/paths.test.mts"));
});

test("删除调用方后建议不变时，增量仍用基准侧的调用图提示复核已有归属", t => {
  const repo = repository(t);
  repo.write("tests/fixtures/scoped.mts");
  repo.write("tests/feature/first.test.mts", 'import "../fixtures/scoped.mts";\n');
  repo.write("tests/feature/second.test.mts", 'import "../fixtures/scoped.mts";\n');
  repo.save();
  rmSync(join(repo.cwd, "tests/feature/second.test.mts"));
  repo.save();
  const report = repo.report("HEAD^");
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0]?.file, "tests/fixtures/scoped.mts");
  assert.equal(report.findings[0]?.status, "existing");
  assert.deepEqual(report.findings[0]?.callers, ["tests/feature/first.test.mts"]);
});
