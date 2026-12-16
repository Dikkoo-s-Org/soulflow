import { isAbsolute } from "node:path";
import type { ResearchPermission } from "./entries.mts";

type Encoder = {
  encode(text: string, query: boolean): Promise<string>;
  close(): Promise<void>;
};

function validVector(value: string) {
  const vector: unknown = JSON.parse(value);
  return Array.isArray(vector) && vector.length === 512
    && vector.every(value => typeof value === "number" && Number.isFinite(value))
    && vector.some(value => value !== 0);
}

// 相似度只用于排序。另需正文与问题共享短语或源码标识符，不以单个通用词放行。
export function sharesResearchTerm(question: string, body: string) {
  const terms = (text: string) => [...text.toLowerCase().matchAll(/(?=([\p{Script=Han}]{4}))|[a-z][a-z0-9_]{3,}/gu)]
    .map(match => match[1] ?? match[0]);
  const query = new Set(terms(question));
  const shared = new Set(terms(body).filter(term => query.has(term)));
  return shared.size >= 2;
}

type RankingFailure = "lookup-failed" | "encoder-unavailable" | "encoding-failed" | "ranking-failed";

export async function rankResearchPaths<Permission extends ResearchPermission = ResearchPermission>(question: string, signal: AbortSignal,
  read: () => Promise<(Permission & { body: string })[]>,
  similarity: (query: string, embedding: string) => Promise<number | undefined>, note?: (reason: RankingFailure) => void) {
  const folder = process.env.SOULFLOW_TRIAL_ENCODER;
  if (!folder || !isAbsolute(folder)) {
    note?.("encoder-unavailable");
    return [];
  }
  if (!question.trim()) return [];
  let failure: RankingFailure = "lookup-failed";
  try {
    const rows = (await read()).filter(row => sharesResearchTerm(question, row.body));
    signal.throwIfAborted();
    if (!rows.length) return [];
    failure = "encoder-unavailable";
    const moduleUrl = new URL("../../scripts/knowledge/embedding.mts", import.meta.url).href;
    const { localEncoder } = await import(moduleUrl) as { localEncoder(folder: string): Encoder | Promise<Encoder> };
    signal.throwIfAborted();
    const encoder = await localEncoder(folder);
    try {
      signal.throwIfAborted();
      failure = "encoding-failed";
      const query = await encoder.encode(question, true);
      if (!validVector(query)) {
        note?.(failure);
        return [];
      }
      const ranked: { permission: Omit<Permission & { body: string }, "body">; similarity: number }[] = [];
      let compared = false;
      for (const { body, ...permission } of rows) {
        signal.throwIfAborted();
        // 由模型词表判定窗口。一条过长的历史经验不能排除后续可用条目。
        failure = "encoding-failed";
        const embedding = await encoder.encode(body, false).catch(() => undefined);
        if (!embedding || !validVector(embedding)) continue;
        signal.throwIfAborted();
        failure = "ranking-failed";
        const score = await similarity(query, embedding);
        compared = true;
        if (score !== undefined && Number.isFinite(score) && score >= 0.5) ranked.push({ permission, similarity: score });
      }
      if (!compared) note?.("encoding-failed");
      return ranked.sort((a, b) => b.similarity - a.similarity).map(row => row.permission);
    } finally {
      await encoder.close();
    }
  } catch {
    // 编码器和向量扩展只服务于可选推荐。
    note?.(failure);
    return [];
  }
}
