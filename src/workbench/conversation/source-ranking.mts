import { posix } from "node:path";

export const sourceName = /(?<![\w./\\])(?:[a-z\d_.-]+\/)*(?:AGENTS\.md|[a-z\d_-][a-z\d_.-]*\.(?:mts|mjs|md|html|css|ts|js|json))(?![\w./\\])/gi;

// 用领域词对齐中文问题和英文标识符。词只影响候选排序，不能当作调用或结论的证据。
const vocabulary: Record<string, string> = {
  任务: "job task", 工单: "issue ticket", 设备: "device worker", 执行: "execute execution", 排队: "queue",
  容量: "capacity", 负载: "load capacity pool", 文件: "file", 并发: "concurrency", 测试: "test", 补丁: "patch",
  执行位: "slot pool", 超限: "limit", 续派: "retry dispatch", 隔离: "isolation",
  诊断: "diagnostics evidence", 失败: "failure", 自动: "auto", 重试: "retry", 恢复: "recovery", 派发: "dispatch",
  计划: "plan planning", 规划: "planning", 项目: "project", 选择: "selection", 选单: "selection", 来源: "source",
  版本: "revision version", 验收: "acceptance", 复核: "review", 审计: "audit", 历史: "history", 归档: "archive",
  对话: "conversation", 账号: "account", 授权: "authorization", 成员: "member", 知识: "knowledge", 经验: "experience",
  连接: "connection", 同步: "sync", 依赖: "dependency", 合并: "merge", 质量: "quality", 配置: "config",
  错误: "error diagnostics", 等待: "wait waiting queue",
  重启: "restart replay", 调度: "schedule scheduler", 审批: "approval",
};

function terms(text: string) {
  const words = text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z][a-z0-9]+/g) ?? [];
  return words.map(word => word.length > 4 && /s$/.test(word) && !/(?:ss|us|is)$/.test(word) ? word.slice(0, -1) : word);
}

function queryIndex(question: string, paths: readonly string[]) {
  const plain = question.replace(sourceName, " ");
  // 分数按标识符算，覆盖按用户原词算。一个原词的多个译名只代表一个查找目标。
  const keys = new Map(terms(plain).map(word => [word, [word]]));
  for (const [term, words] of Object.entries(vocabulary)) {
    if (plain.includes(term)) for (const word of terms(words)) keys.set(word, [...(keys.get(word) ?? []), term]);
  }
  const pairs = new Set([...plain.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map(match => match[1]));
  const frequency = new Map<string, number>();
  // 只利用 Git 目录统计词频，不额外读取正文；广泛出现的业务词不能压过更具体的线索。
  for (const path of paths) for (const word of new Set(terms(path))) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  const concepts = (path: string) => [...new Set(terms(path).flatMap(word => keys.get(word) ?? []))];
  const relevance = (text: string) => {
    const words = new Set(terms(text));
    let score = 0;
    for (const word of words) if (keys.has(word)) score += 1 / Math.log2(2 + (frequency.get(word) ?? 0));
    const matched = new Set<string>();
    for (const [, pair] of text.matchAll(/(?=([\p{Script=Han}]{2}))/gu)) {
      if (pair && pairs.has(pair)) matched.add(pair);
    }
    return score + matched.size;
  };
  return { score: relevance, concepts };
}

export function queryScores(question: string, paths: readonly string[]) {
  return queryIndex(question, paths).score;
}

export type Score = ReturnType<typeof queryScores>;

function sourceStem(path: string) {
  return posix.basename(path).replace(/(?:\.(?:test|spec))?\.[^.]+$/, "");
}

// 目录词相同时，用相邻模块复用的文件名识别惯用入口。只看同一提交的目录，不探读正文。
function peerName(path: string) {
  return posix.join(posix.dirname(posix.dirname(path)), posix.basename(path));
}

export function sourceRanking(question: string, paths: readonly string[], hints: ReadonlySet<string>) {
  const { score, concepts } = queryIndex(question, paths);
  const peers = new Map<string, number>();
  const byName = new Map<string, string | null>();
  const matches = new Map<string, { words: string[]; full: boolean }>();
  for (const path of paths) {
    const key = peerName(path);
    peers.set(key, (peers.get(key) ?? 0) + 1);
    if (hints.has(path) && path.startsWith("src/")) {
      const name = terms(sourceStem(path)).join(" ");
      byName.set(name, byName.has(name) ? null : path);
    }
  }
  const rank = (path: string) => {
    const stem = sourceStem(path);
    const direct = score(stem);
    const weight = score(path) + direct;
    if (!weight) return 0;
    if (path.startsWith("src/") && !matches.has(path)) {
      const full = direct > 0 && terms(stem).every(word => score(word) > 0);
      matches.set(path, { words: concepts(path), full });
    }
    return weight + direct / Math.max(1, terms(stem).length) + 1 / path.split("/").length;
  };
  const covered = new Set<string>();
  const supported = new Map<string, boolean>();
  // 已选入口调用名与资料各自都只是线索。只提升在资料里唯一对应的候选，不生成新路径。
  function noteCall(name: string) {
    const words = terms(name);
    const full = words.join(" ");
    for (const word of [...words, full]) {
      const path = byName.get(word);
      if (word && path) supported.set(path, word === full || !!supported.get(path));
    }
  }
  // 同名线索先看目录距离，再沿用源码调用顺序，不让辅助资料的排列决定名额。
  function nearby(entry: string) {
    const directory = posix.dirname(entry);
    const distance = (path: string) => posix.relative(directory, path).split("/").length;
    // 一个局部词可能只是巧合。除非命中完整调用名，否则还需同目录的另一个线索。
    const counts = new Map([[directory, 1]]);
    for (const path of supported.keys()) {
      const folder = posix.dirname(path);
      counts.set(folder, (counts.get(folder) ?? 0) + 1);
    }
    return [...supported.keys()].filter(path => supported.get(path) || (counts.get(posix.dirname(path)) ?? 0) > 1)
      .sort((a, b) => distance(a) - distance(b));
  }
  const cover = (path: string) => {
    for (const word of concepts(path)) covered.add(word);
  };
  // 只在测试和实现都已取到后补查。相同的新增覆盖优先命中文件名，再沿用既有顺序。
  function independent(ranked: readonly [string, { linked: boolean }][], fits: (path: string) => boolean) {
    let best: { path: string; gain: number; support: number } | undefined;
    for (const [path, item] of ranked) {
      const match = matches.get(path);
      if (!match || !fits(path)) continue;
      const gain = match.words.filter(word => !covered.has(word)).length;
      if (!gain) continue;
      // 孤立的片段相似度不足以打断依赖追踪，需命中完整文件名或有平级模块佐证。
      const support = item.linked || match.full ? Infinity : peers.get(peerName(path)) ?? 0;
      if (support <= 1) continue;
      if (!best || gain > best.gain || (gain === best.gain && support > best.support)) best = { path, gain, support };
    }
    return best?.path;
  }
  return { score, rank, cover, independent, noteCall, nearby };
}
