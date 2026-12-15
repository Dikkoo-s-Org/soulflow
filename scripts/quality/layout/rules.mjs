import { basename, dirname, extname, join } from "node:path/posix";
import { codeFile } from "./snapshot.mjs";

const unique = values => [...new Set(values)].sort();
const isTest = file => /\.test\.[cm]?[jt]sx?$/.test(file);
const isFixture = file => /(?:^|\/)fixtures(?:\/|\.)/.test(file);

function commonDirectory(paths) {
  const parts = paths.map(file => dirname(file).split("/"));
  const common = [];
  for (const [index, part] of (parts[0] ?? []).entries()) {
    if (!parts.every(path => path[index] === part)) break;
    common.push(part);
  }
  return common.join("/");
}

export function layoutFindings(files, edges) {
  const findings = [];
  const directories = new Set();
  for (const file of files.keys()) {
    let directory = dirname(file);
    while (directory !== ".") { directories.add(directory); directory = dirname(directory); }
  }
  const incoming = new Map();
  const outgoing = new Map();
  for (const edge of edges) {
    incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge.from]);
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to]);
  }
  const callers = file => unique(incoming.get(file) ?? []);
  function add(rule, file, suggestion, reason, related = callers(file)) {
    findings.push({ rule, file, callers: rule === "dedicated-fixture" ? related : callers(file), relatedPaths: related, suggestion, reason });
  }
  const groups = new Map();
  for (const file of files.keys()) {
    if (!codeFile.test(file)) continue;
    const stem = basename(file, extname(file));
    const candidates = [];
    for (let end = stem.lastIndexOf("-"); end > 0; end = stem.lastIndexOf("-", end - 1)) candidates.push(join(dirname(file), stem.slice(0, end)));
    const existing = candidates.find(candidate => directories.has(candidate));
    if (existing) add("prefix-directory", file, `${existing}/`, "文件名前缀与同级目录一致；结合调用方核对职责，独立命令或公共契约可以保留。");
    else for (const candidate of candidates) groups.set(candidate, [...(groups.get(candidate) ?? []), file]);
  }
  const grouped = new Set();
  for (const [directory, paths] of [...groups].sort(([a], [b]) => b.length - a.length)) {
    const remaining = paths.filter(file => !grouped.has(file));
    if (new Set(remaining.map(file => basename(file, extname(file)))).size < 3) continue;
    for (const file of remaining) {
      add("prefix-group", file, `${directory}/`, `同级至少三个文件共用前缀：${remaining.join("、")}；核对是否属于同一能力。`);
      grouped.add(file);
    }
  }
  for (const file of files.keys()) {
    if (file.startsWith("tests/") && isFixture(file)) {
      const visited = new Set([file]);
      const consumers = [];
      function visit(target) {
        for (const caller of callers(target)) {
          if (visited.has(caller)) continue;
          visited.add(caller);
          if (isTest(caller)) consumers.push(caller);
          else if (caller.startsWith("tests/")) visit(caller);
        }
      }
      visit(file);
      const owner = commonDirectory(consumers);
      if (owner && owner !== "tests" && !file.startsWith(`${owner}/`)) {
        add("dedicated-fixture", file, `${owner}/fixtures/`, "沿测试辅助文件追踪后，已知测试使用者集中于同一能力目录；没有共同文件名前缀也应核对专用夹具归属。", unique(consumers));
      }
    }
    if (isTest(file) && file.startsWith("tests/")) {
      const parent = dirname(file);
      const hasChildTests = [...files.keys()].some(other => isTest(other) && dirname(other) !== parent && other.startsWith(`${parent}/`));
      if (!hasChildTests) continue;
      const dependencies = new Set(outgoing.get(file) ?? []);
      const siblingDependencies = new Set([...outgoing].filter(([other]) => other !== file && isTest(other) && dirname(other) === parent).flatMap(([, targets]) => targets));
      const scores = new Map();
      const peers = [];
      for (const [other, targets] of outgoing) {
        if (!isTest(other) || dirname(other) === parent || !other.startsWith(`${parent}/`)) continue;
        const overlap = unique(targets).filter(target => dependencies.has(target) && (parent === "tests" || !siblingDependencies.has(target)));
        if (!overlap.length) continue;
        const candidate = dirname(other);
        scores.set(candidate, (scores.get(candidate) ?? 0) + overlap.length);
        peers.push(other);
      }
      const candidates = [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([directory]) => `${directory}/`);
      if (parent === "tests" || candidates.length) {
        add("scattered-test", file, candidates.join(" 或 ") || "tests/<负责该场景的能力目录>/", "同级已有能力测试目录；建议依据共同的真实导入和相关测试核对归属。跨能力集成场景需要人工选择，得分不证明状态所有权。", unique([...dependencies, ...peers]));
      }
    }
    if (file.startsWith("src/") && codeFile.test(file)) {
      const parent = dirname(file);
      const sourceCallers = callers(file).filter(path => path.startsWith("src/"));
      const assembly = path => /\/(?:app|index|demo-server|router)\.[cm]?[jt]sx?$/.test(path);
      const externalCallers = sourceCallers.filter(path => (!path.startsWith(`${parent}/`) || dirname(path) === parent) && !assembly(path));
      const related = unique([...sourceCallers, ...(outgoing.get(file) ?? [])]).filter(path => path.startsWith(`${parent}/`) && dirname(path) !== parent);
      const owners = unique(related.map(path => join(parent, path.slice(parent.length + 1).split("/")[0])));
      if (owners.length === 1 && externalCallers.length === 0) {
        add("feature-neighbor", file, `${owners[0]}/`, "源码的子目录调用或引用集中于一个能力；同级装配入口的引用不排除内聚归组。公共契约、下载程序和外部路由需人工核对。", unique([...callers(file), ...related]));
      }
    }
  }
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule));
}
