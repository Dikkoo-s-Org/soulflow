import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestContext } from "node:test";
import type { createWorkbenchServer } from "../../../src/workbench/demo-server.mts";
import { start } from "../../fixtures/workbench/demo.mts";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { qualitySourceFileBytes } from "../../../src/config/runtime.mts";

export const draftRoute = "/api/ticket-drafts";
export const draftFile = "src/example.mts";
const draftOtherFile = "src/other.mts";

export function draftTicket(id: string, dependsOn: string[] = []) {
  return { id, files: [draftFile, draftOtherFile], criteria: [`  验收 ${id}\n保留原文  `], dependsOn };
}

export async function draftWorkbench(t: TestContext) {
  const workspace = await mkdtemp(join(tmpdir(), "souflow-ticket-drafts-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const repository = join(workspace, "repo");
  mkdirSync(join(repository, "src", "directory.mts"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repository, draftFile), "export {};\n");
  writeFileSync(join(repository, draftOtherFile), "export {};\n");
  writeFileSync(join(repository, "src", "directory.mts", "file.mts"), "export {};\n");
  writeFileSync(join(repository, "src", "large.mts"), "x".repeat(qualitySourceFileBytes() + 1));
  writeFileSync(join(repository, "outside.txt"), "outside\n");
  symlinkSync("example.mts", join(repository, "src", "link.mts"));
  git("add", ".");
  git("commit", "-qm", "draft sources");
  const revision = git("rev-parse", "HEAD");
  const blob = git("rev-parse", `HEAD:${draftFile}`);
  git("commit", "--allow-empty", "-qm", "other revision");
  const otherRevision = git("rev-parse", "HEAD");
  writeFileSync(join(repository, "src", "untracked.mts"), "export {};\n");

  const members = { implementer: "a".repeat(32), reviewer: "b".repeat(32), additionalImplementers: { second: "c".repeat(32) } };
  const login = (name: string, fixtureValue: string) => `Basic ${Buffer.from(`${name}:${fixtureValue}`).toString("base64")}`;
  const owner = login("implementer", members.implementer);
  const second = login("second", members.additionalImplementers.second);
  const reviewer = login("reviewer", members.reviewer);
  const database = join(workspace, "drafts.sqlite");
  type Run = NonNullable<NonNullable<Parameters<typeof createWorkbenchServer>[1]>[1]>;
  const run: Run = () => ({ finished: Promise.resolve("interrupted"), close() {}, answerQuestions: () => false, output: () => undefined });
  const open = () => start(t, [repository, run], { members }, database);
  const count = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return db.prepare("SELECT count(*) AS total FROM workbench_checkpoints WHERE area = ?").get("ticket-drafts")?.total;
    } finally {
      db.close();
    }
  };
  return { revision, blob, otherRevision, owner, second, reviewer, database, repository, members, open, count };
}

type DraftServer = Awaited<ReturnType<typeof start>>;

export function queryDraft(server: DraftServer, revision: string, id: string, actor: string) {
  return fetch(new URL(`${draftRoute}/${revision}/${id}`, server.url), { headers: new Headers([["authorization", actor]]) });
}
