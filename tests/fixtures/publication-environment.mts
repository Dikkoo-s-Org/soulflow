import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import type { openActivityStore } from "../../src/audit/activity-store.mts";
import type { createConversationFlows, } from "../../src/planning/conversation-flow.mts";
import type { createConversationDelivery, } from "../../src/workbench/conversation-delivery.mts";
import type { createIssueDispatch } from "../../src/workbench/issue-dispatch.mts";
import { createWorkbenchRequestHandler } from "../../src/workbench/workbench-http.mts";
import { up, down } from "./conversation-delivery.mts";

export async function preparePublicationRepository(directory?: string) {
  const sourceRepo = directory && join(directory, "source");
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd: sourceRepo, encoding: "utf8", timeout: 10_000 }).trim();
  const sourceText = "合并后的真实接口夹具";
  let revision = "a".repeat(40);
  let merge = "b".repeat(40);
  let head = "c".repeat(40);
  if (sourceRepo) {
    await mkdir(sourceRepo);
    git("init", "--quiet", "--initial-branch=main");
    git("config", "user.name", "fixture");
    git("config", "user.email", "fixture@example.test");
    for (const path of [...up.files, ...down.files]) {
      await mkdir(dirname(join(sourceRepo, path)), { recursive: true });
      await writeFile(join(sourceRepo, path), up.files.includes(path) ? "冻结的源码" : sourceText);
    }
    git("add", ".");
    git("commit", "--quiet", "-m", "freeze approved sources");
    revision = git("rev-parse", "HEAD");
    git("switch", "--quiet", "-c", "fixture-upstream");
    const [upstreamSource] = up.files;
    assert.ok(upstreamSource);
    await writeFile(join(sourceRepo, upstreamSource), sourceText);
    git("commit", "--quiet", "-am", "change upstream source");
    head = git("rev-parse", "HEAD");
    git("switch", "--quiet", "-c", "fixture-integration", revision);
    git("merge", "--quiet", "--no-ff", "--no-edit", "fixture-upstream");
    merge = git("rev-parse", "HEAD");
    // 上游回执可提前宣告合并，默认分支仍保留在受理时的提交。
    git("switch", "--quiet", "main");
  }
  return { sourceRepo, git, sourceText, revision, merge, head };
}

export async function openPublicationWorkbench({ activity, workflow, authorization, issuePlanning, dispatcher }: {
  activity: ReturnType<typeof openActivityStore>;
  workflow: ReturnType<typeof createConversationFlows>;
  authorization: string;
  issuePlanning: ReturnType<typeof createConversationDelivery>;
  dispatcher: ReturnType<typeof createIssueDispatch>;
}) {
  const server = createServer();
  const address = "127.0.0.1";
  const flows = workflow;
  const options = {
    address, getAddress: () => server.address(),
    memberFor: (header: string | undefined) => header === authorization
      ? { id: "implementer", login: "member", label: "实施成员" } : undefined,
    inputLimits: { promptMaxLength: 2_000, answerMaxLength: 2_000 },
    flows, audit: activity,
    github: dispatcher, issuePlanning,
    snapshot: () => ({ flows: flows.list(), publication: issuePlanning.statuses(flows.list(), "member") }),
  } as unknown as Parameters<typeof createWorkbenchRequestHandler>[0];
  server.on("request", createWorkbenchRequestHandler(options));
  server.listen(0, address);
  await once(server, "listening");
  const endpoint = server.address();
  assert.ok(endpoint && typeof endpoint !== "string");
  const origin = `http://${address}:${endpoint.port}`;
  return {
    request: (path: string, body?: object) => fetch(origin + path, body === undefined ? { headers: { authorization } } : {
      method: "POST", headers: { origin, authorization, "content-type": "application/json" }, body: JSON.stringify(body),
    }),
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}
