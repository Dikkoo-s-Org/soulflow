import { request } from "node:https";
import type { CodeWorkerConfig } from "../../config/runtime.mts";

export function connector(endpoint: URL, config: { id: string; key: string; certificate: string }, limits: CodeWorkerConfig) {
  return (path: "check" | "wait" | "receipt" | "excerpt", value: object | undefined, signal: AbortSignal) => new Promise<{
    status: number; offer?: unknown; excerpt?: unknown; offersExcerpt?: boolean;
  }>((fulfill, reject) => {
    const payload = value === undefined ? undefined : JSON.stringify(value);
    const maxBytes = path === "wait" ? limits.waitBodyBytes : limits.messageBytes;
    if (payload !== undefined && Buffer.byteLength(payload) > maxBytes) { reject(Error("设备消息超过上限。")); return; }
    const req = request(new URL(`/v1/code-workers/${config.id}/${path}`, endpoint), {
      method: path === "check" ? "GET" : "POST", ca: config.certificate, signal, timeout: limits.httpTimeoutMs,
      headers: { ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
        Authorization: `Bearer ${config.key}` },
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limits.messageBytes) req.destroy(Error("设备响应超过上限。"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const status = response.statusCode ?? 503;
          const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
          fulfill({ status, offer: body?.offer, ...(path === "excerpt" ? { excerpt: body?.excerpt } : {}),
            ...(path === "wait" && response.headers["souflow-excerpt"] === "1" ? { offersExcerpt: true } : {}) });
        } catch (error) { reject(error); }
      });
    });
    req.on("timeout", () => req.destroy(Error("连接超时。")));
    req.on("error", reject);
    req.end(payload);
  });
}
