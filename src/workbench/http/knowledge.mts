import { isEntryId, parseCommand } from "../../knowledge/entries.mts";
import type { Knowledge } from "../../knowledge/store.mts";
import type { WorkbenchHttpOptions } from "./options.mts";
import { uuidPattern } from "../../audit/checkpoint-validation.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

const root = "/api/knowledge";

export async function routeKnowledge({ request, path, member, send }: WorkbenchRequest, store?: Knowledge,
  github?: WorkbenchHttpOptions["github"]) {
  if (!store || member || (path !== root && !path.startsWith(`${root}/`))) return false;
  const { repo } = store;
  try {
    if (request.method === "GET") {
      if (path === root) {
        const [researchPathAvailable, planningAvailable] = await Promise.all([store.researchPathAvailable(), store.planningAvailable()]);
        return send(200, { repo, researchPathAvailable, planningAvailable });
      }
      if (path === `${root}/deliveries`) return send(200, { repo, items: github?.deliveryFacts(repo) ?? [] });
      const usage = `${root}/planning-usage`;
      if (path === usage || path.startsWith(`${usage}/`)) {
        const flowId = path === usage ? null : path.slice(usage.length + 1);
        if (flowId !== null && !uuidPattern.test(flowId)) return send(404, { error: "未找到会话。" });
        return send(200, { repo, events: await store.planningUsage(flowId) });
      }
      if (path === `${root}/approved`) return send(200, { repo, items: await store.list(true) });
      const id = path.slice(root.length + 1);
      if (!isEntryId(id)) return send(404, { error: "未找到经验。" });
      const [history, permissions, planning] = await Promise.all([
        store.history(id), store.researchPermissions(id), store.planningPermissions(id),
      ]);
      return send(200, { repo, history, permissions, planning });
    }
    if (request.method !== "POST" || path !== root) return false;
    const body = await readJson(request, 48 * 1024);
    if ("status" in body) return send(body.status, { error: body.error });
    const input = body.value;
    if (!input || typeof input !== "object" || !("repo" in input) || input.repo !== repo) {
      return send(409, { error: "项目已更换，请重新打开项目经验。" });
    }
    const { repo: _repo, ...data } = input;
    if ("action" in data && (data.action === "agent-queue" || data.action === "agent-review")) {
      if (!await store.canReview()) return send(403, { error: "本仓库未委托 Agent 审核经验。" });
      if (data.action === "agent-queue" && Object.keys(data).length === 1) {
        await store.refresh();
        const entries = await store.list(false);
        if (!await store.canReview()) return send(403, { error: "请重新核对本仓库的代审委托。" });
        return send(200, { repo, items: entries.filter(row => row.status === "pending")
          .map(({ id, version, available }) => ({ id, version, available })) });
      }
    }
    if ("action" in data && data.action === "refresh" && Object.keys(data).length === 1) {
      await store.refresh();
      return send(200, { repo, items: await store.list(false) });
    }
    const command = parseCommand(data);
    if (!command) return send(422, { error: "请核对经验内容、修订原因和版本。" });
    const entry = await store.change(command);
    if (entry && command.action === "agent-review") {
      const { id, version, status, author, reason } = entry;
      return send(200, { repo, entry: { id, version, status, author, reason } });
    }
    return entry ? send(200, { repo, entry })
      : send(409, { error: "版本或来源已变化，请核对最新记录。" });
  } catch {
    return send(503, { error: "项目经验库暂不可用，请核对专用数据库与初始化状态。" });
  }
}
