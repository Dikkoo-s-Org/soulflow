import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export function connectAppServer(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const input = createInterface({ input: child.stdout });

  return {
    send(message: Record<string, unknown>) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },
    subscribe(onLine: (line: string) => void, disconnect: () => void) {
      child.on("error", disconnect);
      child.stdin.on("error", disconnect);
      input.on("error", disconnect);
      input.on("close", disconnect);
      input.on("line", onLine);
    },
    close() {
      child.stdin.destroy();
      input.close();
      child.kill();
    },
  };
}
