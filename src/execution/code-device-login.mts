import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { codexLoginEnvironment, createCodexProbe } from "./codex-account-status.mts";
import { workerProtocolVersion } from "./code-worker-protocol.mts";

function startProbe() {
  return spawn("codex", ["app-server"], { env: codexLoginEnvironment(), stdio: ["pipe", "pipe", "ignore"] });
}

export async function probeCodeDeviceLogin(signal: AbortSignal,
  start: () => ChildProcessByStdio<Writable, Readable, null> = startProbe): Promise<boolean> {
  if (signal.aborted) return false;
  return new Promise(resolve => {
    const server = start();
    const probe = createCodexProbe(server.stdout, server.stdin, { refreshToken: false });
    let ready: boolean | undefined;
    function finish(result: boolean) {
      if (ready !== undefined) return;
      ready = result;
      probe.close();
      server.stdin.destroy();
      server.stdout.destroy();
      // 这是只读探测的临时进程。终结并等待回收后，才能发起下一次探测。
      server.kill("SIGKILL");
    }
    const abort = () => finish(false);
    server.once("error", abort);
    server.stdin.on("error", abort);
    server.stdout.on("error", abort);
    server.once("close", () => {
      signal.removeEventListener("abort", abort);
      probe.close();
      resolve(ready === true && !signal.aborted);
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) { abort(); return; }
    const clientInfo = { name: "souflow-code-device", title: null, version: String(workerProtocolVersion) };
    probe.start(clientInfo, ({ account }) => {
      finish(typeof account === "object" && account !== null && "type" in account && account.type === "chatgpt");
    }, abort);
  });
}
