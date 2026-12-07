import type { IncomingMessage } from "node:http";
import type { Member } from "../members.mts";

export const jsonMetadataBudget = 16_384;

export async function readJson(request: IncomingMessage, maxBytes = jsonMetadataBudget): Promise<{ value: unknown } | { status: number; error: string }> {
  if (request.headers["content-type"] !== "application/json") return { status: 415, error: "请提交 JSON。" };
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
    }
    if (size > maxBytes) return { status: 413, error: "内容太长。" };
    return { value: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { status: 400, error: "无法读取请求内容。" };
  }
}

export type WorkbenchRequest = {
  request: IncomingMessage;
  path: string;
  member: Member | undefined;
  githubActor: string;
  state: () => object;
  allowed: (role: "implementer" | "reviewer", action: string, subject?: string) => boolean;
  send: (status: number, body: object) => true;
};
