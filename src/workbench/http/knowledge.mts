import { isEntryId, parseCommand } from "../../knowledge/entries.mts";
import type { Knowledge } from "../../knowledge/store.mts";
import { readJson, type WorkbenchRequest } from "./request.mts";

const root = "/api/knowledge";

export async function routeKnowledge({ request, path, member, send }: WorkbenchRequest, store?: Knowledge) {
  if (!store || member || (path !== root && !path.startsWith(`${root}/`))) return false;
  const { repo } = store;
  try {
    if (request.method === "GET") {
      if (path === root) return send(200, { repo, researchPathAvailable: await store.researchPathAvailable() });
      if (path === `${root}/approved`) return send(200, { repo, items: await store.list(true) });
      const id = path.slice(root.length + 1);
      if (!isEntryId(id)) return send(404, { error: "未找到经验。" });
      const [history, permissions] = await Promise.all([store.history(id), store.researchPermissions(id)]);
      return send(200, { repo, history, permissions });
    }
    if (request.method !== "POST" || path !== root) return false;
    const body = await readJson(request, 48 * 1024);
    if ("status" in body) return send(body.status, { error: body.error });
    const input = body.value;
    if (!input || typeof input !== "object" || !("repo" in input) || input.repo !== repo) {
      return send(409, { error: "项目已更换，请重新打开项目经验。" });
    }
    const { repo: _repo, ...data } = input;
    if ("action" in data && data.action === "refresh" && Object.keys(data).length === 1) {
      await store.refresh();
      return send(200, { repo, items: await store.list(false) });
    }
    const command = parseCommand(data);
    if (!command) return send(422, { error: "请核对经验内容、修订原因和版本。" });
    const entry = await store.change(command);
    return entry ? send(200, { repo, entry })
      : send(409, { error: "版本或来源已变化，请核对最新记录。" });
  } catch {
    return send(503, { error: "项目经验库暂不可用，请核对专用数据库与初始化状态。" });
  }
}
