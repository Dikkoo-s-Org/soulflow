import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startCodexReadOnlyTask } from "../../../src/execution/codex/attempt.mts";
import { createPatchOutputGuard } from "../../../src/execution/patch-diagnostics.mts";
import {
  codeResultSchema, maxCodeProposalBytes, maxEdits, type PatchIssue, PatchRejection, prepareCodeProposal, readEditableFiles, readLocalCodePatch,
} from "../../../src/execution/local-code-changes.mts";
import { path, sources, valid, reply, patchWorkspace } from "./fixtures.mts";

test("[AC-2] [Issue #517] replacement and file budgets independently accept 128 replacements and 32 files", async t => {
  const target = await patchWorkspace(t);
  const { applyLocalCodeChanges } = await import("../../../src/execution/local-code-changes.mts");
  assert.equal(maxEdits, 128);
  const text = Array.from({ length: 129 }, (_, index) => `const value${index} = 0;`).join("\n") + "\n";
  const editable = new Map([[path, { content: text, mode: 0o644 }]]);
  const edits = Array.from({ length: 129 }, (_, index) => ({ path,
    before: `const value${index} = 0;`, after: `const value${index} = 1;` }));
  const expected = edits.slice(0, 128).reduce((content, edit) => content.replace(edit.before, edit.after), text);
  const accepted = await prepareCodeProposal(target, editable, async () => reply(edits.slice(0, 128)));
  assert.equal(accepted.proposed.get(path), expected);
  for (const repaired of [true, false]) {
    let generated = 0;
    const notices: PatchIssue[] = [];
    const proposal = prepareCodeProposal(target, editable, async issue => {
      generated++;
      return reply(issue && repaired ? edits.slice(0, 128) : edits);
    }, issue => notices.push(issue));
    if (repaired) assert.equal((await proposal).proposed.get(path), expected);
    else await assert.rejects(proposal, error => error instanceof PatchRejection && error.issue.count === 129);
    assert.equal(generated, 2);
    assert.deepEqual(notices, [{ code: "edit-count", count: 129 }]);
    assert.deepEqual(await readdir(target), []);
  }
  const workspace = join(target, "source");
  await mkdir(join(workspace, dirname(path)), { recursive: true });
  await writeFile(join(workspace, path), text);
  const localSources = await readEditableFiles(workspace, [path]);
  const local = await applyLocalCodeChanges(target, workspace, localSources, edits.slice(0, 128));
  assert.deepEqual(local.files, [path]);
  assert.equal(await readFile(join(workspace, path), "utf8"), expected);
  const rejectedTarget = await patchWorkspace(t);
  const rejectedWorkspace = join(rejectedTarget, "source");
  await mkdir(join(rejectedWorkspace, dirname(path)), { recursive: true });
  await writeFile(join(rejectedWorkspace, path), text);
  await assert.rejects(applyLocalCodeChanges(rejectedTarget, rejectedWorkspace, editable, edits),
    error => error instanceof PatchRejection && error.issue.count === 129);
  assert.equal(await readFile(join(rejectedWorkspace, path), "utf8"), text);
  assert.deepEqual(await readdir(rejectedTarget), ["source"]);

  const paths = Array.from({ length: 33 }, (_, index) => `src/file-${index}.mts`);
  const files = new Map(paths.map(path => [path, { content: "export const value = 0;\n", mode: 0o644 }]));
  const changes = paths.map(path => ({ path, before: "value = 0", after: "value = 1" }));
  const full = await prepareCodeProposal(target, files, async () => reply(changes.slice(0, 32)));
  assert.equal(full.files.length, 32);
  let generated = 0;
  await assert.rejects(prepareCodeProposal(target, files, async () => {
    generated++;
    return reply(changes);
  }), error => error instanceof PatchRejection && error.issue.count === 33);
  assert.equal(generated, 2);
});

test("[AC-1] [Issue #517] 扩容后的补丁入口仍只接受旧工单原批准路径", async t => {
  const { parseDeliveryPlan } = await import("../../../src/delivery/plan.mts");
  const target = await patchWorkspace(t);
  const paths = Array.from({ length: 32 }, (_, index) => `src/approved-${index}.mts`);
  const approved = paths[0];
  const outside = paths[31];
  assert.ok(approved && outside);
  const spec = parseDeliveryPlan(JSON.stringify({ 517: {
    instructions: "只修改原批准文件", files: [approved], dependsOn: [],
  } })).get(517);
  assert.ok(spec);
  const catalog = new Map(paths.map(path => [path, { content: "export const value = 0;\n", mode: 0o644 }]));
  const frozen = new Map(spec.files.map(path => {
    const source = catalog.get(path);
    assert.ok(source);
    return [path, source] as const;
  }));
  const edit = { path: approved, before: "value = 0", after: "value = 1" };
  const accepted = await prepareCodeProposal(target, frozen, async () => reply([edit]));
  assert.deepEqual(accepted.files, [approved]);
  assert.equal(accepted.proposed.get(approved), "export const value = 1;\n");
  for (const edits of [[{ ...edit, path: outside }], [edit, { ...edit, path: outside }]]) {
    let calls = 0;
    await assert.rejects(prepareCodeProposal(target, frozen, async () => {
      calls++;
      return reply(edits);
    }), error => error instanceof PatchRejection && error.reason === "scope"
      && error.issue.code === "unauthorized-file");
    assert.equal(calls, 1);
  }
  assert.deepEqual(spec.files, [approved]);
  assert.deepEqual(await readdir(target), []);
});

