import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runtimeTimeout } from "../../config/runtime.mts";
import { dispatchConcurrency } from "../../config/workbench.mts";
import { createGitHubIssues, validateGitHubRepo } from "../../connections/github/tracker.mts";
import { assertRelativeMarkdownPlanPath } from "../../connections/git/planning.mts";
import type { IssueTracker } from "../../connections/issue-tracker.mts";
import { readRepositoryJestCheck } from "../../delivery/validation.mts";
import { createCodexAdmission } from "../../execution/codex/admission.mts";
import { createMembers } from "../members.mts";
import type { LiveOptions, RepositorySettings, StartWorkbench, WorkbenchOptions } from "../server-options.mts";
import { readTrustedVerificationConfigs } from "../trusted-verification.mts";

export function readRepositorySettings(raw: string | undefined): RepositorySettings | undefined {
  if (raw === undefined) return;
  try {
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items)) throw Error();
    const settings = new Map<string, unknown>();
    for (const entry of items) {
      if (!object(entry) || typeof entry.repo !== "string") throw Error();
      const { repo, ...value } = entry;
      const name = repo.trim().toLowerCase();
      if (settings.has(name)) throw Error();
      settings.set(name, value);
    }
    return repositorySettings(Object.fromEntries(settings));
  } catch {
    throw Error("SOULFLOW_GITHUB_REPOSITORIES 须按 owner/repository 配置工作区、成员和可选的计划路径，仓库名不得重复。");
  }
}

