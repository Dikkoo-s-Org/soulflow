import { IssueActionError } from "./issue-dispatch-contracts.mts";
import type { WorkbenchHttpOptions } from "./workbench-http-options.mts";
import { readJson, type WorkbenchRequest } from "./workbench-http-request.mts";

export async function routeGitHubPost({ request, path, githubActor, allowed, send }: WorkbenchRequest, github: WorkbenchHttpOptions["github"], canClaim: boolean) {
  if (github && (path === "/api/github/issues/refresh" || path === "/api/github/issues/claim")) {
    const claim = path.endsWith("/claim");
    if (claim && !allowed("implementer", "github.claim")) return true;
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const id = (body.value as { requestId?: unknown } | null)?.requestId;
    if (claim && (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) {
      return send(422, { error: "认领请求缺少有效标识。" });
    }
    try {
      if (claim && typeof id === "string") await github.claim(id, githubActor);
      else await github.refresh();
      return send(200, github.snapshot(canClaim));
    } catch (error) {
      return error instanceof IssueActionError ? send(error.status, { error: error.message })
        : send(503, { error: "无法读取 GitHub。请核对仓库、网络与本机 gh 登录权限。" });
    }
  }
}
