import assert from "node:assert/strict";
import type { DeliveryTracker, IssueDetail } from "../../../src/connections/issue-tracker.mts";
import { makeIssue } from "./batch.mts";

// 模拟远端已建单但响应丢失、稍后可见以及上游 PR 合并。重启只恢复已持久化的工单。
export function publicationTracker(head: string, merge: string, persist: (name: string, value: unknown) => void) {
  let remote = new Map<number, IssueDetail>();
  let visible = false;
  let merged = false;
  const writes: string[] = [];
  function upstreamPull(isMerged: boolean) {
    return { number: 110, url: "https://github.com/a/b/pull/110", head, baseName: "main",
      state: isMerged ? "MERGED" : "OPEN", ...(isMerged ? { mergeCommit: merge } : {}) } as const;
  }
  function read(number: number) {
    const issue = remote.get(number);
    assert.ok(issue);
    return issue;
  }
  const tracker: DeliveryTracker = {
    repo: "a/b", account: async () => "login", candidates: async () => [...remote.values()],
    read: async number => structuredClone(read(number)),
    assign: async (number, account) => {
      assert.equal(remote.size, 2);
      writes.push(`认领 ${number}`);
      read(number).assignees = [account];
      persist("remote", [...remote]);
    },
    creation: {
      async create({ title, body }) {
        const number = 10 + remote.size;
        writes.push(`创建 ${number}`);
        remote.set(number, { ...makeIssue(number, body), title });
        persist("remote", [...remote]);
        if (number === 10) throw Error("GitHub 已写入，响应断开。");
        return number;
      },
      async findCreated(marker) {
        return visible ? [...remote.values()].filter(issue => issue.body.split("\n").includes(marker)).map(issue => issue.number) : [];
      },
    },
    delivery: {
      checkout: async () => assert.fail("由夹具提供工作区"),
      async publish({ issue }) {
        const pull = { number: 100 + issue, url: `https://github.com/a/b/pull/${100 + issue}`, state: "OPEN", head, baseName: "main" };
        read(issue).pulls.push(pull);
        persist("remote", [...remote]);
        return pull;
      },
      find: async (_branch, _head, knownPull) => knownPull === 110 ? upstreamPull(merged) : undefined,
    },
  };
  return {
    tracker, writes, read, upstreamPull,
    get size() { return remote.size; },
    restore(rows: [number, IssueDetail][]) { remote = new Map(rows); },
    revealIssues() { visible = true; },
    markUpstreamMerged() { merged = true; },
  };
}
