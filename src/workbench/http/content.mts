import type { ServerResponse } from "node:http";
import type { createArticleWriter } from "../../content/article.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

export function contentEndpoint(write: ReturnType<typeof createArticleWriter>) {
  let busy = false;
  return async ({ request, send }: WorkbenchRequest, response: ServerResponse) => {
    const input = await readJson(request, 96 * 1024);
    if ("status" in input) return send(input.status, { error: input.error });
    const data = input.value;
    if (!data || typeof data !== "object" || !("transcript" in data)
      || typeof data.transcript !== "string" || !data.transcript.trim()) {
      return send(422, { error: "请先说说你的想法。" });
    }
    if (busy) return send(409, { error: "上一份稿件仍在处理，请稍后再试。" });
    if (response.destroyed) return;
    busy = true;
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    try {
      const result = await write(data.transcript, controller.signal).catch(() => undefined);
      if (controller.signal.aborted) return;
      if (!result) return send(502, { error: "这次没能成稿，请核对本机 Codex 登录状态或稍后重试。" });
      return send(200, result);
    } finally {
      busy = false;
    }
  };
}
