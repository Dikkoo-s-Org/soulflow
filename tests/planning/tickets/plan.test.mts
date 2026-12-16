import test from "node:test";
import assert from "node:assert/strict";
import { validateTicketPlan } from "../../../src/planning/tickets/validate.mts";
import { deliveryPlanMaxFiles, parseDeliveryPlan, validateCreateFiles } from "../../../src/delivery/plan.mts";

const output = { id: "export", dependsOn: [], criteria: ["filtered"] };
const order = { id: "sort", dependsOn: ["export"], criteria: ["ordered"] };
const required = ["filtered", "ordered"];

test("accepts an unordered but complete delivery plan", () => {
  assert.deepEqual(validateTicketPlan(required, [order, output]), []);
});
test("rejects repeated dependencies within a ticket and allows shared dependencies", () => {
  const review = { id: "review", dependsOn: ["export"], criteria: ["filtered"] };
  assert.deepEqual(validateTicketPlan(required, [order, review, output]), []);
  assert.deepEqual(validateTicketPlan(required, [{ ...order, dependsOn: ["export", "export"] }, review, output]),
    ["duplicate-dependency:sort:export"]);
});
test("detects a real cycle even when all references exist", () => {
  const errors = validateTicketPlan(required, [order, { ...output, dependsOn: ["sort"] }]);
  assert.ok(errors.some(error => error.startsWith("blocked-by-cycle:")));
});
test("reports invented references and omitted acceptance criteria together", () => {
  assert.deepEqual(validateTicketPlan(required, [{ ...output, dependsOn: ["ghost"], criteria: ["new"] }]),
    ["unknown-dependency:export:ghost", "unknown-criterion:export:new", "uncovered:filtered", "uncovered:ordered"]);
});
test("rejects ambiguous identities and vacuous plans", () => {
  assert.ok(validateTicketPlan(["filtered"], [output, output]).includes("invalid-ticket-ids"));
  assert.ok(validateTicketPlan([], []).includes("empty-plan"));
});

const manifest = "docs/acceptance/research/sample-manifest.md";
const sources = "config/research/sources/skill.json";
const createPolicy = {
  files: [],
  sourcePaths: [],
  isAllowed: (path: string) => path === manifest || path === sources,
  maxFiles: 2,
};

test("AC-1 missing and empty create lists grant no paths", () => {
  assert.deepEqual(validateCreateFiles(createPolicy), []);
  assert.deepEqual(validateCreateFiles({ ...createPolicy, createFiles: [] }), []);
});

test("AC-1 static plans preserve their shape and ignore create authorization fields", () => {
  const spec = { instructions: "更新测试", files: ["tests/z.mts", "src/a.mts"], dependsOn: [] };
  const expected = new Map([[341, spec]]);
  assert.deepEqual(parseDeliveryPlan(JSON.stringify({ 341: spec })), expected);
  const extended = { ...spec, createFiles: [manifest, sources], maxFiles: 2 };
  assert.deepEqual(parseDeliveryPlan(JSON.stringify({ 341: extended })), expected);
  assert.throws(() => parseDeliveryPlan(JSON.stringify({ 341: { ...extended, files: [] } })));
  assert.throws(() => parseDeliveryPlan(JSON.stringify({ 341: { ...extended, files: [manifest] } })));
});

test("AC-2 only explicitly approved exact paths are accepted", () => {
  for (const path of [manifest, sources]) {
    assert.deepEqual(validateCreateFiles({ ...createPolicy, createFiles: [path] }), [path]);
  }
  assert.deepEqual(validateCreateFiles({ ...createPolicy, createFiles: [manifest, sources] }),
    [sources, manifest]);
  for (const approved of [manifest, sources]) {
    const other = approved === manifest ? sources : manifest;
    const policy = { ...createPolicy, isAllowed: (path: string) => path === approved };
    assert.deepEqual(validateCreateFiles({ ...policy, createFiles: [approved] }), [approved]);
    assert.throws(() => validateCreateFiles({ ...policy, createFiles: [other] }));
    assert.throws(() => validateCreateFiles({ ...policy, createFiles: [approved, other] }));
  }
  assert.throws(() => validateCreateFiles({ ...createPolicy, createFiles: [manifest.toUpperCase()] }));
});

