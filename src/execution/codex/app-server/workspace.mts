import { record, type RequestId } from "./messages.mts";

export type WorkspaceCommand = (command: string, signal: AbortSignal) => Promise<string>;

export const workspaceTool = {
  type: "function", name: "workspace_shell",
  description: "在工单专属容器执行 sh，可用 node -e 和 fs.writeFileSync 原地改写批准文件。每次从仓库根目录开始，只有批准文件的内容跨命令保留。",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
};

export function workspaceRequests(run: WorkspaceCommand, send: (value: Record<string, unknown>) => void, fail: () => void) {
  const controller = new AbortController();
  const requests = new Set<RequestId>();
  const calls = new Set<string>();
  let pending = Promise.resolve();
  let active = 0;
  return {
    handle(id: RequestId, params: Record<string, unknown>, thread: string | undefined, turn: string | undefined) {
      if (requests.has(id)) return;
      requests.add(id);
      const args = record(params.arguments);
      const command = args?.command;
      if (!thread || !turn || params.threadId !== thread || params.turnId !== turn || params.namespace != null
        || params.tool !== workspaceTool.name || typeof params.callId !== "string" || !params.callId || calls.has(params.callId)
        || !args || Object.keys(args).length !== 1 || typeof command !== "string" || !command.trim()
        || command.includes("\0") || Buffer.byteLength(command) > 64 * 1024) {
        send({ id, error: { code: -32602, message: "Invalid workspace request" } });
        return;
      }
      calls.add(params.callId);
      active++;
      // 同一工作区串行执行，关闭后禁止启动排队命令或从仍在写入的文件取证。
      pending = pending.then(async () => {
        controller.signal.throwIfAborted();
        const text = await run(command, controller.signal);
        active--;
        if (!controller.signal.aborted) send({ id, result: { success: true, contentItems: [{ type: "inputText", text }] } });
      }).catch(fail);
    },
    close() {
      controller.abort();
      return { active, pending };
    },
  };
}
