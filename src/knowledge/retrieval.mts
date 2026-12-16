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

export async function rankResearchPaths(question: string, signal: AbortSignal,
  read: () => Promise<(ResearchPermission & { body: string })[]>,
  similarity: (query: string, embedding: string) => Promise<number | undefined>) {
  const folder = process.env.SOULFLOW_TRIAL_ENCODER;
  if (!folder || !isAbsolute(folder) || !question.trim()) return [];
  try {
    const rows = (await read()).filter(row => sharesResearchTerm(question, row.body));
    signal.throwIfAborted();
    if (!rows.length) return [];
    const moduleUrl = new URL("../../scripts/knowledge/embedding.mts", import.meta.url).href;
    const { localEncoder } = await import(moduleUrl) as { localEncoder(folder: string): Encoder | Promise<Encoder> };
    signal.throwIfAborted();
    const encoder = await localEncoder(folder);
    try {
      signal.throwIfAborted();
      const query = await encoder.encode(question, true);
      if (!validVector(query)) return [];
      const ranked: { permission: ResearchPermission; similarity: number }[] = [];
      for (const { body, ...permission } of rows) {
        signal.throwIfAborted();
        // 由模型词表判定窗口。一条过长的历史经验不能排除后续可用条目。
        const embedding = await encoder.encode(body, false).catch(() => undefined);
        if (!embedding || !validVector(embedding)) continue;
        signal.throwIfAborted();
        const score = await similarity(query, embedding);
        if (score !== undefined && Number.isFinite(score) && score >= 0.5) ranked.push({ permission, similarity: score });
      }
      return ranked.sort((a, b) => b.similarity - a.similarity).map(row => row.permission);
    } finally {
      await encoder.close();
    }
  } catch {
    // 编码器和向量扩展只服务于可选推荐。
    return [];
  }
}
