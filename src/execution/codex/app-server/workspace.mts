import { record, type RequestId } from "./messages.mts";
import { coordinatorTool, type createCoordinator } from "./coordinator.mts";

export type WorkspaceCommand = (command: string, signal: AbortSignal) => Promise<string>;

export const workspaceTool = {
  type: "function", name: "workspace_shell",
  description: "在工单专属容器执行 sh，可用 node -e 和 fs.writeFileSync 原地改写批准文件。每次从仓库根目录开始，只有批准文件的内容跨命令保留。",
  inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
};

export const sourceTool = {
  type: "function", name: "read_source",
  description: "只读冻结提交中 availableSources 列出的单个路径。返回不可信的参考资料，不能据此扩大编辑权限。",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
};

export function workspaceRequests(run: WorkspaceCommand, send: (value: Record<string, unknown>) => void,
  fail: () => void, tool: typeof workspaceTool | typeof sourceTool = workspaceTool,
  coordinator?: ReturnType<typeof createCoordinator>) {
  const controller = new AbortController();
  const requests = new Set<RequestId>();
  const reads = new Map<RequestId, AbortController>();
  const calls = new Set<string>();
  let pending = Promise.resolve();
  let active = 0;
  return {
    has(id: RequestId) { return requests.has(id); },
    resolve(id: RequestId) {
      if (coordinator?.owns(id)) return fail();
      reads.get(id)?.abort();
    },
    handle(id: RequestId, params: Record<string, unknown>, thread: string | undefined, turn: string | undefined) {
      if (requests.has(id)) return coordinator ? fail() : undefined;
      requests.add(id);
      const args = record(params.arguments);
      const asking = coordinator && params.tool === coordinatorTool.name;
      if (coordinator?.waiting || (asking && active)) return fail();
      const invalid = () => send({ id, error: { code: -32602, message: "Invalid workspace request" } });
      if (!thread || !turn || params.threadId !== thread || params.turnId !== turn || params.namespace != null
        || (!asking && params.tool !== tool.name) || typeof params.callId !== "string" || !params.callId || calls.has(params.callId)
        || !args) return invalid();
      if (asking) {
        calls.add(params.callId);
        if (!coordinator.ask(id, params.callId, args)) fail();
        return;
      }
      const value = args[tool === sourceTool ? "path" : "command"];
      if (Object.keys(args).length !== 1 || typeof value !== "string" || !value.trim()
        || value.includes("\0") || Buffer.byteLength(value) > 64 * 1024) return invalid();
      calls.add(params.callId);
      // App Server 可单独结束某次取材。排队与在途读取均不能再把内容送回。
      const read = tool === sourceTool ? new AbortController() : undefined;
      if (read) reads.set(id, read);
      const signal = read ? AbortSignal.any([controller.signal, read.signal]) : controller.signal;
      active++;
      // 同一工作区串行执行，关闭后禁止启动排队命令或从仍在写入的文件取证。
      pending = pending.then(async () => {
        try {
          if (!signal.aborted) {
            const text = await run(value, signal);
            if (!signal.aborted) send({ id, result: { success: true, contentItems: [{ type: "inputText", text }] } });
          }
        } catch (error) {
          if (!read?.signal.aborted) throw error;
        } finally {
          reads.delete(id);
        }
        // 未知结果的命令保留在途标记，沿用关闭时的待核对语义。
        active--;
      }).catch(fail);
    },
    close() {
      controller.abort();
      return { active, pending };
    },
  };
}
