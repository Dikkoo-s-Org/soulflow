import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { knowledgeConfig } from "../../src/knowledge/config.mts";

test("[AC-3] [Issue #490] 专用文件仅限本人、绝对路径与绑定项目，不泄露解析错误内容", async () => {
  const dir = mkdtempSync(join(tmpdir(), "knowledge-config-"));
  const audit = join(dir, "test.sqlite");
  const file = `${audit}.knowledge.json`;
  const repo = "sample/app";
  try {
    assert.equal(await knowledgeConfig(undefined, repo), undefined);
    assert.equal(await knowledgeConfig("relative", repo), undefined);
    assert.equal(await knowledgeConfig(audit, repo), undefined);
    writeFileSync(file, JSON.stringify({ repo, database: "fixture" }), { mode: 0o600 });
    assert.equal(await knowledgeConfig(audit, "sample/APP"), "fixture");
    assert.equal(await knowledgeConfig(audit, "sample/other"), undefined);
    symlinkSync(file, `${audit}-link.knowledge.json`);
    await assert.rejects(knowledgeConfig(`${audit}-link`, repo), /核对项目经验库配置/);
    chmodSync(file, 0o644);
    await assert.rejects(knowledgeConfig(audit, repo), /核对项目经验库配置/);
    chmodSync(file, 0o600);
    writeFileSync(file, "fixture");
    await assert.rejects(knowledgeConfig(audit, repo), { message: "请核对项目经验库配置文件的格式、归属和权限。" });
  } finally { rmSync(dir, { recursive: true }); }
});
