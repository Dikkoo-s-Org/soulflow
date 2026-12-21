import type { IssueDetail, IssueTracker } from "../../connections/issue-tracker.mts";
import { matchesPlanningIssue, planningRepositories } from "../../planning/issue-references.mts";
import type { IssueDeliveryOptions } from "./contracts.mts";
import type { ClaimedIssueNumbers } from "./discovery.mts";
import { issuePublicationKeys } from "./publication.mts";

export class GitHubCandidateReadError extends Error {
  constructor(stage: "list" | "body") {
    super(stage === "list" ? "查询 GitHub 候选工单清单失败，可以重试。" : "读取 GitHub 候选工单正文失败，可以重试。");
  }
}

/*
 * 在途请求合并逻辑移植自 Orca InFlightPromiseDedupe.run，按连接隔离，仅持有数字键。
 * https://github.com/stablyai/orca/blob/913c1a7d3e0b9e9fa197400cd29548510fd2f99d/src/shared/concurrency/in-flight-promise-dedupe.ts
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
class InFlightPromiseDedupe<T> {
  private readonly entries = new Map<number, { promise: Promise<T> }>();

  run(retainedKey: number, load: () => Promise<T>): Promise<T> {
    const existing = this.entries.get(retainedKey);
    if (existing) {
      return existing.promise;
    }

    // 只共享本次读取。失败和成功都不缓存，后续请求必须重新核对远端。
    const promise = Promise.resolve()
      .then(load)
      .finally(() => {
        const entry = this.entries.get(retainedKey);
        if (entry?.promise === promise) {
          this.entries.delete(retainedKey);
        }
      });
    this.entries.set(retainedKey, { promise });
    return promise;
  }
}

export function createIssueCandidates(tracker: IssueTracker, claims: ClaimedIssueNumbers, signal: AbortSignal,
  delivery?: Pick<IssueDeliveryOptions, "conversation" | "isStageBackfillIssue">) {
  const preload = new InFlightPromiseDedupe<IssueDetail>();
  const repositories = planningRepositories(tracker.repo, tracker.remoteRepo);

  function planningEligible(issue: IssueDetail) {
    if (issue.state !== "OPEN" || issue.assignees.length || issue.pulls.length || claims.has(issue.number)) return false;
    const keys = issuePublicationKeys(issue.body);
    // 普通会话和修复工单的发布标记仍由原批准流程接管。
    const key = keys[0];
    return key === undefined || (keys.length === 1 && delivery?.isStageBackfillIssue?.(key, issue.number) === true);
  }

  return {
    async planningCandidates(excluded?: ReadonlySet<number>, allowed?: ReadonlySet<number>) {
      if (!delivery?.conversation) return [];
      const rows = await tracker.candidates(excluded, allowed);
      const available: IssueDetail[] = [];
      for (const { number } of rows) {
        if (signal.aborted) return [];
        if (excluded?.has(number) || (allowed && !allowed.has(number))) continue;
        const issue = await tracker.read(number).catch(() => undefined);
        if (issue?.number === number && planningEligible(issue)) available.push(issue);
      }
      return available;
    },
    async suggest(number?: number, purpose?: "freeze") {
      if (!delivery?.conversation) return [];
      if (number !== undefined) {
        if (signal.aborted || claims.has(number)) return [];
        let issue: IssueDetail;
        try {
          // 只有冻结资料时允许共享，交付和审批时必须发起新的读取。
          const read = () => tracker.read(number);
          issue = await (purpose === "freeze" ? preload.run(number, read) : read());
        } catch {
          throw new GitHubCandidateReadError("body");
        }
        if (signal.aborted || !matchesPlanningIssue(issue, number, repositories) || !planningEligible(issue)) return [];
        return [purpose === "freeze" ? structuredClone(issue) : issue];
      }

      let rows: Awaited<ReturnType<IssueTracker["candidates"]>>;
      try {
        rows = await tracker.candidates(new Set(claims.keys()));
      } catch {
        throw new GitHubCandidateReadError("list");
      }
      const available: IssueDetail[] = [];
      const limit = 8;
      let offset = 0;
      while (offset < rows.length && available.length < limit) {
        const batch = rows.slice(offset, offset + limit - available.length);
        let issues: IssueDetail[];
        try {
          issues = await Promise.all(batch.map(row => tracker.read(row.number)));
        } catch {
          // 任一正文缺失都会使本轮候选不完整，不能继续选单。
          throw new GitHubCandidateReadError("body");
        }
        available.push(...issues.filter((issue, index) => issue.number === batch[index]?.number && planningEligible(issue)));
        offset += batch.length;
      }
      return available;
    },
  };
}
