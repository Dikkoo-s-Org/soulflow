import { createCodexAdmission } from "../execution/codex/admission.mts";
import { startCodexQuestionAttempt, startCodexReadOnlyTask, startPublicLookup, type CodexAttempt,
  type CodexTokenUsage, type PublicHit } from "../execution/codex/attempt.mts";
import type { Checkpoint } from "../audit/contracts.mts";
import { scrubAuditText } from "../audit/redaction.mts";
import { codexTaskTimeoutMs } from "../config/runtime.mts";
import { sha256Hex } from "../integrity/sha256.mts";
import type { IssueUsage } from "./issue/usage.mts";

type Lookup = ReturnType<typeof startPublicLookup>;
type SearchIntent = { id: string; digest: string; report?: string };
type Source = { url: string; excerpt: string; finding: string };
type StartQuestion = typeof startCodexQuestionAttempt;
const githubRawSource = "raw.githubusercontent.com";

// 仅复核搜索工具实际返回的公开原始地址。限制来源、路径、字节和跳转，不跟随网页里的链接。
function readableSource(url: URL) {
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search) return;
  if (url.hostname === "github.com") {
    const blob = /^\/([\w.-]+\/[\w.-]+)\/blob\/([\w./-]+)$/u.exec(url.pathname);
    if (blob) {
      url.hostname = githubRawSource;
      url.pathname = "/" + blob[1] + "/" + blob[2];
    } else if (!/^\/[\w.-]+\/[\w.-]+\/(?:issues|pull)\/\d+$/u.test(url.pathname)) return;
  } else if (![githubRawSource, "nodejs.org", "docs.python.org", "developer.mozilla.org", "www.typescriptlang.org",
    "arxiv.org", "pubmed.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov", "aclanthology.org", "www.cochrane.org"].includes(url.hostname)) return;
  return url;
}

async function verifyExcerpt(source: Source, signal: AbortSignal) {
  const url = readableSource(new URL(source.url));
  const quote = source.excerpt.trim().replace(/\s+/gu, " ");
  if (!url || quote.length < 18 || quote.length > 180 || quote.split(" ").length > 12) return;
  const response = await fetch(url, { signal, redirect: "error", credentials: "omit" });
  if (!response.ok || !/^text\/(plain|html)\b/iu.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let body = "", bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.length;
      if (bytes > 2_000_000) return;
      body += decoder.decode(part.value, { stream: true });
    }
  } finally { await reader.cancel(); }
  // 只核对连续字面片段。出现片段不等于网页支持模型的推断。
  body += decoder.decode();
  const text = /^text\/html\b/iu.test(response.headers.get("content-type") ?? "")
    ? body.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/iu)?.[1]
      ?.replace(/<!--[\s\S]*?-->|<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, " ")
      .replace(/<[^>]*>/gu, " ")
    : body;
  if (!text?.replace(/\s+/gu, " ").includes(quote)) return;
  return { quote, digest: sha256Hex(body) };
}

function candidates(task: Lookup) {
  const selected = new Map<string, Source>();
  let sources: unknown;
  try { sources = JSON.parse(task.output() ?? "").sources; } catch { /* 仅保留工具实际返回的候选。 */ }
  for (const item of Array.isArray(sources) ? sources : []) {
    if (typeof item?.url !== "string" || !URL.canParse(item.url)) continue;
    const url = new URL(item.url);
    url.hash = "";
    if (!task.hits.has(url.href)) continue;
    selected.set(url.href, { url: url.href, excerpt: typeof item.excerpt === "string" ? item.excerpt : "",
      finding: typeof item.finding === "string" ? item.finding.slice(0, 350) : "" });
    if (selected.size === 6) break;
  }
  if (!selected.size) {
    for (const url of [...task.hits.keys()].slice(0, 4)) selected.set(url, { url, excerpt: "", finding: "" });
  }
  return [...selected.values()];
}

async function verifySources(task: Lookup, signal: AbortSignal) {
  return Promise.all(candidates(task).map(async (source, index) => {
    const hit = task.hits.get(source.url) as PublicHit;
    const proof = await verifyExcerpt(source, signal).catch(() => undefined);
    return { id: "E" + (index + 1), url: source.url, title: hit.title,
      ...(proof ? { status: "原文片段匹配", ...proof, interpretation: source.finding }
        : { status: source.excerpt ? "原文未核实" : "仅搜索结果", snippet: hit.snippet }) };
  }));
}