function retainedRepository(auditPath: string, configured: string | undefined, defaultRepo: string):
  { repo: string; reuseDatabase: boolean; bindingPath?: string } {
  const bindingPath = `${auditPath}.repository`;
  if (existsSync(bindingPath)) {
    const binding: unknown = JSON.parse(readFileSync(bindingPath, "utf8"));
    if (!object(binding) || typeof binding.repo !== "string" || typeof binding.reuseDatabase !== "boolean") {
      throw Error("工作台的原仓归属记录无效。");
    }
    validateGitHubRepo(binding.repo);
    return { repo: binding.repo.toLowerCase(), reuseDatabase: binding.reuseDatabase };
  }
  const reuseDatabase = existsSync(auditPath);
  if (reuseDatabase && !configured) throw Error("启用多仓前须通过 SOULFLOW_PROJECT_GITHUB_REPO 绑定旧工作台的仓库。");
  if (reuseDatabase) {
    const previous = new DatabaseSync(auditPath, { readOnly: true });
    try {
      const table = previous.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workbench_checkpoints'").get();
      const rows = table ? previous.prepare(`
        SELECT DISTINCT substr(area, instr(area, ':') + 1) AS repo
        FROM workbench_checkpoints
        WHERE area LIKE 'github-issues:%' OR area LIKE 'github-proposals:%'
          OR area LIKE 'github-publications:%' OR area LIKE 'github-pre-pr-amendments:%' OR area LIKE 'github-issue-usage:%'
        UNION
        SELECT DISTINCT json_extract(payload, '$.flow.project.github.repo') AS repo
        FROM workbench_checkpoints
        WHERE area = 'flows' AND json_valid(payload)
      `).all() : [];
      if (rows.some(row => row.repo != null && (typeof row.repo !== "string" || row.repo.toLowerCase() !== defaultRepo))) {
        throw Error("旧工作台的 GitHub 工单与本次首次绑定的仓库不一致。");
      }
    } finally { previous.close(); }
  }
  // 让原仓服务先验证旧数据库和工作区的绑定，再持久化仓库归属。
  return { repo: defaultRepo, reuseDatabase, bindingPath };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function repositorySettings(value: unknown): RepositorySettings {
  if (!object(value) || !Object.keys(value).length) throw Error("多仓配置至少需要一个仓库。");
  const entries = new Map<string, RepositorySettings[string]>();
  for (const [name, setting] of Object.entries(value)) {
    const repo = name.trim().toLowerCase();
    validateGitHubRepo(repo);
    if (entries.has(repo)) throw Error(`多仓配置重复指定 ${repo}。`);
    if (!object(setting) || typeof setting.workspace !== "string" || !isAbsolute(setting.workspace)
      || (setting.planPath !== undefined && (typeof setting.planPath !== "string" || !setting.planPath.trim()))
      || !object(setting.members) || !Object.keys(setting.members).length) {
      throw Error(`仓库 ${repo} 需要配置绝对工作区路径和成员身份。`);
    }
    const members = Object.fromEntries(Object.entries(setting.members).map(([member, login]) => {
      if (!/^[a-z][a-z0-9_-]{0,31}$/.test(member) || typeof login !== "string" || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(login)) {
        throw Error(`仓库 ${repo} 的成员或 GitHub 登录名格式无效。`);
      }
      return [member, login];
    }));
    const repositoryJest = setting.repositoryJest === undefined ? undefined : readRepositoryJestCheck(repo, setting.repositoryJest);
    entries.set(repo, { workspace: setting.workspace, members,
      ...(typeof setting.planPath === "string" ? { planPath: setting.planPath } : {}),
      ...(repositoryJest ? { repositoryJest: { packagePath: repositoryJest.packagePath, testFile: repositoryJest.testFile } } : {}),
      ...(setting.verificationBundle === undefined ? {}
        : { verificationBundle: readTrustedVerificationConfigs(JSON.stringify(setting.verificationBundle)) }) });
  }
  return Object.fromEntries(entries);
}

function repositoryPaths(repo: string, setting: RepositorySettings[string], needsPlan: boolean) {
  try {
    const workspace = realpathSync(setting.workspace);
    const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: runtimeTimeout("SOULFLOW_GITHUB_QUERY_TIMEOUT_MS"),
    }).trim();
    const matches = (url: string) => /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+)$/i
      .exec(url)?.[1]?.replace(/\.git$/i, "").toLowerCase() === repo;
    if (realpathSync(git("rev-parse", "--show-toplevel")) !== workspace
      || !git("remote", "get-url", "--all", "origin").split("\n").every(matches)
      || !git("remote", "get-url", "--push", "--all", "origin").split("\n").every(matches)) throw Error();
    const { planPath } = setting;
    if (planPath !== undefined) {
      assertRelativeMarkdownPlanPath(planPath);
      const absolute = resolve(workspace, planPath);
      // 不把当前工作区的链接目标当成固定提交中获准读取的路径。
      if (realpathSync(absolute) !== absolute || !statSync(absolute).isFile()) throw Error();
    } else if (needsPlan) throw Error();
    return { workspace, planPath };
  } catch {
    throw Error(`仓库 ${repo} 的工作区、origin 或仓内计划路径不匹配。`);
  }
}

