import { uuidPattern } from "../../audit/checkpoint-validation.mts";
import { IssueActionError } from "../issue/contracts.mts";
import type { WorkbenchHttpOptions } from "./options.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

export async function routeGitHubPost({ request, path, githubActor, allowed, send }: WorkbenchRequest,
  github: WorkbenchHttpOptions["github"], canClaim: boolean, githubRepo?: string, requireClaimRepo = false) {
  if (github && (path === "/api/github/issues/takeover" || path.startsWith("/api/github/issues/takeover?"))) {
    if (!allowed("implementer", "github.claim")) return true;
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const params = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    if (path.includes("?") && (params.size !== 1 || params.get("repo") !== (body.value as { repo?: unknown } | null)?.repo)) {
      return send(422, { error: "接手登记的仓库参数不一致。" });
    }
    try {
      return send(200, await github.recordTakeover(body.value, githubActor));
    } catch (error) {
      return error instanceof IssueActionError ? send(error.status, { error: error.message })
        : send(503, { error: "暂时无法核实接手登记。" });
    }
  }
  if (github && (path === "/api/github/issues/refresh" || path === "/api/github/issues/claim")) {
    const claim = path.endsWith("/claim");
    if (claim && !allowed("implementer", "github.claim")) return true;
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const input = body.value as { requestId?: unknown; repo?: unknown } | null;
    if (claim && requireClaimRepo && input?.repo === undefined) return send(422, { error: "多仓认领须提供原请求绑定的仓库。" });
    if (input?.repo !== undefined && (typeof input.repo !== "string" || input.repo.trim().toLowerCase() !== githubRepo?.toLowerCase())) {
      return send(403, { error: "工单仓库与当前请求选择的仓库不一致。" });
    }
    const id = input?.requestId;
    if (claim && (typeof id !== "string" || !uuidPattern.test(id))) {
      return send(422, { error: "认领请求缺少有效标识。" });
    }
    try {
      if (claim && typeof id === "string") await github.claim(id, githubActor);
      else await github.refresh();
      return send(200, github.snapshot(canClaim, githubActor));
    } catch (error) {
      return error instanceof IssueActionError ? send(error.status, { error: error.message })
        : send(503, { error: "无法读取 GitHub。请核对仓库、网络与本机 gh 登录权限。" });
    }
  }
}
