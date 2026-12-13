import { sha256HexPattern, sha256Hex } from "../../integrity/sha256.mts";
import { TicketValidationError } from "../../planning/tickets/errors.mts";
import { scrubAuditText } from "../../audit/redaction.mts";
import type { Checkpoint } from "../../audit/contracts.mts";
import type { GitHubIssueEvent } from "../../delivery/issue/events.mts";
import { maxIssueBodyCharacters, type IssueDetail, type IssueTracker } from "../../connections/issue-tracker.mts";
import type { PlannedIssueBatch, PlannedIssueDraft } from "../../delivery/execution-contracts.mts";

export type { PlannedIssueBatch, PlannedIssueDraft } from "../../delivery/execution-contracts.mts";
export type IssuePublication = {
  key: string; batch: string; ticket: string; account: string; preparedAt: number;
  digest: string; number?: number;
};

const clockSkewAllowance = 86_400_000;
const maxIssueNumberCharacters = String(Number.MAX_SAFE_INTEGER).length;
const publicationMarker = (key: string) => `<!-- souflow-issue:${key} -->`;

export function issuePublicationKeys(body: string) {
  return [...body.matchAll(/^<!-- souflow-issue:([a-f0-9]{64}) -->$/gm)].flatMap(([, key]) => key ? [key] : []);
}

function render(batch: PlannedIssueBatch, draft: PlannedIssueDraft, marker: string, dependencies: readonly string[]) {
  return {
    title: scrubAuditText(draft.title).trim(),
    body: [`工单 ${draft.id} · 开发计划 v${batch.version}`, "",
      ...dependencies.map(number => `依赖 #${number}`), "",
      ...scrubAuditText(draft.body).replace(/\r\n?/g, "\n").trim().split("\n").map(line => line ? `> ${line}` : ">"),
      "", marker].join("\n"),
  };
}

export function preparePlannedIssues(batch: PlannedIssueBatch, repo: string) {
  const drafts = new Map(batch.drafts.map(draft => [draft.id, draft]));
  if (drafts.size !== batch.drafts.length) throw new TicketValidationError("工单校验未通过：工单编号重复。");
  const remaining = new Set(drafts.keys());
  const sorted: PlannedIssueDraft[] = [];
  while (remaining.size) {
    const ready = batch.drafts.filter(draft => remaining.has(draft.id) && draft.dependsOn.every(id => !remaining.has(id) && drafts.has(id)));
    if (!ready.length) throw new TicketValidationError("工单校验未通过：依赖缺失或有环。");
    for (const draft of ready) {
      remaining.delete(draft.id);
      sorted.push(draft);
    }
  }
  return sorted.map(draft => {
    const key = sha256Hex(JSON.stringify([repo.toLowerCase(), batch.id, draft.id]));
    const marker = publicationMarker(key);
    // 审核时还没有 GitHub 编号，按最多可能的位数验证完整发布正文。
    const maximum = render(batch, draft, marker, draft.dependsOn.map(() => "9".repeat(maxIssueNumberCharacters)));
    if (!maximum.title || /[\r\n\0]/.test(maximum.title) || maximum.body.includes("\0")
      || maximum.body.length > maxIssueBodyCharacters || draft.body.includes("<!-- souflow-issue:")) {
      throw new TicketValidationError(`工单校验未通过：${draft.id} 的 Issue 标题、正文或发布标记无效。`);
    }
    return { draft, key, marker };
  });
}

export class PublishedRepairChanged extends Error {}

export async function readPublishedRepair(batch: PlannedIssueBatch, tracker: IssueTracker, number: number, allowClosed = false) {
  const prepared = preparePlannedIssues(batch, tracker.repo);
  const row = prepared[0];
  if (prepared.length !== 1 || row?.draft.id !== "REPAIR" || row.draft.dependsOn.length) throw Error("修复工单绑定无效。");
  const expected = render(batch, row.draft, row.marker, []);
  const issue = await tracker.read(number);
  if (issue.number !== number || (issue.state !== "OPEN" && !(allowClosed && issue.state === "CLOSED"))
    || issue.title !== expected.title || issue.body !== expected.body) {
    throw new PublishedRepairChanged("已关联修复 Issue 与原授权不一致。");
  }
  return issue;
}