function createExecutionLimit(maxActive: number) {
  if (!Number.isSafeInteger(maxActive) || maxActive < 1) throw Error("跨仓派发需要正整数执行上限。");
  let active = 0;
  const pending = new Set<() => void>();
  return <Args extends unknown[], Result>(work: (...args: Args) => Promise<Result>) => async (...args: Args) => {
    const signal = args.find((arg): arg is AbortSignal => arg instanceof AbortSignal);
    signal?.throwIfAborted();
    if (active < maxActive) active++;
    else await new Promise<void>((release, reject) => {
      function start() {
        signal?.removeEventListener("abort", cancel);
        release();
      }
      function cancel() {
        pending.delete(start);
        reject(signal?.reason);
      }
      pending.add(start);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    try {
      signal?.throwIfAborted();
      return await work(...args);
    } finally {
      const next = pending.values().next().value;
      if (next) {
        pending.delete(next);
        next();
      } else active--;
    }
  };
}

export type RepositoryWorkbenchContext = {
  getAddress(): ReturnType<Server["address"]>;
  limit: ReturnType<typeof createExecutionLimit>;
  codex: { admission: ReturnType<typeof createCodexAdmission>; repo: string };
};

type RepositoryService = { server: Server; members: ReadonlyMap<string, IssueTracker> };

function send(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff" });
  response.end(JSON.stringify(body));
}

function closeService(server: Server) {
  return new Promise<void>(done => {
    server.once("workbenchClosed", done);
    // 仓库服务只提供请求处理，本机入口拥有监听端口。
    server.emit("close");
  });
}

export function createRepositoryWorkbench(
  start: (...args: [...Parameters<StartWorkbench>, context?: RepositoryWorkbenchContext]) => Server,
  address: string, receiptDelay: number | undefined, live: LiveOptions | undefined, auditPath: string | undefined,
  options: WorkbenchOptions, settings: RepositorySettings,
) {
  if (!live || !auditPath || auditPath === ":memory:") throw Error("多仓派发需要持久化的 Codex 工作台。");
  if (options.issueTracker || options.memberTrackers) throw Error("多仓连接必须使用各仓配置的工作区和成员身份。");
  const configurations = Object.entries(repositorySettings(settings));
  const defaultRepo = options.project?.githubRepo?.trim().toLowerCase() ?? configurations[0]?.[0];
  if (!defaultRepo || !configurations.some(([repo]) => repo === defaultRepo)) throw Error("默认 GitHub 仓库不在多仓配置中。");
  const stageRepo = options.stageBackfill?.approval.repo;
  const mergeRepo = options.autoMerge?.policy.repo.toLowerCase();
  for (const repo of [stageRepo, mergeRepo]) {
    if (repo && !configurations.some(([configured]) => configured === repo)) throw Error("自动交付的仓库不在多仓配置中。");
  }
  const memberFor = options.members && createMembers(options.members);
  const actors = options.members ? new Set(["implementer", "reviewer", ...Object.keys(options.members.additionalImplementers ?? {})])
    : new Set(["personal"]);
  const connections = configurations.map(([repo, setting]) => {
    const paths = repositoryPaths(repo, setting, !!options.issueDelivery?.conversation);
    if (Object.keys(setting.members).some(member => !actors.has(member))) throw Error(`仓库 ${repo} 绑定了未登记的工作台成员。`);
    return { repo, setting, ...paths };
  }).map(({ repo, setting, workspace, planPath }) => {
    const track = options.repositoryTracker ?? createGitHubIssues;
    const members = new Map(Object.entries(setting.members).map(([member, login]) => {
      const tracker = track(workspace, repo, login);
      if (tracker.repo.toLowerCase() !== repo) throw Error(`仓库 ${repo} 的 GitHub 连接不匹配。`);
      return [member, tracker] as const;
    }));
    const tracker = members.get("implementer") ?? members.get("personal") ?? members.values().next().value;
    if (!tracker) throw Error(`仓库 ${repo} 缺少 GitHub 连接。`);
    const repositoryJest = setting.repositoryJest && readRepositoryJestCheck(repo, setting.repositoryJest);
    return { repo, workspace, planPath, tracker, members, verificationBundle: setting.verificationBundle, repositoryJest };
  });
  const retained = retainedRepository(auditPath, options.project?.githubRepo, defaultRepo);
  if (!connections.some(connection => connection.repo === retained.repo)) throw Error("多仓配置须包含已绑定的原工作台仓库。");
  const services = new Map<string, RepositoryService>();
  const capacity = options.dispatchConcurrency ?? dispatchConcurrency({});
  const limit = createExecutionLimit(capacity);
  const admission = createCodexAdmission(capacity);
  const front = createServer((request, response) => {
    const bound = front.address();
    if (!bound || typeof bound === "string" || request.headers.host !== `${address}:${bound.port}`) {
      return send(response, 403, { error: "请从本机演示地址访问。" });
    }
    const target = request.url ?? "";
    const queryStart = target.indexOf("?");
    const path = queryStart < 0 ? target : target.slice(0, queryStart);
    if (!path.startsWith("/api/")) {
      const service = (defaultRepo && services.get(defaultRepo)) || services.values().next().value;
      service?.server.emit("request", request, response);
      return;
    }
    const member = memberFor?.(request.headers.authorization);
    if (memberFor && !member) return send(response, 401, { error: "请以 souflow 成员身份登录。" });
    const actor = member?.login ?? member?.id ?? "personal";
    if (request.method === "POST" && request.headers.origin !== `http://${address}:${bound.port}`) {
      return send(response, 403, { error: "请求来源与工作台地址不一致。" });
    }
    if (request.method === "GET" && path === "/api/github/repositories") {
      return send(response, 200, { repositories: [...services].filter(([, service]) => service.members.has(actor)).map(([repo]) => ({
        repo, canClaim: member?.id !== "reviewer", ...(repo === defaultRepo ? { default: true } : {}),
      })) });
    }
    const params = new URLSearchParams(queryStart < 0 ? "" : target.slice(queryStart + 1));
    const selected = params.getAll("repo");
    const repo = selected.length ? selected[0]?.trim().toLowerCase() : defaultRepo;
    if (selected.length > 1 || !repo) return send(response, 422, { error: "请指定一个 GitHub 仓库。" });
    const service = services.get(repo);
    if (!service?.members.has(actor)) return send(response, 403, { error: "当前成员无权访问此仓库。" });
    if (selected.length) {
      params.delete("repo");
      const query = params.toString();
      request.url = query ? `${path}?${query}` : path;
    }
    service.server.emit("request", request, response);
  });
  try {
    const { autoPlanIssues, remoteLan, codeDevices, issueDelivery: delivery, stageBackfill, autoMerge, ...shared } = options;
    for (const { repo, workspace, planPath, tracker, members, verificationBundle, repositoryJest } of connections) {
      const useLegacyOptions = repo === retained.repo;
      // 旧工单恢复配置保留在原仓库，编号不能跨仓复用。
      const scopedDelivery = useLegacyOptions || !delivery ? delivery : {
        image: delivery.image, timeoutMs: delivery.timeoutMs, pollMs: delivery.pollMs,
        ...(delivery.conversation === undefined ? {} : { conversation: delivery.conversation }),
        specs: new Map(),
        ...(delivery.model ? { model: delivery.model } : {}),
        ...(delivery.planningModel ? { planningModel: delivery.planningModel } : {}),
      };
      if (verificationBundle && !scopedDelivery) throw Error("每仓可信验收凭据需要启用 GitHub 对话工单交付。");
      if (repositoryJest && !scopedDelivery?.conversation) throw Error("每仓 Jest 专项需要启用 GitHub 对话工单交付。");
      const issueDelivery = scopedDelivery && {
        ...scopedDelivery,
        ...(verificationBundle ? { verificationBundle } : {}),
        ...(repositoryJest ? { repositoryJest } : {}),
      };
      const server = start(receiptDelay, live[1] ? [workspace, live[1]] : [workspace],
        useLegacyOptions && retained.reuseDatabase ? auditPath : `${auditPath}.github-${encodeURIComponent(repo)}.sqlite`, {
          ...shared, githubExecutionMode: "local", issueTracker: tracker, memberTrackers: members,
          project: { githubRepo: repo, ...(planPath ? { planPath } : {}) },
          ...(issueDelivery ? { issueDelivery } : {}),
          ...(useLegacyOptions && autoPlanIssues ? { autoPlanIssues } : {}),
          ...(useLegacyOptions && remoteLan ? { remoteLan } : {}),
          ...(useLegacyOptions && codeDevices ? { codeDevices } : {}),
          ...(repo === stageRepo && stageBackfill ? { stageBackfill } : {}),
          ...(repo === mergeRepo && autoMerge ? { autoMerge } : {}),
        }, { getAddress: () => front.address(), limit, codex: { admission, repo } });
      services.set(repo, { server, members });
    }
    if (retained.bindingPath) {
      writeFileSync(retained.bindingPath, JSON.stringify({ repo: retained.repo, reuseDatabase: retained.reuseDatabase }),
        { flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    admission.close();
    for (const { server } of services.values()) void closeService(server);
    throw error;
  }
  front.once("listening", () => {
    for (const { server } of services.values()) server.emit("listening");
  });
  front.once("close", () => {
    admission.close();
    void Promise.all([...services.values()].map(({ server }) => closeService(server)))
      .then(() => front.emit("workbenchClosed"));
  });
  return front;
}
