import { readRemoteFiles } from "./remote-worker-ingress.mts";
import type { WorkbenchHttpOptions } from "./workbench-http-options.mts";
import { readJson, type WorkbenchRequest } from "./workbench-http-request.mts";

export function routeRemoteGet({ path, member, githubActor, send }: WorkbenchRequest, remoteLink: WorkbenchHttpOptions["remoteLink"]) {
  if (path === "/api/remote/personal-devices" && remoteLink) {
    if (!member) return send(403, { error: "请以工作台成员身份登录。" });
    const code = remoteLink.code;
    const workers = new Map(code?.snapshot().devices.map(worker => [worker.id, worker]));
    const devices = remoteLink.handoff.snapshot().devices
      .filter(device => remoteLink.handoff.ownsDevice(device.id, githubActor))
      .map(({ id, name }) => {
        const worker = workers.get(id);
        const online = worker?.online === true;
        const slots = worker?.slots ?? 0;
        return { id, name, owner: githubActor, permitted: code?.permits(id) === true,
          online, ready: online && worker?.ready === true, slots,
          availableSlots: online ? Math.max(0, slots - (worker?.count ?? 0)) : 0 };
      });
    const identity = githubActor === member.label ? member.label : `${member.label}（${githubActor}）`;
    return send(200, { identity, devices });
  }
}

export async function routeRemotePost({ request, path, member, githubActor, allowed, send }: WorkbenchRequest, { remoteLink, workspace }: Pick<WorkbenchHttpOptions, "remoteLink" | "workspace">) {
  const pairing = /^\/api\/remote\/personal-devices\/(pair|confirm)$/.exec(path)?.[1];
  const revokeOwned = /^\/api\/remote\/personal-devices\/([a-f0-9-]{36})\/revoke$/.exec(path)?.[1];
  if (remoteLink && (pairing || revokeOwned)) {
    if (!member) return send(403, { error: "请以工作台成员身份登录。" });
    if (revokeOwned) {
      if (!remoteLink.handoff.ownsDevice(revokeOwned, githubActor)) return send(404, { error: "找不到可撤销的设备。" });
      const status = remoteLink.handoff.revoke(revokeOwned, githubActor);
      if (status === 200) remoteLink.code?.disconnect(revokeOwned);
      return send(status, status === 200 ? { revoked: true } : { error: "无法撤销设备接入。" });
    }
    const endpoint = remoteLink.ingress.endpoint();
    if (!endpoint) return send(503, { error: "设备 HTTPS 接口尚未启动。" });
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    const input = body.value as { name?: unknown; code?: unknown } | null;
    if (pairing === "pair") {
      const result = remoteLink.handoff.startPairing(input?.name, githubActor);
      return send(result.status, result.status === 201 ? { code: result.code, expiresAt: result.expiresAt }
        : { error: result.status === 422 ? "请填写有效的设备名称。" : "暂时无法发起配对。" });
    }
    const result = remoteLink.handoff.confirmPairing(input?.code, githubActor);
    return send(result.status, result.status === 201 ? { ...result.bundle, endpoint, certificate: remoteLink.cert }
      : { error: result.status === 409 ? "配对码无效或已过期，或设备名称、数量与现有登记冲突。" : "暂时无法保存绑定。" });
  }
  const revokeDevice = /^\/api\/remote\/devices\/([a-f0-9-]{36})\/revoke$/.exec(path)?.[1];
  if (remoteLink && (path === "/api/remote/devices" || path === "/api/remote/jobs" || revokeDevice)) {
    if (!allowed("implementer", "remote.handoff")) return true;
    const actor = member?.login ?? member?.id ?? "personal";
    if (revokeDevice) {
      const status = remoteLink.handoff.revoke(revokeDevice, actor);
      if (status === 200) remoteLink.code?.disconnect(revokeDevice);
      return send(status, status === 200 ? { revoked: true } : { error: "无法撤销设备接入。" });
    }
    const body = await readJson(request);
    if ("status" in body) return send(body.status, { error: body.error });
    if (path === "/api/remote/devices") {
      const endpoint = remoteLink.ingress.endpoint();
      if (!endpoint) return send(503, { error: "局域网设备接口尚未启动。" });
      const result = remoteLink.handoff.addDevice((body.value as { name?: unknown } | null)?.name, actor);
      if (result.status !== 201) return send(result.status, { error: "设备名称无效、已存在或暂时无法保存。" });
      return send(201, { ...result.bundle, endpoint, certificate: remoteLink.cert, ...remoteLink.timing });
    }
    const selection = body.value as { deviceId?: unknown; paths?: unknown } | null;
    if (typeof selection?.deviceId === "string" && remoteLink.code?.permits(selection.deviceId)) {
      return send(422, { error: "此设备接收调度器派发的代码工单。" });
    }
    try {
      if (workspace === undefined) return send(503, { error: "局域网设备接口尚未启动。" });
      const { revision, files } = await readRemoteFiles(workspace, selection?.paths);
      const result = remoteLink.handoff.enqueue(selection?.deviceId, revision, files, actor);
      return send(result.status, result.status === 201 ? { id: result.id } : { error: "请检查设备与当前未完成工单。" });
    } catch {
      return send(422, { error: "请选择已提交到 docs/ 的普通 Markdown 文件。" });
    }
  }
}