test("[AC-1] [Issue #517] 新建额度不授予相邻路径，补丁入口保留精确新建授权", async t => {
  const { validateCreateFiles } = await import("../../../src/delivery/plan.mts");
  const target = await patchWorkspace(t);
  const approved = "docs/acceptance/research/approved.md";
  const outside = "docs/acceptance/research/unapproved.md";
  const policy = {
    files: [path], sourcePaths: [], maxFiles: 32,
    isAllowed: (candidate: string) => candidate === approved,
  };
  const creation = new Set(validateCreateFiles({ ...policy, createFiles: [approved] }));
  const accepted = await prepareCodeProposal(target, sources,
    async () => reply([{ path: approved, before: "", after: "批准的正文\n" }]), undefined, creation);
  assert.deepEqual(accepted.files, [approved]);
  assert.equal(accepted.proposed.get(approved), "批准的正文\n");
  assert.equal(accepted.changes[0]?.created, true);
  for (const createFiles of [[outside], [approved, outside]]) {
    assert.throws(() => validateCreateFiles({ ...policy, createFiles }), /新建文件清单/);
  }
  let calls = 0;
  await assert.rejects(prepareCodeProposal(target, sources, async () => {
    calls++;
    return reply([
      { path: approved, before: "", after: "批准的正文\n" },
      { path: outside, before: "", after: "未批准的正文\n" },
    ]);
  }, undefined, creation), error => error instanceof PatchRejection
    && error.reason === "scope" && error.issue.code === "unauthorized-file");
  assert.equal(calls, 1);
  assert.deepEqual([...creation], [approved]);
  assert.deepEqual(await readdir(target), []);
});

test("代码回复超过 16 KiB 时完整接收，超出独立容量时保留安全诊断", async t => {
  const fixture = fileURLToPath(new URL("../../fixtures/codex/app-server.mjs", import.meta.url));
  const run = (outputMaxBytes?: number) => {
    let overflow: number | undefined;
    const attempt = startCodexReadOnlyTask({ command: [process.execPath, fixture, "long-code-result"],
      workspace: process.cwd(), prompt: "验证传输", outputSchema: codeResultSchema,
      ...(outputMaxBytes === undefined ? {} : { outputMaxBytes }), onEvent() {}, onOutputOverflow(bytes) { overflow = bytes; } });
    t.after(attempt.close);
    return { ...attempt, overflow: () => overflow };
  };
  const limited = run();
  assert.equal(await limited.finished, "completed");
  assert.equal(limited.output(), undefined);
  assert.ok((limited.overflow() ?? 0) > 16_384);
  const patch = run(maxCodeProposalBytes);
  assert.equal(await patch.finished, "completed");
  const applied = await prepareCodeProposal(await patchWorkspace(t), sources, async () => patch.output());
  assert.equal(applied.proposed.get(path)?.length, 18_015);
  assert.equal(patch.overflow(), undefined);
});

test("#137 正常 Codex 回复的 undefined 超限通知仍进入实际替换校验", async t => {
  const fixture = fileURLToPath(new URL("../../fixtures/codex/app-server.mjs", import.meta.url));
  for (const scenario of ["long-code-result", "recovered-code-result"]) {
    const guard = createPatchOutputGuard();
    const notices: (number | undefined)[] = [];
    const attempt = startCodexReadOnlyTask({ command: [process.execPath, fixture, scenario],
      workspace: process.cwd(), prompt: "验证正常补丁", outputMaxBytes: maxCodeProposalBytes,
      outputSchema: codeResultSchema, onEvent() {}, onOutputOverflow(bytes) { notices.push(bytes); guard.observe(bytes); } });
    t.after(attempt.close);
    assert.equal(await attempt.finished, "completed");
    assert.deepEqual(notices, scenario === "long-code-result" ? [undefined] : [maxCodeProposalBytes + 1, undefined]);
    const checked = await prepareCodeProposal(await patchWorkspace(t), sources, async () => guard.read(attempt.output()));
    assert.equal(checked.proposed.get(path)?.length, 18_015);
    guard.observe(maxCodeProposalBytes + 1);
    assert.throws(() => guard.read(attempt.output()), (error: unknown) => error instanceof PatchRejection && error.issue.code === "output-too-large");
  }
});