test("AC-3 malformed paths reject the entire list even with a permissive predicate", () => {
  const policy = { ...createPolicy, isAllowed: () => true };
  const invalidPaths = [
    "", "/docs/sample.md", "C:/docs/sample.md", "docs\\sample.md",
    "docs/acceptance/research", "docs/acceptance/research/", "docs/*.md", "docs/file?.md",
    "docs/[ab].md", "docs/{a,b}.md", "../sample.md", "docs/../sample.md",
    "./docs/sample.md", "docs/./sample.md", "docs//sample.md", "docs/sample.md/",
    " docs/sample.md", "docs/sample.md ", "docs/sample.md\n", "docs/sample\0.md", null, 42,
  ];
  for (const path of invalidPaths) {
    for (const createFiles of [[path], [manifest, path], [path, manifest]]) {
      assert.throws(() => validateCreateFiles({ ...policy, createFiles }), JSON.stringify(createFiles));
    }
  }
  for (const createFiles of [null, manifest, { path: manifest }]) {
    assert.throws(() => validateCreateFiles({ ...policy, createFiles }));
  }
  assert.throws(() => validateCreateFiles({ ...policy, createFiles: [manifest, manifest] }));
});

test("AC-3 create paths cannot overlap editable or read-only files", () => {
  const policy = { ...createPolicy, isAllowed: () => true };
  for (const scope of [{ files: [sources] }, { sourcePaths: [sources] }]) {
    assert.throws(() => validateCreateFiles({ ...policy, ...scope, createFiles: [sources] }));
    assert.throws(() => validateCreateFiles({ ...policy, ...scope, createFiles: [sources.toUpperCase()] }));
    assert.throws(() => validateCreateFiles({ ...policy, ...scope, createFiles: [manifest, sources] }));
    assert.deepEqual(validateCreateFiles({ ...policy, ...scope, createFiles: [manifest] }), [manifest]);
  }
  assert.throws(() => validateCreateFiles({ ...policy, createFiles: [manifest, manifest.toUpperCase()] }));
  const occupiedPaths = { files: ["CONFIG/research/sources"], sourcePaths: [`${manifest}/existing.json`] };
  for (const path of [manifest, sources]) {
    assert.throws(() => validateCreateFiles({ ...policy, ...occupiedPaths, createFiles: [path] }));
  }
  const sibling = "config/research/sources-backup/skill.json";
  assert.deepEqual(validateCreateFiles({ ...policy, ...occupiedPaths, createFiles: [sibling] }), [sibling]);
});

test("AC-4 create paths sort lexically without mutating the input", () => {
  const createFiles = Object.freeze([manifest, sources]);
  assert.deepEqual(validateCreateFiles({ ...createPolicy, createFiles }), [sources, manifest]);
  assert.deepEqual(createFiles, [manifest, sources]);
});

test("AC-4 zero and invalid create quotas cannot grant paths", () => {
  const policy = { ...createPolicy, maxFiles: 0 };
  assert.deepEqual(validateCreateFiles(policy), []);
  assert.deepEqual(validateCreateFiles({ ...policy, createFiles: [] }), []);
  assert.throws(() => validateCreateFiles({ ...policy, createFiles: [manifest] }));
  for (const maxFiles of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validateCreateFiles({ ...policy, maxFiles, createFiles: [manifest] }));
  }
});

test("[AC-1] [Issue #517] explicit creation quotas remain independent of the 32-file edit limit", () => {
  assert.equal(deliveryPlanMaxFiles, 32);
  const approved = Array.from({ length: deliveryPlanMaxFiles + 1 },
    (_, index) => `docs/acceptance/research/sample-${index}.md`);
  const policy = {
    files: ["src/existing.mts"],
    sourcePaths: ["docs/reference.md"],
    isAllowed: (path: string) => approved.includes(path),
    maxFiles: deliveryPlanMaxFiles,
  };
  const createFiles = approved.slice(0, deliveryPlanMaxFiles).reverse();
  assert.deepEqual(validateCreateFiles({ ...policy, createFiles }), [...createFiles].sort());
  assert.throws(() => validateCreateFiles({ ...policy, createFiles: approved }));
});

test("[AC-1] [Issue #517] delivery parsing accepts 16, 17 and 32 edits while preserving order and rejects 33", () => {
  assert.equal(deliveryPlanMaxFiles, 32);
  const files = Array.from({ length: 33 }, (_, index) => `src/file-${index}.mts`).reverse();
  const parse = (paths: string[]) => parseDeliveryPlan(JSON.stringify({ 341: {
    instructions: "更新源码", files: paths, dependsOn: [], createFiles: [manifest], maxFiles: 128,
  } }));
  for (const count of [16, 17, 32]) {
    const approved = files.slice(0, count);
    assert.deepEqual(parse(approved), new Map([[341, { instructions: "更新源码", files: approved, dependsOn: [] }]]));
  }
  for (const paths of [[], files, ["../outside.mts"], [files[0], files[0]]]) {
    assert.throws(() => parse(paths as string[]));
  }
  assert.deepEqual(validateCreateFiles({ ...createPolicy, maxFiles: 1, createFiles: [manifest] }), [manifest]);
  assert.throws(() => validateCreateFiles({ ...createPolicy, maxFiles: 1, createFiles: [manifest, sources] }));
});
