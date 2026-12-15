import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import test from "node:test";
import { repository } from "./fixtures.mts";

test("先按树中尺寸排除大文件，再分批读取，其余文本仍完整计数", t => {
  const repo = repository(t);
  const realGit = execFileSync("which", ["git"], { cwd: repo.cwd, encoding: "utf8" }).trim();
  const log = join(repo.cwd, "batch-log.jsonl");
  const wrapper = join(repo.cwd, "tools", "git");
  repo.write("tools/git", `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const { readFileSync, appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const input = args[0] === "cat-file" ? readFileSync(0) : undefined;
if (input) appendFileSync(${JSON.stringify(log)}, JSON.stringify(input.toString()) + "\\n");
process.stdout.write(execFileSync(${JSON.stringify(realGit)}, args, { input, maxBuffer: 8 * 1024 * 1024 }));
`);
  chmodSync(wrapper, 0o755);
  repo.write("src/oversized.txt", "x".repeat(1024 * 1024 + 1));
  for (let index = 0; index < 5; index++) repo.write(`src/asset-${index}.txt`, String(index).repeat(1024 * 1024));
  repo.write("src/small.mts");
  repo.save();
  const excludedOid = repo.git("rev-parse", "HEAD:src/oversized.txt").trim();
  const report = repo.reportWithEnv({ ...process.env, PATH: `${join(repo.cwd, "tools")}${delimiter}${process.env.PATH}` }, "--all");
  assert.equal(report.excluded.binaryOrLarge, 1);
  assert.equal(report.coverage.assets, 5);
  assert.equal(report.coverage.source, 1);
  const batches = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string);
  assert.ok(batches.length >= 2);
  assert.equal(batches.some(batch => batch.includes(excludedOid)), false);
  assert.equal(batches.flatMap(batch => batch.trim().split("\n")).length, 6);
});