test("可修正的补丁仅重新生成一次，修正前没有源码写入", async t => {
  const target = await patchWorkspace(t);
  for (const [input, code] of [
    [undefined, "output-missing"], ["{ ", "json"], ["null", "envelope"],
    [reply(Array(maxEdits + 1).fill(valid)), "edit-count"],
    [reply([{ ...valid, after: null }]), "edit-fields"],
    [reply([{ ...valid, before: "absent" }]), "anchor-missing"],
    [reply([{ ...valid, before: "repeat" }]), "anchor-ambiguous"],
  ] as const) {
    const calls: (PatchIssue | undefined)[] = [];
    const repaired: PatchIssue[] = [];
    const checked = await prepareCodeProposal(target, sources, async issue => {
      calls.push(issue);
      assert.ok(sources.get(path)?.content.startsWith("original"));
      return issue ? reply([valid]) : input;
    }, issue => repaired.push(issue));
    assert.equal(checked.proposed.get(path), "updated\nrepeat\nrepeat\n");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls, [undefined, repaired[0]]);
    assert.equal(repaired[0]?.code, code);
  }
  let attempts = 0;
  await assert.rejects(prepareCodeProposal(target, sources, async () => {
    attempts++;
    return reply([]);
  }), (error: unknown) => error instanceof PatchRejection && error.issue.code === "edit-count");
  assert.equal(attempts, 2);
});

test("合法围栏与无效果替换可规范化，越权或脱敏内容立即停止", async t => {
  const target = await patchWorkspace(t);
  const normalized = await prepareCodeProposal(target, sources, async issue => {
    assert.equal(issue, undefined);
    return "```json\n" + reply([{ ...valid, after: "original" }, valid]) + "\n```";
  });
  assert.equal(normalized.proposed.get(path), "updated\nrepeat\nrepeat\n");
  for (const [edit, expected] of [[{ ...valid, path: "src/outside.mts" }, "unauthorized-file"],
    [{ ...valid, after: "[已隐藏凭据]" }, "redaction-marker"]] as const) {
    await assert.rejects(prepareCodeProposal(target, sources, async issue => {
      assert.equal(issue, undefined);
      return reply([{ ...valid, before: "absent" }, edit]);
    }, () => assert.fail("权限错误不得自动纠正")),
    (error: unknown) => error instanceof PatchRejection && error.issue.code === expected);
  }
});

test("预先核对真实归档补丁的总量，超限后可以合并或缩小替换", async t => {
  const target = await patchWorkspace(t);
  const before = "a".repeat(30_000);
  const after = "b".repeat(30_000);
  const paths = [path, "src/second.mts", "src/third.mts"];
  const large = new Map(paths.map(path => [path, { content: before, mode: 0o644 }]));
  const oversize = reply(paths.map(path => ({ path, before, after })));
  assert.ok(Buffer.byteLength(oversize) < maxCodeProposalBytes);
  const checked = await prepareCodeProposal(target, large, async issue => {
    assert.deepEqual(await readdir(target), []);
    if (issue) {
      assert.deepEqual(issue, { code: "patch-size" });
      return reply([{ path, before, after }]);
    }
    return oversize;
  });
  assert.deepEqual(checked.files, [path]);
  assert.deepEqual(checked.proposed.get(path), after);
  assert.deepEqual(await readdir(target), []);
});

test("[AC-2] [Issue #517] 共享代码回复结构声明 128 次替换边界和单项字段", () => {
  const { edits } = codeResultSchema.properties;
  assert.equal(edits.type, "array");
  assert.equal(edits.minItems, 1);
  assert.equal(edits.maxItems, maxEdits);
  assert.equal(maxEdits, 128);
  assert.deepEqual(edits.items, {
    type: "object", additionalProperties: false, required: ["path", "before", "after"], properties: {
      path: { type: "string" }, before: { type: "string" }, after: { type: "string" },
    },
  });
});