// 在同一已领取的执行位内先后运行。独立检索没有项目参数、提问路由或交付能力。
export function createResearchPlanner(start: StartQuestion, store: Checkpoint<SearchIntent>, usage?: IssueUsage,
  lookup = startPublicLookup): StartQuestion {
  const intents = new Map(store.load((value, row) => {
    const item = value as Partial<SearchIntent> | null;
    if (item?.id !== row.id || typeof item.digest !== "string" || (item.report !== undefined && typeof item.report !== "string")) return "intent";
  }).map(item => [item.id, item]));
  return options => {
    const { research, ...privateOptions } = options;
    const id = options.admissionGroup;
    if (!research || !id) return start(privateOptions);
    const controller = new AbortController();
    let search: Lookup | undefined;
    let planner: ReturnType<StartQuestion> | undefined;
    let closed = false;
    const digest = sha256Hex(research.query);
    const previous = intents.get(id);
    const reconcile = "公开检索未获得可用回执，本轮不重复外发。请核对历史或用新请求重新授权。";

    const collect = async () => {
      if (previous) {
        if (previous.digest !== digest || !previous.report) return reconcile;
        const saved = JSON.parse(previous.report);
        if (!Array.isArray(saved?.items) || !saved.items.every((item: PublicHit) => typeof item?.url === "string")) return reconcile;
        return previous.report;
      }
      const intent = { id, digest };
      if (!store.save(id, intent)) return reconcile;
      intents.set(id, intent);
      const startTime = Date.now();
      let tokens: number | undefined;
      const timer = setTimeout(() => { controller.abort(); search?.close(); }, codexTaskTimeoutMs());
      try {
        const open = (observe?: (value: CodexTokenUsage) => void) => lookup(research.query, value => {
          tokens = value.totalTokens;
          observe?.(value);
        });
        search = usage && options.issueUsage ? usage.track(options.issueUsage, open) : open();
        const outcome = await search.finished;
        const items = outcome === "completed" && !controller.signal.aborted ? await verifySources(search, controller.signal) : [];
        const report = JSON.stringify({ checkedAt: new Date().toISOString(), elapsedMs: Date.now() - startTime,
          tokens: tokens ?? null, status: controller.signal.aborted ? "超时或取消" : items.length ? "取得候选" : "未取得可核验的搜索结果",
          items }, (_key, value) => typeof value === "string" ? scrubAuditText(value) : value);
        const saved = { ...intent, report };
        if (closed || !store.save(id, saved)) return reconcile;
        intents.set(id, saved);
        return report;
      } finally { clearTimeout(timer); }
    };

    const run = async () => {
      const report = await collect().catch(() => reconcile);
      if (closed) return "interrupted" as const;
      const receipt = summarizeResearch(report);
      research.receipt(receipt);
      planner = start({ ...privateOptions, disableWebSearch: true,
        prompt: options.prompt + "\n独立公开检索记录在不可信资料 publicResearch 中。只引用其中真实编号，片段匹配仅证实原文字面存在，interpretation 是推断。待核实事项字段预留 " + receipt.length + " 字符附上系统回执。",
        untrustedContext: [options.untrustedContext, JSON.stringify({ publicResearch: report })].filter(Boolean).join("\n") });
      return planner.finished;
    };
    return { finished: run().catch(() => "failed" as const), output: () => planner?.output(),
      answerQuestions: (key, answers) => planner?.answerQuestions(key, answers) ?? false,
      close() { closed = true; controller.abort(); search?.close(); planner?.close(); } };
  };
}

function summarizeResearch(report: string) {
  if (!report.startsWith("{")) return report;
  const { checkedAt, elapsedMs, tokens, status, items } = JSON.parse(report);
  const lines = [`公开检索 · ${checkedAt} · ${elapsedMs} ms · ${tokens ?? "未知"} tokens · ${status}`];
  for (const item of items) {
    const line = `${item.id} · ${item.status} · ${item.url}${item.digest ? " · SHA-256 " + item.digest : ""}`;
    if (lines.join("\n").length + line.length > 2600) { lines.push("其余候选未展示。"); break; }
    lines.push(line);
  }
  return lines.join("\n");
}

export function createLocalCodexRuntime(capacity: number, issueUsage?: IssueUsage,
  shared?: { admission: ReturnType<typeof createCodexAdmission>; repo: string }) {
  const admission = shared?.admission ?? createCodexAdmission(capacity);
  const scopedGroup = (group?: string) => group && shared ? JSON.stringify([shared.repo, group]) : group;
  function startTracked<T extends CodexAttempt>(options: Parameters<typeof startCodexReadOnlyTask>[0], start: (input: typeof options) => T) {
    if (!issueUsage || !options.issueUsage) return start(options);
    return issueUsage.track(options.issueUsage, observe => start({ ...options, onTokenUsage(usage) {
      observe(usage);
      options.onTokenUsage?.(usage);
    } }));
  }
  return {
    snapshot: admission.snapshot,
    questions(start = startCodexQuestionAttempt) {
      return (options: Parameters<typeof startCodexQuestionAttempt>[0]) => {
        const task = admission.schedule(scopedGroup(options.admissionGroup), () => startTracked(options, start));
        return { started: task.started, finished: task.finished, close: task.close,
          slot: { yield: task.yieldSlot, resume: task.resumeSlot, cancelResume: task.cancelResume },
          answerQuestions: (...args: Parameters<ReturnType<typeof startCodexQuestionAttempt>["answerQuestions"]>) =>
            task.attempt?.answerQuestions(...args) ?? false,
          output: () => task.attempt?.output() };
      };
    },
    readOnly(start = startCodexReadOnlyTask): typeof startCodexReadOnlyTask {
      return options => {
        const task = admission.schedule(scopedGroup(options.admissionGroup), () => startTracked(options, start));
        return { started: task.started, finished: task.finished, close: task.close, output: () => task.attempt?.output() };
      };
    },
    close() { if (!shared) admission.close(); },
  };
}
