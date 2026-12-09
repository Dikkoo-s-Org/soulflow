import assert from "node:assert/strict";
import test from "node:test";
import { gitFileMode, isGitFileMode } from "../../src/connections/git/file-mode.mts";

test("Git 文件模式保留所有者与任意执行位的不同转换规则", () => {
  assert.equal(gitFileMode(0o644), 0o100644);
  assert.equal(gitFileMode(0o744), 0o100755);
  assert.equal(gitFileMode(0o655), 0o100644);
  assert.equal(gitFileMode(0o655, "any"), 0o100755);
  assert.equal(gitFileMode(0o644, "any"), 0o100644);
});

test("持久化模式严格接受两个规范值", () => {
  assert.equal(isGitFileMode(0o100644), true);
  assert.equal(isGitFileMode(0o100755), true);
  for (const invalid of [0o644, 0o755, 0o120000, "100755", null, undefined]) {
    assert.equal(isGitFileMode(invalid), false);
  }
});