async function readReservedIssueNumber(prior: IssuePublication,
  creation: Pick<NonNullable<IssueTracker["creation"]>, "findCreated">, marker: string, account: string) {
  if (prior.number !== undefined) return prior.number;
  const since = new Date(prior.preparedAt - clockSkewAllowance).toISOString();
  const found = await creation.findCreated(marker, account, since);
  if (found.length !== 1) throw Error("GitHub 建单结果待核对，尚未找到唯一回执。");
  return found[0];
}

export async function recoverPlannedIssuePublication(record: IssuePublication, tracker: IssueTracker, signal: AbortSignal) {
  const creator = tracker.creation;
  if (!creator || !sha256HexPattern.test(record.key)) throw Error("无法核对原建单标记。");
  signal.throwIfAborted();
  const marker = publicationMarker(record.key);
  const number = await readReservedIssueNumber(record, creator, marker, record.account);
  if (number === undefined || !Number.isSafeInteger(number) || number < 1) throw Error("GitHub 建单回执无效。");
  signal.throwIfAborted();
  const issue = await tracker.read(number);
  if (issue.number !== number || !issue.body.split(/\r?\n/).includes(marker)
    || sha256Hex(JSON.stringify([issue.title, issue.body])) !== record.digest) {
    throw Error("回读 Issue 与原建单意图不一致。");
  }
  signal.throwIfAborted();
  return { ...record, number };
}

export function createPlannedIssuePublication(store: Checkpoint<IssuePublication, GitHubIssueEvent>) {
  const receipts = new Map(store.load().map(record => [record.key, record]));
  const active = new Set<string>();

  function save(batch: PlannedIssueBatch, record: IssuePublication) {
    const action = record.number === undefined ? "creation-reserved" : "creation-confirmed";
    if (!store.save(record.key, record, { kind: "github.issue", flowId: batch.flowId, subject: record.key, details: {
      action, actor: batch.actor, batch: batch.id, planId: batch.planId, version: batch.version,
      ticket: record.ticket, number: record.number, githubAccount: record.account,
    } })) throw Error("无法保存 GitHub 建单状态。");
    receipts.set(record.key, record);
  }

  return async function publish(batch: PlannedIssueBatch, tracker: IssueTracker, signal: AbortSignal, expectedAccount?: string) {
    const creator = tracker.creation;
    if (!creator) throw Error("当前 GitHub 连接不支持创建 Issue。");
    if (active.has(batch.id)) throw Error("该批次正在创建 Issue。");
    active.add(batch.id);
    try {
      const account = await tracker.account();
      if (expectedAccount && account.toLowerCase() !== expectedAccount.toLowerCase()) throw Error("建单账号与原授权不一致。");
      const prepared = preparePlannedIssues(batch, tracker.repo);
      const published = new Map<string, IssueDetail>();
      for (const { draft, key, marker } of prepared) {
        signal.throwIfAborted();
        const dependencies = draft.dependsOn.map(id => {
          const upstream = published.get(id);
          if (!upstream) throw Error("前置 Issue 回执缺失。");
          return String(upstream.number);
        });
        const { title, body } = render(batch, draft, marker, dependencies);
        const inputDigest = sha256Hex(JSON.stringify([title, body]));
        const prior = receipts.get(key);
        if (prior && (prior.digest !== inputDigest || prior.account.toLowerCase() !== account.toLowerCase())) {
          throw Error("已保留的建单请求与授权内容不一致。");
        }
        const intent = prior ?? { key, batch: batch.id, ticket: draft.id, account, digest: inputDigest, preparedAt: Date.now() };
        let number: number | undefined;
        if (prior) {
          number = await readReservedIssueNumber(prior, creator, marker, account);
        } else {
          // GitHub 建单没有幂等键，必须在首次写入前保留意图。
          save(batch, intent);
          number = await creator.create({ title, body }, account);
        }
        if (number === undefined || !Number.isSafeInteger(number) || number < 1) throw Error("GitHub 建单回执无效。");
        signal.throwIfAborted();
        const issue = await tracker.read(number);
        if (issue.number !== number || issue.title !== title || issue.body !== body) {
          throw Error("回读 Issue 与已授权内容不一致。");
        }
        if (prior?.number === undefined) save(batch, { ...intent, number });
        published.set(draft.id, issue);
      }
      return published;
    } finally {
      active.delete(batch.id);
    }
  };
}