test("[AC-2] [Issue #517] Ajv 接受 17 和 128 次替换并分别拒绝零项和 129 项", () => {
  const require = createRequire(import.meta.url);
  const Ajv = require("ajv") as typeof import("ajv").default;
  const ajv = new Ajv();
  const counts = [0, 1, 16, 17, 128, 129];
  const proposal = (size: number) => ({ report: "边界验证", edits: Array.from({ length: size }, (_, index) =>
    ({ path, before: `const row${index} = 0;`, after: `const row${index} = 1;` })) });
  const withoutBounds = (bounds: ("minItems" | "maxItems")[]) => {
    const schema = structuredClone(codeResultSchema);
    for (const bound of bounds) Reflect.deleteProperty(schema.properties.edits, bound);
    return ajv.compile(schema);
  };
  const legacy = withoutBounds(["minItems", "maxItems"]);
  assert.ok(counts.every(count => legacy(proposal(count))));
  const validate = ajv.compile(codeResultSchema);
  for (const [count, bound] of [[0, "minItems"], [129, "maxItems"]] as const) {
    assert.equal(validate(proposal(count)), false);
    assert.deepEqual(validate.errors?.map(error => [error.instancePath, error.keyword]), [["/edits", bound]]);
    assert.equal(withoutBounds([bound])(proposal(count)), true);
  }
  for (const count of [1, 16, 17, 128]) assert.ok(validate(proposal(count)), `${count} 次替换`);
});

test("AC-5 提案传输与补丁归档分别接受边界字节并拒绝多一字节", async t => {
  const directory = await patchWorkspace(t);
  const proposal = reply([valid]);
  const exact = proposal.padEnd(320_000);
  assert.equal(Buffer.byteLength(exact), 320_000);
  const accepted = await prepareCodeProposal(directory, sources, async () => exact);
  assert.deepEqual(accepted.files, [path]);
  await assert.rejects(prepareCodeProposal(directory, sources, async () => `${exact} `),
    error => error instanceof PatchRejection && error.issue.code === "output-too-large");
  const patch = Buffer.alloc(160_000, 65);
  const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  const file = join(directory, "boundary.patch");
  await writeFile(file, patch);
  assert.deepEqual(await readLocalCodePatch(file, digest(patch)), patch);
  const oversized = Buffer.concat([patch, Buffer.from("A")]);
  await writeFile(file, oversized);
  await assert.rejects(readLocalCodePatch(file, digest(oversized)), /补丁版本已变化/);
});

async function editCountWorkspace(t: TestContext) {
  const directory = await patchWorkspace(t);
  const workspace = join(directory, "source");
  const target = join(directory, "archive");
  const file = join(workspace, path);
  const originalLines = Array.from({ length: 129 }, (_, index) => `const entry${index} = "原值";`);
  const edits = originalLines.map((before, index) => ({ path, before, after: `const entry${index} = "新值";` }));
  await mkdir(dirname(file), { recursive: true });
  await mkdir(target);
  await writeFile(file, originalLines.join("\n") + "\n");
  const initial = await readFile(file);
  const sources = await readEditableFiles(workspace, [path]);
  return { workspace, target, file, initial, sources, edits };
}

for (const count of [1, 16, 17, 128]) {
  test(`[AC-2] [Issue #517] ${count} 项有效编辑首次生成完整候选`, async t => {
    const { target, sources, edits } = await editCountWorkspace(t);
    const generated: (PatchIssue | undefined)[] = [];
    const repaired: PatchIssue[] = [];
    const checked = await prepareCodeProposal(target, sources, async issue => {
      generated.push(issue);
      return reply(edits.slice(0, count));
    }, issue => repaired.push(issue));
    const expected = Array.from({ length: edits.length }, (_, index) => {
      const value = index < count ? "新值" : "原值";
      return `const entry${index} = "${value}";`;
    }).join("\n") + "\n";
    assert.deepEqual(generated, [undefined]);
    assert.deepEqual(repaired, []);
    assert.deepEqual(checked.files, [path]);
    assert.deepEqual(checked.proposed, new Map([[path, expected]]));
  });
}

for (const count of [0, 129]) {
  test(`[AC-2] [Issue #517] ${count} 项编辑纠正一次后仍被拒绝，源码和归档无写入`, async t => {
    const { workspace, target, file, initial, sources, edits } = await editCountWorkspace(t);
    const initialSourceEntries = await readdir(workspace, { recursive: true });
    const initialArchive = await readdir(target);
    assert.deepEqual(initialArchive, []);
    async function assertUnwritten() {
      assert.deepEqual(await readFile(file), initial);
      assert.deepEqual(await readdir(workspace, { recursive: true }), initialSourceEntries);
      assert.deepEqual(await readdir(target), initialArchive);
    }

    const input = reply(edits.slice(0, count));
    const expected = { code: "edit-count", count };
    const generated: (PatchIssue | undefined)[] = [];
    const repaired: PatchIssue[] = [];
    await assert.rejects(prepareCodeProposal(target, sources, async issue => {
      generated.push(issue);
      if (issue) await assertUnwritten();
      return input;
    }, issue => repaired.push(issue)), (error: unknown) => {
      assert.ok(error instanceof PatchRejection);
      assert.deepEqual(error.issue, expected);
      return true;
    });
    assert.deepEqual(generated, [undefined, expected]);
    assert.deepEqual(repaired, [expected]);
    await assertUnwritten();
  });
}
