import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ClientInfo } from "./codex-app-server-types/ClientInfo.ts";
import type { GetAccountParams } from "./codex-app-server-types/GetAccountParams.ts";
import type { GetAccountRateLimitsParams } from "./codex-app-server-types/GetAccountRateLimitsParams.ts";

const identitySalt = randomBytes(32);
const localEnvironment = new Set(["HOME", "PATH", "CODEX_HOME", "TMPDIR", "LANG", "LC_ALL", "XDG_CONFIG_HOME",
  "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "USERPROFILE", "SystemRoot"]);
const planTypes = new Set(["free", "go", "plus", "pro", "prolite", "promax", "team", "business",
  "self_serve_business_prolite", "self_serve_business_usage_based", "ent26", "enterprise_cbp_automation",
  "enterprise_cbp_usage_based", "enterprise", "edu", "edu_plus", "edu_pro", "sci", "sci_plus"]);

export type CodexIdentity = { ref: string; plan?: string };
export type CodexAccountStatus = CodexIdentity & { remaining?: number; limited?: boolean };

function object(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// 保留旧对端接受的最小初始化报文。请求 ID 由每次本地探测分配。
type WireClientInfo = Pick<ClientInfo, "name" | "version"> & Partial<Pick<ClientInfo, "title">>;
type ProbeRequest =
  | { id: 1; method: "initialize"; params: { clientInfo: WireClientInfo } }
  | { id: 2 | 4; method: "account/read"; params: GetAccountParams }
  | { id: 3; method: "account/rateLimits/read"; params: GetAccountRateLimitsParams };
type AcceptResult = (result: Record<string, unknown>) => void;

export function createCodexProbe(input: Readable, output: Writable, accountParams: GetAccountParams) {
  const lines = createInterface({ input });
  let pending: { id: ProbeRequest["id"]; accept: AcceptResult; unavailable?: () => void } | undefined;
  let closed = false;

  function close() {
    if (closed) return;
    closed = true;
    pending = undefined;
    lines.close();
  }

  function send(message: ProbeRequest | { method: "initialized" }) {
    output.write(`${JSON.stringify(message)}\n`);
  }

  function request(message: ProbeRequest, accept: AcceptResult, unavailable?: () => void) {
    pending = { id: message.id, accept, ...(unavailable ? { unavailable } : {}) };
    send(message);
  }

  function readAccount(id: 2 | 4, accept: AcceptResult) {
    request({ id, method: "account/read", params: accountParams }, accept);
  }

  function start(clientInfo: ClientInfo, acceptAccount: AcceptResult, onFailure: () => void) {
    function fail() {
      if (closed) return;
      close();
      onFailure();
    }
    lines.once("close", fail);
    lines.on("line", line => {
      if (!pending) return;
      let decoded: unknown;
      try { decoded = JSON.parse(line); } catch { fail(); return; }
      const reply = object(decoded);
      if (!reply || "method" in reply || reply.id !== pending.id) return;
      const { accept, unavailable } = pending;
      pending = undefined;
      const result = object(reply.result);
      if ("error" in reply || !result) (unavailable ?? fail)();
      else accept(result);
    });
    const { name, title, version } = clientInfo;
    request({ id: 1, method: "initialize", params: { clientInfo: { name, version, ...(title === null ? {} : { title }) } } }, () => {
      send({ method: "initialized" });
      readAccount(2, acceptAccount);
    });
  }

  function readLimits(accept: (result: unknown) => void) {
    request({ id: 3, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } }, accept,
      () => accept(undefined));
  }

  return { start, readLimits, confirmAccount: (accept: AcceptResult) => readAccount(4, accept), close };
}

export function codexLoginEnvironment(directory?: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => localEnvironment.has(key)));
  // 凭据由独立 App Server 登录目录管理，工作台只传递该目录。
  return directory ? { ...env, CODEX_HOME: directory } : env;
}

export function codexIdentity(accountResult: unknown): CodexIdentity | undefined {
  const result = object(accountResult);
  const account = object(result?.account);
  const id = result?.userId;
  if (account?.type !== "chatgpt" || typeof id !== "string" || !id.trim()) return;
  const plan = typeof account.planType === "string" && planTypes.has(account.planType) ? account.planType : undefined;
  return { ref: createHmac("sha256", identitySalt).update(id).digest("hex").slice(0, 24), ...(plan ? { plan } : {}) };
}

export function codexAllowance(rateResult: unknown) {
  const result = object(rateResult);
  const bucket = object(object(result?.rateLimitsByLimitId)?.codex) ?? object(result?.rateLimits);
  const codex = bucket && (bucket.limitId == null || bucket.limitId === "codex") ? bucket : undefined;
  // 后端明确禁止普通用量时，即使窗口还有余量也不能继续派单。
  const windows = [object(codex?.primary)?.usedPercent, object(codex?.secondary)?.usedPercent]
    .filter((used): used is number => typeof used === "number" && Number.isFinite(used) && used >= 0);
  const remaining = windows.length ? Math.max(0, 100 - Math.max(...windows)) : undefined;
  const blocked = result?.ordinaryUsageAllowed === false || codex?.spendControlReached === true
    || typeof codex?.rateLimitReachedType === "string" || remaining === 0;
  const limited = blocked ? true : result?.ordinaryUsageAllowed === true ? false : undefined;
  return { ...(remaining === undefined ? {} : { remaining }), ...(limited === undefined ? {} : { limited }) };
}

export async function probeCodexAccount(directory: string, workspace: string, timeoutMs: number): Promise<CodexAccountStatus | undefined> {
  const child = spawn("codex", ["--disable", "apps", "--disable", "plugins", "--disable", "hooks", "app-server", "--listen", "stdio://"],
    { cwd: workspace, env: codexLoginEnvironment(directory), stdio: ["pipe", "pipe", "ignore"] });
  let identity: CodexIdentity | undefined;
  let allowance: ReturnType<typeof codexAllowance> | undefined;
  const probe = createCodexProbe(child.stdout, child.stdin, { refreshToken: false });
  try {
    return await new Promise<CodexAccountStatus | undefined>(resolve => {
      const timer = setTimeout(() => finish(allowance === undefined ? identity : undefined), timeoutMs);
      function finish(result?: CodexAccountStatus) {
        clearTimeout(timer);
        probe.close();
        resolve(result);
      }
      function confirmIdentity(result: unknown) {
        const confirmed = codexIdentity(result);
        finish(confirmed && confirmed.ref === identity?.ref ? { ...confirmed, ...allowance } : undefined);
      }
      function observeLimits(result: unknown) {
        allowance = codexAllowance(result);
        probe.confirmAccount(confirmIdentity);
      }
      function observeIdentity(result: unknown) {
        identity = codexIdentity(result);
        if (!identity) return finish();
        probe.readLimits(observeLimits);
      }
      const fail = () => finish();
      child.once("error", fail);
      child.stdin.once("error", fail);
      child.stdout.once("error", fail);
      probe.start({ name: "soulflow-account-status", title: null, version: "0.1.0" }, observeIdentity, fail);
    });
  } finally {
    probe.close();
    child.stdin.destroy();
    child.kill();
  }
}
